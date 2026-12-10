"""Private BB access to the linked owner's account descriptions. No secret-export operation."""
import asyncio
import hashlib
import hmac
import json
import pwd
from pathlib import Path
import re
import stat
from urllib.parse import urlsplit

from .ipc import MAX_FRAME, peer_uid


ACTIONS = {'list': 'read', 'update_steps': 'manage', 'remember': 'manage', 'forget': 'manage'}
_FIELDS = {'list': set(), 'update_steps': {'handle', 'login_steps'}, 'forget': {'handle'},
           'remember': {'origin', 'label', 'identifier_type', 'identifier', 'login_steps'}}
_STEPS = {'password', 'totp', 'email_code', 'sms_code', 'provider_approval', 'passkey'}


def validate_action(action, args):
    if not isinstance(action, str) or action not in ACTIONS or not isinstance(args, dict) or set(args) != _FIELDS[action]:
        raise ValueError('Invalid vault operation')
    if action in ('update_steps', 'forget'):
        if not isinstance(args['handle'], str) or not re.fullmatch(r'vault_[0-9a-f]{12}', args['handle']):
            raise ValueError('Invalid account handle')
    if action == 'remember':
        if (not all(isinstance(args[k], str) and args[k].strip() for k in ('origin', 'label', 'identifier', 'identifier_type'))
                or args['identifier_type'] not in ('email', 'phone', 'username') or not args['origin'].startswith('https://')):
            raise ValueError('Invalid login description')
        origin = urlsplit(args['origin'])
        if (not origin.hostname or origin.username is not None or origin.password is not None
                or origin.path not in ('', '/') or origin.query or origin.fragment
                or any(c.isspace() for c in args['origin']) or any(c in args['origin'] for c in ('?', '#', chr(92)))):
            raise ValueError('Invalid HTTPS origin')
        _ = origin.port
    if action in ('remember', 'update_steps'):
        validate_steps(args['login_steps'], passwordless=action == 'remember')


def validate_steps(steps, *, passwordless=False):
    if not isinstance(steps, list) or not steps or any(not isinstance(step, str) or step not in _STEPS for step in steps):
        raise ValueError('Invalid login steps')
    single = len(steps) == 1 and steps[0] != 'totp'
    pair = len(steps) == 2 and steps[0] == 'password' and steps[1] != 'password'
    if not (single or pair) or (passwordless and (not single or steps[0] == 'password')):
        raise ValueError('Invalid login steps')


def account_description(meta):
    return {'handle': meta.id, 'label': meta.label, 'origin': meta.origin,
            'identifier_type': meta.identifier_type, 'identifier': meta.identifier,
            'login_steps': list(meta.login_steps)}


def validate_response(action, result):
    if action == 'forget':
        if not isinstance(result, dict) or set(result) != {'removed'} or type(result['removed']) is not bool:
            raise ValueError('Invalid vault response')
        return result
    key = 'accounts' if action == 'list' else 'account'
    if not isinstance(result, dict) or set(result) != {key}:
        raise ValueError('Invalid vault response')
    entries = result[key] if action == 'list' else [result[key]]
    if not isinstance(entries, list):
        raise ValueError('Invalid account list')
    for entry in entries:
        if not isinstance(entry, dict) or set(entry) != {
                'handle', 'label', 'origin', 'identifier', 'identifier_type', 'login_steps'}:
            raise ValueError('Invalid account description')
        if not all(isinstance(entry[name], str) for name in ('label', 'origin', 'identifier', 'identifier_type')):
            raise ValueError('Invalid account description')
        validate_action('update_steps', {'handle': entry['handle'], 'login_steps': entry['login_steps']})
    return result


async def service_call(config, profile, action, arguments):
    """Contact only the configured separate vault UID. Account paths are private to that service."""
    sid = config.get('vaultServiceUid')
    path = config.get('vaultServiceSocket')
    if type(sid) is not int or sid <= 0 or not isinstance(path, str) or not Path(path).is_absolute():
        raise PermissionError('Managed vault unavailable')
    for parent in Path(path).parents:
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid not in (0, sid) or info.st_mode & 0o022:
            raise PermissionError('Untrusted vault socket')
    reader, writer = await asyncio.open_unix_connection(path, limit=MAX_FRAME + 1)
    try:
        if peer_uid(writer) != sid:
            raise PermissionError('Wrong vault service')
        message = {'profileId': profile['profileId'], 'action': action, 'arguments': arguments}
        writer.write(json.dumps(message, ensure_ascii=False).encode() + b'\n')
        await writer.drain()
        line = await reader.readline()
        if not line.endswith(b'\n') or len(line) > MAX_FRAME:
            raise ValueError('Invalid vault reply')
        reply = json.loads(line)
        if not isinstance(reply, dict) or set(reply) != {'result'}:
            raise RuntimeError('Vault operation unavailable')
        return validate_response(action, reply['result'])
    finally:
        writer.close()
        await writer.wait_closed()


