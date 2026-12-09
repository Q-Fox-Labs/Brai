# ABOUTME: Читает фактический расход личного проекта XFS, в том числе без жёсткого предела.
# ABOUTME: Использует только закреплённый оператором номер; чтение не создаёт привязки или квоты.
import ctypes
import hashlib
import json
import os
import pwd
import stat
from pathlib import Path
import sys
from datetime import datetime, timezone

MOUNT = Path('/var/lib/brai-dev/project-storage')
OPERATOR = '/opt/brai-identity/dev/operator'


def measure(owner, role, storage, mount=MOUNT):
    if role not in ('guest', 'user', 'admin', 'creator') or not isinstance(owner, str) or not owner:
        raise ValueError('Invalid owner')
    device = storage.quota_device(mount)
    registry = mount / 'owners'
    storage.trusted_dir(registry)
    key = hashlib.sha256(owner.encode()).hexdigest()
    number = storage.existing_project(registry, key)
    if type(number) is not int or not 0 < number < 2**31:
        raise LookupError('Storage identity unavailable')
    quota = storage.Quota()
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.quotactl((0x800007 << 8) | 2, os.fsencode(device), number, ctypes.byref(quota)) < 0:
        raise OSError(ctypes.get_errno(), 'Cannot read owner quota')
    # The policy uses decimal bytes; XFS rounds its hard limit down to a whole block.
    hard = quota.hard * 1024
    nominal = {'guest': storage.GUEST_BYTES, 'user': storage.USER_BYTES}.get(role)
    if nominal and hard == storage.block_limit(mount, nominal) * 1024:
        limit = nominal
    else:
        limit = hard or None
    if nominal is not None and limit is None:
        raise ValueError('Quota policy unavailable')
    return {'usedBytes': quota.usage, 'limitBytes': limit,
            'availableBytes': max(0, hard - quota.usage) if hard else None,
            'measuredAt': datetime.now(timezone.utc).isoformat()}


def list_project_files(owner, storage, mount=MOUNT):
    storage.quota_device(mount)
    key = hashlib.sha256(owner.encode()).hexdigest()
    account = pwd.getpwnam('bproj-' + hashlib.sha256(('dev:' + owner).encode()).hexdigest()[:24])
    parent = mount / 'projects'
    storage.trusted_dir(parent)
    root = os.open(parent / key, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    info = os.fstat(root)
    if info.st_uid != account.pw_uid or account.pw_uid == 0 or info.st_dev != mount.stat().st_dev:
        raise PermissionError('Project storage unavailable')
    # No path supplied by a user is opened by the privileged process.
    os.fchdir(root)
    os.chroot('.')
    os.chdir('/')
    os.close(root)
    os.setgroups([])
    os.setgid(account.pw_gid)
    os.setuid(account.pw_uid)
    def failed(error):
        raise error
    for folder, directories, files, dirfd in os.fwalk('/', follow_symlinks=False, onerror=failed):
        for name in files + directories:
            try:
                info = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            if info.st_dev != os.stat('/').st_dev:
                raise PermissionError('Unexpected project filesystem')
            if stat.S_ISDIR(info.st_mode):
                continue
            relative = (Path(folder) / name).relative_to('/')
            parts = relative.parts
            purpose = 'dependency' if any(part in ('node_modules', '.venv') for part in parts[:-1]) else (
                'temporary' if '.tmp' in parts[:-1] else 'unknown')
            version = [info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns, info.st_size]
            yield {'id': relative.as_posix(), 'name': name, 'project': parts[0] if len(parts) > 1 else None,
                   'sizeBytes': info.st_size, 'allocatedBytes': info.st_blocks * 512, 'purpose': purpose,
                   'description': None, 'status': 'ready' if stat.S_ISREG(info.st_mode) else 'special',
                   'modified': datetime.fromtimestamp(info.st_mtime, timezone.utc).isoformat(),
                   'version': hashlib.sha256(repr(version).encode()).hexdigest()}


if __name__ == '__main__':
    if os.geteuid() != 0:
        raise PermissionError('Operator privilege required')
    sys.path.insert(0, OPERATOR)
    import owner_storage
    data = json.load(sys.stdin)
    if sys.argv[1:] == ['projects'] and data['role'] in ('user', 'admin', 'creator'):
        for item in list_project_files(data['userId'], owner_storage):
            print(json.dumps(item))
    elif not sys.argv[1:]:
        print(json.dumps(measure(data['userId'], data['role'], owner_storage)))
    else:
        raise ValueError('Unknown storage operation')
