# ABOUTME: Запускает операции личного проекта с отдельной идентичностью в среде с дисковыми квотами.
# ABOUTME: Блокировка соответствует lifecycle роли; перед передачей команды повторно проверяет Auth.
import asyncio
from contextlib import closing
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import sqlite3
import stat
import subprocess
import uuid

from .ipc import MAX_FRAME, RpcError
from .project_execution_command import validate
from .skills import CITATION_PROGRAM, CITATION_SCRIPTS


# Выбор фиксирует оператор процесса. Профиль и аргументы инструмента его не меняют.
INSTANCE = os.environ.get('BRAI_IDENTITY_INSTANCE', 'dev')
REGISTRY = f'/etc/brai-{INSTANCE}/identity/registry.json'
SLICE = 'braiproject' if INSTANCE == 'dev' else 'braireleaseproject'
SETTINGS = Path(REGISTRY).with_name('project-runner.json')
STORAGE = Path(f'/var/lib/brai-{INSTANCE}/project-storage')
SANDBOX = Path(f'/var/lib/brai-{INSTANCE}/project-runtime/root')
RECEIPTS = SANDBOX.parent / 'receipts.sqlite3'
BINDING = ('userId', 'profileId', 'role', 'generation')
READY = b'BRAI_PROJECT_READY\n'


def grant_binding(profile):
    # AIDEV-NOTE: При отвязке Telegram меняется сеанс. Разрешение на том
    # действует до смены установленной среды. На диске его формат прежний.
    binding = {field: profile[field] for field in BINDING}
    applied = profile.get('appliedGeneration', binding['generation'])
    if type(applied) is not int or type(binding['generation']) is not int or not 0 <= applied <= binding['generation']:
        raise PermissionError('Invalid project generation')
    return {**binding, 'generation': applied}


def same_access(current, expected):
    return (all(current.get(k) == expected.get(k) for k in BINDING)
            and grant_binding(current) == grant_binding(expected))


def installed_instance(config):
    return INSTANCE in ('dev', 'release') and config.get('registryPath') == REGISTRY


def enabled(config):
    if not installed_instance(config):
        return False
    try:
        return SETTINGS.is_file()
    except OSError:
        return False


def load_settings(config):
    from .broker import protected_json
    if not enabled(config):
        raise PermissionError('Project runtime unavailable')
    settings = protected_json(SETTINGS)
    if (not isinstance(settings, dict) or set(settings) - {'root', 'storage', 'volumeUuid', 'nodeRoot'}
            or not {'root', 'storage', 'volumeUuid'} <= set(settings)
            or settings['root'] != str(SANDBOX) or settings['storage'] != str(STORAGE)):
        raise ValueError('Invalid project runtime configuration')
    if 'nodeRoot' in settings:
        verify_node(settings['nodeRoot'])
    return settings


def verify_node(value):
    if not isinstance(value, str) or not re.fullmatch(r'/opt/(?:brai-(?:dev|release)-project-node/)?node-v[0-9]+[.][0-9]+[.][0-9]+-linux-(?:x64|arm64)', value):
        raise ValueError('Invalid installed Node distribution')
    root = Path(value)
    _protected_directory(root / 'bin')
    for filename in ('node', 'npm'):
        entry = (root / 'bin' / filename).resolve(strict=True)
        if not entry.is_relative_to(root):
            raise PermissionError('Project Node binary outside installed distribution')
        _protected_directory(entry.parent)
        info = entry.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or not info.st_mode & 0o111:
            raise PermissionError('Untrusted project Node program')


def scope(profile):
    owner = profile.get('userId')
    if (not isinstance(owner, str) or not owner or profile.get('role') not in ('user', 'admin', 'creator')
            or type(profile.get('generation')) is not int or profile['generation'] < 0
            or not isinstance(profile.get('profileId'), str) or not profile['profileId']):
        raise PermissionError('Project access unavailable')
    account = 'bproj-' + hashlib.sha256((INSTANCE + ':' + owner).encode()).hexdigest()[:24]
    return account, hashlib.sha256(owner.encode()).hexdigest()


def verify_volume(directory, volume_uuid):
    if not isinstance(volume_uuid, str) or str(uuid.UUID(volume_uuid)) != volume_uuid:
        raise ValueError('Invalid project volume UUID')
    rows = json.loads(subprocess.check_output([
        '/usr/bin/findmnt', '--json', '--target', str(directory), '--output', 'TARGET,FSROOT,FSTYPE,OPTIONS,UUID',
    ], text=True))['filesystems']
    if len(rows) != 1:
        raise PermissionError('Expected project quota volume unavailable')
    row = rows[0]
    options = set(row['options'].split(','))
    if (row['target'] != str(STORAGE) or row['fsroot'] != '/' or row['fstype'] != 'xfs'
            or row['uuid'] != volume_uuid or not {'rw', 'nodev', 'nosuid'} <= options
            or not options.intersection({'prjquota', 'pquota'})):
        raise PermissionError('Expected project quota volume unavailable')


def _protected_directory(directory):
    for parent in (directory, *directory.parents):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise PermissionError('Unprotected project runtime')