def verify_connector(account, uid, instance):
    if (instance not in ('dev', 'release') or not isinstance(account, str) or len(account) > 31
            or not re.fullmatch(r'bvc-' + instance + r'-[a-z0-9][a-z0-9-]*', account)):
        raise PermissionError('Dedicated connector account required')
    try:
        record = pwd.getpwuid(uid)
    except KeyError:
        raise PermissionError('Connector unavailable') from None
    if (record.pw_name != account or record.pw_uid != uid or record.pw_shell not in ('/usr/sbin/nologin', '/sbin/nologin')
            or record.pw_dir != '/nonexistent'):
        raise PermissionError('Connector binding changed')


def isolated_service(broker):
    service_uid = broker.config.get('vaultServiceUid')
    if (type(service_uid) is not int or service_uid <= 0 or service_uid == broker.config['ingressUid']
            or service_uid in broker.profiles()):
        raise PermissionError('Dedicated vault service required')


async def profile_call(broker, uid, action, arguments):
    validate_action(action, arguments)
    isolated_service(broker)
    if uid in (0, broker.config['ingressUid']):
        raise PermissionError('Personal vault unavailable')
    profile = await broker.authorize(uid)
    if profile['role'] not in ('creator', 'admin', 'user') or uid == broker.config.get('vaultServiceUid'):
        raise PermissionError('Personal vault unavailable')
    async with asyncio.timeout(120):
        result = await service_call(broker.config, profile, action, arguments)
    isolated_service(broker)
    current = await broker.authorize(uid)
    if any(current.get(key) != profile.get(key) for key in ('profileId', 'userId', 'role', 'generation')):
        raise PermissionError('Vault owner changed')
    return result


async def delegated_call(broker, peer, params, *, read_grants, send=service_call):
    """Authenticate both the connector UID and its revocable grant. No owner field on the wire."""
    if set(params) != {'grant', 'token', 'action', 'arguments'}:
        raise ValueError('Invalid vault request')
    action, arguments = params['action'], params['arguments']
    validate_action(action, arguments)
    token, grant = params['token'], params['grant']
    if (not isinstance(token, str) or not re.fullmatch(r'[A-Za-z0-9_-]{43}', token)
            or not isinstance(grant, str) or not re.fullmatch(r'[0-9a-f]{32}', grant)):
        raise PermissionError('Vault grant unavailable')
    isolated_service(broker)
    if peer in (0, broker.config['ingressUid'], broker.config.get('vaultServiceUid')) or peer in broker.profiles():
        raise PermissionError('Independent vault connector required')
    def binding():
        path = broker.config.get('vaultDelegationsPath')
        if not path:
            # Registry locations come from protected operator config. Never derive an
            # installation or a profile from a connector-supplied path or header.
            registry = broker.config.get('registryPath')
            defaults = {'/etc/brai-dev/identity/registry.json': '/etc/brai-vault-connections/dev/grants.json',
                        '/etc/brai-release/identity/registry.json': '/etc/brai-vault-connections/release/grants.json'}
            path = defaults.get(registry)
        if not path:
            raise PermissionError('Vault delegation unavailable')
        data = read_grants(path)
        if not isinstance(data, dict) or data.get('version') != 1 or not isinstance(data.get('grants'), dict):
            raise PermissionError('Vault grant unavailable')
        entry = data['grants'].get(grant)
        if (not isinstance(entry, dict) or entry.get('connectorUid') != peer or
                type(entry.get('workerUid')) is not int or entry['workerUid'] <= 0 or
                not isinstance(entry.get('scopes'), list) or any(s not in ('read', 'manage') for s in entry['scopes'])
                or ACTIONS[action] not in entry['scopes']
                or not isinstance(entry.get('tokenSha256'), str)
                or not hmac.compare_digest(hashlib.sha256(token.encode()).hexdigest(), entry['tokenSha256'])):
            raise PermissionError('Vault grant unavailable')
        verify_connector(entry.get('connectorAccount'), peer, Path(path).parent.name)
        return entry
    async def current(entry):
        isolated_service(broker)
        profile = await broker.authorize(entry['workerUid'])
        if (profile.get('role') not in ('creator', 'admin', 'user') or not all(
                profile.get(key) == entry.get(key) for key in ('userId', 'profileId', 'generation'))):
            raise PermissionError('Vault owner unavailable')
        return profile
    grant_snapshot = binding()
    profile = await current(grant_snapshot)
    async with asyncio.timeout(120):  # existing local broker request deadline
        result = await send(broker.config, profile, action, arguments)
    if binding() != grant_snapshot:
        raise PermissionError('Vault grant changed')
    await current(grant_snapshot)
    return result
