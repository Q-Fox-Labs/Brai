"""Operator-only provisioning for a dedicated BB connector. Prints only its binding path."""
import argparse
import fcntl
import hashlib
import hmac
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import stat
import tempfile

from .broker import protected_json
from .memory_registry import load_registry
from .vault_bridge import verify_connector


def root_directory(path, *, create=False):
    for parent in reversed((path, *path.parents)):
        if create and not parent.exists():
            parent.mkdir(mode=0o711)
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise PermissionError('Untrusted directory')


def atomic_json(path, value, owner):
    with tempfile.NamedTemporaryFile('w', dir=path.parent, delete=False) as tmp:
        pending = Path(tmp.name)
        try:
            json.dump(value, tmp, separators=(',', ':'))
            tmp.flush()
            os.fchmod(tmp.fileno(), 0o400 if owner else 0o600)
            os.fchown(tmp.fileno(), owner, -1)
            os.fsync(tmp.fileno())
            os.replace(pending, path)
        finally:
            pending.unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def change(instance, action, connector, profile_id=None, access=None, *,
           config_root=Path('/etc'), client_root=Path('/var/lib/brai-vault-clients')):
    if os.geteuid() != 0 or instance not in ('dev', 'release') or len(connector) > 31 or not re.fullmatch(r'bvc-' + instance + r'-[a-z0-9][a-z0-9-]*', connector):
        raise PermissionError('Dedicated operator and connector required')
    registry = config_root / 'brai-vault-connections' / instance / 'grants.json'
    clients = client_root / instance
    root_directory(registry.parent)
    root_directory(clients, create=True)
    config = protected_json(config_root / ('brai-' + instance) / 'identity/broker.json')
    if config.get('vaultDelegationsPath', str(registry)) != str(registry):
        raise ValueError('Configured registry differs')
    # A durable lock inode is separate from the atomically replaced grant registry.
    fd = os.open(registry.parent / 'operator.lock', os.O_NOFOLLOW | os.O_CLOEXEC | os.O_RDWR | os.O_CREAT, 0o600)
    with os.fdopen(fd, 'rb') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        data = protected_json(registry)
        if set(data) != {'version', 'grants'} or data['version'] != 1 or not isinstance(data['grants'], dict):
            raise ValueError('Invalid grant registry')
        matched = [(key, item) for key, item in data['grants'].items() if item.get('connectorAccount') == connector]
        binding = clients / (connector + '.json')
        if action == 'revoke':
            for key, _ in matched:
                del data['grants'][key]
            atomic_json(registry, data, 0)
            binding.unlink(missing_ok=True)
            return 'revoked'
        if action != 'pair' or access not in ('read', 'manage'):
            raise ValueError('Invalid grant operation')
        account = pwd.getpwnam(connector)
        profiles = load_registry(config['registryPath'])
        uid = account.pw_uid
        if (uid in (0, config.get('ingressUid'), config.get('vaultServiceUid')) or uid in profiles
                or not config.get('vaultServiceSocket')):
            raise PermissionError('Unattached service account required')
        verify_connector(connector, uid, instance)
        owner = [(key, p) for key, p in profiles.items() if p['profileId'] == profile_id and p['status'] == 'active']
        if len(owner) != 1:
            raise PermissionError('Active owner required')
        worker, profile = owner[0]
        if type(profile.get('generation')) is not int:
            raise PermissionError('Applied profile generation required')
        expected = {'connectorAccount': connector, 'connectorUid': uid, 'workerUid': worker,
                    'userId': profile['userId'], 'profileId': profile_id, 'generation': profile['generation'],
                    'scopes': ['read', 'manage'] if access == 'manage' else ['read']}
        existing = [(key, item) for key, item in data['grants'].items()
                    if item.get('connectorUid') == uid or item.get('connectorAccount') == connector]
        if existing:
            if len(existing) == 1 and {k:v for k,v in existing[0][1].items() if k != 'tokenSha256'} == expected:
                fd = os.open(binding, os.O_NOFOLLOW | os.O_NONBLOCK | os.O_RDONLY)
                with os.fdopen(fd, 'rb') as f:
                    info = os.fstat(fd)
                    if stat.S_ISREG(info.st_mode) and info.st_uid == uid and not info.st_mode & 0o077 and info.st_size < 4096:
                        saved = json.load(f)
                        if (saved.get('grant') == existing[0][0] and saved.get('socket') == config['socketPath']
                                and hmac.compare_digest(hashlib.sha256(saved['token'].encode()).hexdigest(), existing[0][1]['tokenSha256'])):
                            return str(binding)
            raise PermissionError('Revoke the existing binding before changing it')
        grant, token = secrets.token_hex(16), secrets.token_urlsafe(32)
        data['grants'][grant] = {**expected, 'tokenSha256': hashlib.sha256(token.encode()).hexdigest()}
        # A crash before publication leaves an unusable private file. Retry safely replaces it.
        atomic_json(binding, {'socket': config['socketPath'], 'grant': grant, 'token': token}, uid)
        atomic_json(registry, data, 0)
        return str(binding)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('instance', choices=('dev', 'release'))
    commands = parser.add_subparsers(dest='action', required=True)
    pair = commands.add_parser('pair')
    pair.add_argument('connector')
    pair.add_argument('profile_id')
    pair.add_argument('--access', choices=('read', 'manage'), default='read')
    commands.add_parser('revoke').add_argument('connector')
    args = parser.parse_args()
    try:
        print(change(**vars(args)))
    except (OSError, ValueError, KeyError, TypeError):
        parser.exit(1, 'Vault connection unavailable. Verify the owner, service account, grant and private files.\n')