def citation_mount(command):
    """Подключить только пакет проверенных скриптов того же выпуска, что и брокер."""
    software = command.parents[4]
    source = software / 'skills' / CITATION_SCRIPTS
    _protected_directory(source)
    expected = {'sources.py', '_hermes_home.py', 'citation_ledger.py',
                'citation_provenance.py', 'citation_reports.py'}
    if {file.name for file in source.iterdir()} != expected:
        raise PermissionError('Unexpected citation package')
    for name in expected:
        info = (source / name).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise PermissionError('Unprotected citation module')
    return f'BindReadOnlyPaths={source}:{CITATION_PROGRAM.parent}'


def verify_slice(name):
    properties = subprocess.check_output(
        ['/usr/bin/systemctl', 'show', '--property=LoadState,CPUQuotaPerSecUSec,MemoryMax', name], text=True)
    values = dict(line.split('=', 1) for line in properties.splitlines())
    if (values.get('LoadState') != 'loaded' or values.get('MemoryMax') != str(4 * 1024 ** 3)
            or values.get('CPUQuotaPerSecUSec') not in ('1s', '1000ms', '1000000us')):
        raise PermissionError('Shared project CPU and memory policy unavailable')


def unit_properties(profile, settings, *, citations=False):
    account, key = scope(profile)
    owner = pwd.getpwnam(account)
    slice_name = SLICE + '-' + key + '.slice'
    verify_slice(slice_name)
    if (owner.pw_uid <= 0 or owner.pw_gid <= 0 or owner.pw_uid == profile.get('uid')
            or set(os.getgrouplist(account, owner.pw_gid)) != {owner.pw_gid}):
        raise PermissionError('Separate project execution account required')
    directory = STORAGE / 'projects' / key
    verify_volume(directory, settings['volumeUuid'])
    _protected_directory(directory.parent)
    _protected_directory(SANDBOX)
    info = directory.lstat()
    if (info.st_uid != owner.pw_uid or info.st_gid != owner.pw_gid or not stat.S_ISDIR(info.st_mode)
            or stat.S_IMODE(info.st_mode) != 0o700):
        raise PermissionError('Project storage owner changed')
    command = Path(__file__).resolve(strict=True).with_name('project_execution_command.py')
    _protected_directory(command.parent)
    code = command.lstat()
    if not stat.S_ISREG(code.st_mode) or code.st_uid != 0 or code.st_mode & 0o022:
        raise PermissionError('Project helper must come from the installed release')
    return [
        'User=' + account, 'Group=' + str(owner.pw_gid), 'Slice=' + slice_name,
        'RootDirectory=' + str(SANDBOX), 'WorkingDirectory=/projects',
        'BindReadOnlyPaths=/usr/bin /usr/lib /usr/lib64 /usr/share /usr/include /usr/libexec/gcc ' + str(command) + ':/project_command.py',
        *(['BindReadOnlyPaths=' + settings['nodeRoot'] + ':/opt/project-node'] if 'nodeRoot' in settings else []),
        *([citation_mount(command)] if citations else []),
        'BindPaths=' + str(directory) + ':/projects', 'ReadWritePaths=/projects',
        'MountAPIVFS=yes', 'ProtectSystem=strict', 'PrivateNetwork=yes', 'PrivateDevices=yes',
        'PrivateUsers=yes', 'PrivateIPC=yes', 'ProtectProc=invisible', 'ProcSubset=pid', 'ProtectControlGroups=yes',
        'ProtectKernelTunables=yes', 'ProtectKernelModules=yes', 'ProtectKernelLogs=yes',
        'InaccessiblePaths=-/dev/shm -/dev/mqueue -/dev/log -/run/systemd -/run/dbus',
        'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'RestrictSUIDSGID=yes',
        'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6', 'RestrictNamespaces=yes',
        'LockPersonality=yes', 'KillMode=control-group', 'UMask=0077',
    ]


def admission_lock(key, profile):
    from .broker import protected_json
    if scope(profile)[1] != key:
        raise PermissionError('Project grant changed')
    directory = SETTINGS.parent / 'project-grants'
    _protected_directory(directory)
    fd = os.open(directory / (key + '.lock'), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o077:
            raise PermissionError('Project grant unavailable')
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        if protected_json(directory / (key + '.json')) != grant_binding(profile):
            raise PermissionError('Project grant expired')
        return fd
    except BaseException:
        os.close(fd)
        raise


def _reserve(path, owner, request_id, digest):
    with closing(sqlite3.connect(path, isolation_level=None)) as db, db:
        db.execute('PRAGMA synchronous = FULL')
        db.execute('CREATE TABLE IF NOT EXISTS runs (owner TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL, '
                   'exit_code INTEGER, PRIMARY KEY(owner,request))')
        db.execute('BEGIN IMMEDIATE')
        record = db.execute('SELECT digest, exit_code FROM runs WHERE owner=? AND request=?', (owner, request_id)).fetchone()
        if record is None:
            db.execute('INSERT INTO runs(owner,request,digest) VALUES (?,?,?)', (owner, request_id, digest))
            return None
        if record[0] != digest:
            raise ValueError('Project request ID already used for a different command or generation')
        if record[1] is None:
            return {'state': 'outcome_unknown', 'requestId': request_id}
        return {'state': 'already_finished', 'requestId': request_id, 'exitCode': record[1]}


def _finish(path, owner, request_id, code):
    with closing(sqlite3.connect(path)) as db, db:
        if code is None:
            db.execute('DELETE FROM runs WHERE owner=? AND request=? AND exit_code IS NULL', (owner, request_id))
        else:
            db.execute('UPDATE runs SET exit_code=? WHERE owner=? AND request=? AND exit_code IS NULL',
                       (code, owner, request_id))


async def _output(stream):
    # A JSON-escaped byte may take six characters; leave room for both streams and RPC framing.
    budget = MAX_FRAME // 16
    data = bytearray()
    omitted = False
    while chunk := await stream.read(65536):
        count = min(len(chunk), budget - len(data))
        data.extend(chunk[:count])
        omitted |= count < len(chunk)
    return data.decode('utf-8', 'replace'), omitted


async def _stop(unit):
    proc = await asyncio.create_subprocess_exec('/usr/bin/systemctl', 'stop', unit,
                                               stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL,
                                               stderr=asyncio.subprocess.DEVNULL)
    await proc.wait()


async def request(broker, uid, profile, params):
    from .broker import _secure_login_state_path
    settings = load_settings(broker.config)
    request_data = dict(params)
    request_id = request_data.pop('requestId', None)
    validate(request_data)
    run = request_data['action'] == 'run'
    if run:
        if not isinstance(request_id, str) or str(uuid.UUID(request_id)) != request_id:
            raise ValueError('A stable UUID requestId is required to run a command')
    elif 'requestId' in params:
        raise ValueError('Unexpected project request ID')
    _, owner = scope(profile)
    citations = run and str(CITATION_PROGRAM) in request_data['argv']
    prop = await asyncio.to_thread(unit_properties, {**profile, 'uid': uid}, settings, citations=citations)
    unit = SLICE + '-run-' + owner + '-' + uuid.uuid4().hex + '.service'
    argv = ['/usr/bin/systemd-run', '--quiet', '--collect', '--wait', '--pipe', '--service-type=exec',
            '--unit=' + unit, *('--property=' + item for item in prop), '--',
            '/usr/bin/python3', '-I', '-B', '/project_command.py']
    wire = json.dumps(request_data, ensure_ascii=False, sort_keys=True, separators=(',', ':')).encode()
    # The bootstrap has no assignment. A slow service start must never hold up a role withdrawal.
    os.close(admission_lock(owner, profile))
    locked = None
    proc = None
    tasks = []
    reserved = sent = False
    try:
        if run:
            path = _secure_login_state_path(RECEIPTS)
            digest = hashlib.sha256(wire + json.dumps([profile[field] for field in BINDING]).encode()).hexdigest()
            prior = _reserve(path, owner, request_id, digest)
            if prior is not None:
                return prior
            reserved = True
        proc = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.PIPE,
                                                  stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE)
        errors = asyncio.create_task(_output(proc.stderr))
        tasks.append(errors)
        if await proc.stdout.readline() != READY:
            raise RuntimeError('Project runtime did not confirm isolation')
        locked = admission_lock(owner, profile)
        current = await broker.authorize(uid, require_generation=True)
        if not same_access(current, profile):
            raise PermissionError('Project access changed')
        sent = True
        proc.stdin.write(wire)
        await proc.stdin.drain()
        proc.stdin.close()
        os.close(locked)
        locked = None
        output = asyncio.create_task(_output(proc.stdout))
        tasks.append(output)
        code = await proc.wait()
        stdout, truncated = await output
        stderr, err_truncated = await errors
        if run:
            _finish(path, owner, request_id, code)
        current = await broker.authorize(uid, require_generation=True)
        if not same_access(current, profile):
            raise PermissionError('Project access changed')
        if run:
            result = {'state': 'finished', 'requestId': request_id, 'exitCode': code, 'stdout': stdout,
                      'stderr': stderr, 'truncated': truncated or err_truncated}
            if code:
                try:
                    usage = await broker.control.call('storage.usage', {'uid': uid})
                    result['storage'] = {field: usage[field] for field in ('usedBytes', 'limitBytes', 'availableBytes')}
                except (RpcError, OSError, ValueError, KeyError):
                    # The command already ran. A failed quota lookup cannot change its outcome.
                    pass
            return result
        if code or truncated:
            reason = stderr.splitlines()[0] if stderr else ''
            if reason in ('OWNER_QUOTA_EXCEEDED', 'STORAGE_FULL', 'NOT_FOUND'):
                error = OSError('Операция с файлами проекта не завершена.')
                error.diagnostic = {'reason': reason, 'stage': 'broker'}
                raise error
            raise ValueError('Project operation failed')
        return json.loads(stdout)
    finally:
        if locked is not None:
            os.close(locked)
        if reserved and not sent:
            _finish(path, owner, request_id, None)
        if proc and proc.returncode is None:
            proc.stdin.close()
            await _stop(unit)
            await proc.wait()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
