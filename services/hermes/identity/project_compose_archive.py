# ABOUTME: Account for a downgraded owner's inactive Docker data without starting their Engine.
# ABOUTME: Detach only the complete authenticated root, then finish its deletion under a durable receipt.
import asyncio
from collections import Counter
from contextlib import ExitStack, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys

from . import project_execution as execution
from .project_compose import _database
from .project_compose_runtime import _docker_socket, _quota
from .storage_cleanup import context
from .storage_project_file import OPERATOR


ID = 'retained-engine'
ROLES = ('guest', 'user')
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
HEX = re.compile('[a-f0-9]{64}')
CGROUP = Path('/sys/fs/cgroup/braiproject.slice')


def _helpers():
    execution._protected_directory(OPERATOR)
    for filename in ('owner_storage.py','project_removal.py'):
        info = (OPERATOR/filename).lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise PermissionError('Untrusted storage helper')
    if str(OPERATOR) not in sys.path:
        sys.path.insert(0,str(OPERATOR))
    from owner_storage import existing_project
    from project_removal import open_entry
    return existing_project, open_entry


def _digest_row(digest, data):
    digest.update(json.dumps(data,ensure_ascii=True,separators=(',',':')).encode() + b'\n')


def _scan(directory, open_entry):
    # Path components are pinned with openat2(NO_XDEV, NO_SYMLINKS, BENEATH).
    # No file content or Docker daemon metadata is interpreted as code or as a path.
    digest = hashlib.sha256()
    links, occurrences = {}, Counter()
    size = 0
    def count(name, info):
        nonlocal size
        _digest_row(digest, [name,info.st_ino,info.st_mode,info.st_uid,info.st_gid,info.st_size,
                             info.st_blocks,info.st_nlink,info.st_mtime_ns,info.st_ctime_ns])
        if not stat.S_ISDIR(info.st_mode) and info.st_nlink > 1:
            occurrences[info.st_ino] += 1
            links[info.st_ino] = info.st_nlink
            if occurrences[info.st_ino] > 1:
                return
        size += info.st_blocks * 512
    count('',os.fstat(directory))
    stack = []
    def enter(fd):
        try:
            names = iter(sorted(os.listdir(fd)))
        except BaseException:
            os.close(fd)
            raise
        stack.append((fd,names))
    enter(os.dup(directory))
    try:
        while stack:
            parent,names = stack[-1]
            name = next(names,None)
            if name is None:
                _digest_row(digest,['end'])
                os.close(parent)
                stack.pop()
                continue
            child = open_entry(parent,name,os.O_PATH)
            try:
                info = os.fstat(child)
                count(name,info)
                if stat.S_ISDIR(info.st_mode):
                    subdir = open_entry(parent,name,DIRECTORY)
                    if not os.path.samestat(info,os.fstat(subdir)):
                        os.close(subdir)
                        raise BlockingIOError('The archive changed')
                    enter(subdir)
            finally:
                os.close(child)
    finally:
        for fd,_ in stack:
            os.close(fd)
    if any(occurrences[node] != n for node,n in links.items()):
        raise PermissionError('The archive contains external hard links')
    return size,digest.hexdigest()


def _empty(directory, open_entry):
    """Remove detached entries relative to their opened parent; never enter a mount or follow a link."""
    stack = []
    def enter(fd, child_name):
        try:
            it = os.scandir(fd)
        except BaseException:
            os.close(fd)
            raise
        stack.append((fd,it,child_name))
    enter(os.dup(directory),None)
    try:
        while stack:
            parent,iterator,child_name = stack[-1]
            entry = next(iterator,None)
            if entry is None:
                iterator.close()
                os.close(parent)
                stack.pop()
                if stack:
                    os.rmdir(child_name,dir_fd=stack[-1][0])
                continue
            anchor = open_entry(parent,entry.name,os.O_PATH)
            try:
                info = os.fstat(anchor)
                if stat.S_ISDIR(info.st_mode):
                    subdir = open_entry(parent,entry.name,DIRECTORY)
                    if not os.path.samestat(info,os.fstat(subdir)):
                        os.close(subdir)
                        raise BlockingIOError('The detached archive changed')
                    enter(subdir,entry.name)
                else:
                    os.unlink(entry.name,dir_fd=parent)
            finally:
                os.close(anchor)
    finally:
        for fd,it,_ in stack:
            it.close()
            os.close(fd)


def _cold(key,account):
    uid = account.pw_uid
    unit = f'user@{uid}.service'
    active = subprocess.check_output(['/usr/bin/systemctl','show','--value','--property=ActiveState',unit],text=True).strip()
    if active not in ('inactive','failed'):
        raise BlockingIOError('Личный Docker ещё не остановлен.')
    group = CGROUP/('braiproject-'+key+'.slice')/unit/'cgroup.events'
    if group.exists() and dict(line.split() for line in group.read_text().splitlines()).get('populated') != '0':
        raise BlockingIOError('Процессы личного Docker ещё работают.')
    try:
        path = _docker_socket(account,key)
    except FileNotFoundError:
        return
    probe = ('import socket,sys\ns=socket.socket(socket.AF_UNIX)\ntry:s.connect(sys.argv[1])\n'
             'except (FileNotFoundError,ConnectionRefusedError):sys.exit(0)\nsys.exit(1)')
    check = subprocess.run(['/usr/bin/python3','-I','-B','-c',probe,str(path)],user=uid,group=account.pw_gid,
                           extra_groups=[],cwd='/',env={'PATH':'/usr/bin:/bin'},capture_output=True)
    if check.returncode:
        raise BlockingIOError('Сокет личного Docker ещё активен.')


@contextmanager
def _held(profile, settings):
    if profile.get('role') not in ROLES:
        raise PermissionError('Only downgraded owners have an offline archive')
    owner = profile['userId']
    key = hashlib.sha256(owner.encode()).hexdigest()
    root = execution.STORAGE
    execution.verify_volume(root,settings['volumeUuid'])
    parent = root/'docker'
    try:
        execution._protected_directory(parent)
    except FileNotFoundError:
        yield None
        return
    with ExitStack() as held:
        parent_fd = os.open(parent,DIRECTORY)
        held.callback(os.close,parent_fd)
        if os.fstat(parent_fd).st_dev != root.stat().st_dev:
            raise PermissionError('Unexpected engine volume')
        # An owner who has never used Docker has no grant file or data root to inspect.
        try:
            os.stat(key,dir_fd=parent_fd,follow_symlinks=False)
        except FileNotFoundError:
            yield None
            return
        grant_dir = execution.SETTINGS.parent/'project-grants'
        execution._protected_directory(grant_dir)
        def lockfile(suffix, mode):
            fd = os.open(grant_dir/(key+suffix),os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK)
            held.callback(os.close,fd)
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077 or info.st_nlink != 1:
                raise PermissionError('Untrusted owner transition lock')
            fcntl.flock(fd,mode|fcntl.LOCK_NB)
            return fd

        # Revocation may still fence routes and stop live apps while this cold tree is being measured.
        reader = lockfile('.lock',fcntl.LOCK_SH)
        grant = grant_dir/(key+'.json')
        def check_binding():
            if profile['role'] == 'guest':
                if grant.exists():
                    raise PermissionError('Project role transition pending')
            else:
                from .broker import protected_json
                actual = protected_json(grant)
                if actual.get('userId') != owner or actual.get('role') != 'user' or any(
                        k in profile and actual.get(k) != profile[k] for k in ('generation','profileId')):
                    raise PermissionError('Project grant changed')
        check_binding()
        def freeze():
            # Do not wait for a concurrent writer while holding the reader. The new
            # grant cannot be issued before this short final section releases both locks.
            lockfile('.writer',fcntl.LOCK_EX)
            fcntl.flock(reader,fcntl.LOCK_EX|fcntl.LOCK_NB)
            check_binding()
        account = pwd.getpwnam('bproj-'+hashlib.sha256(('dev:'+owner).encode()).hexdigest()[:24])
        if account.pw_uid <= 0 or account.pw_gid <= 0 or set(os.getgrouplist(account.pw_name,account.pw_gid)) != {account.pw_gid}:
            raise PermissionError('Invalid engine account')
        _cold(key,account)
        existing_project, open_entry = _helpers()
        registry = root/'owners'
        execution._protected_directory(registry)
        pid = existing_project(registry,key)
        try:
            source = open_entry(parent_fd,key,DIRECTORY)
        except FileNotFoundError:
            yield None
            return
        held.callback(os.close,source)
        info = os.fstat(source)
        if info.st_uid != account.pw_uid or stat.S_IMODE(info.st_mode) != 0o700 or _quota(source,directory=True) != pid:
            raise PermissionError('Unverified owner storage or project quota')
        yield parent_fd,key,source,open_entry,freeze


def _record(profile, settings, source, open_entry):
    size, tree = _scan(source,open_entry)
    fingerprint = hashlib.sha256(json.dumps([profile['userId'],settings['volumeUuid'],_quota(source,directory=True),
                                             tree]).encode()).hexdigest()
    return {'id':ID,'version':fingerprint,'sizeBytes':size}


async def inspect(profile,settings):
    def read():
        with _held(profile,settings) as archive:
            return _record(profile,settings,archive[2],archive[3]) if archive else None
    return await asyncio.to_thread(read)


def _schema(db):
    with db:
        db.execute('BEGIN IMMEDIATE')
        db.execute("""CREATE TABLE IF NOT EXISTS archive_removals (
            owner TEXT NOT NULL, command TEXT NOT NULL, version TEXT NOT NULL, volume TEXT NOT NULL,
            inode INTEGER NOT NULL, uid INTEGER NOT NULL, quota INTEGER NOT NULL,
            generation INTEGER NOT NULL DEFAULT -1, state TEXT NOT NULL, PRIMARY KEY(owner,command))""")
        columns = {row[1] for row in db.execute('PRAGMA table_info(archive_removals)')}
        if 'generation' not in columns:
            db.execute('ALTER TABLE archive_removals ADD COLUMN generation INTEGER NOT NULL DEFAULT -1')


def _trash(parent,open_entry):
    try:
        os.mkdir('.retired',0o700,dir_fd=parent)
    except FileExistsError:
        pass
    child = open_entry(parent,'.retired',DIRECTORY)
    info = os.fstat(child)
    if info.st_uid != 0 or stat.S_IMODE(info.st_mode) != 0o700:
        os.close(child)
        raise PermissionError('Untrusted archive staging directory')
    return child


def _finish(db, receipt, settings):
    """Only an already detached operator-owned name can be resumed without another live turn."""
    if receipt['state'] == 'deleted':
        return {'status':'deleted'}
    root = execution.STORAGE
    execution.verify_volume(root,settings['volumeUuid'])
    if receipt['volume'] != settings['volumeUuid']:
        raise PermissionError('The quota volume changed')
    key = hashlib.sha256(receipt['owner'].encode()).hexdigest()
    command = receipt['command']
    if not HEX.fullmatch(command):
        raise PermissionError('Invalid archive receipt')
    name = key+'-'+command
    parent = root/'docker'
    execution._protected_directory(parent)
    existing_project,open_entry = _helpers()
    registry = root/'owners'
    execution._protected_directory(registry)
    if existing_project(registry,key) != receipt['quota']:
        raise PermissionError('The storage owner changed')
    with ExitStack() as held:
        parent_fd = os.open(parent,DIRECTORY)
        held.callback(os.close,parent_fd)
        if os.fstat(parent_fd).st_dev != root.stat().st_dev:
            raise PermissionError('Unexpected engine volume')
        trash = _trash(parent_fd,open_entry)
        held.callback(os.close,trash)
        try:
            fd = open_entry(trash,name,DIRECTORY)
        except FileNotFoundError:
            if receipt['state'] != 'detached':
                return {'status':'retry_selection'}
        else:
            held.callback(os.close,fd)
            info = os.fstat(fd)
            if info.st_ino != receipt['inode'] or info.st_uid != receipt['uid'] or _quota(fd,directory=True) != receipt['quota']:
                raise PermissionError('Detached archive identity changed')
            fcntl.flock(fd,fcntl.LOCK_EX|fcntl.LOCK_NB)
            # Another cleaner may have finished while this one waited on the inode.
            if os.fstat(fd).st_nlink:
                with db:
                    db.execute("UPDATE archive_removals SET state='detached' WHERE owner=? AND command=?",
                               (receipt['owner'],command))
                _empty(fd,open_entry)
                os.rmdir(name,dir_fd=trash)
                os.fsync(trash)
        with db:
            # A later promotion may have started a new, independent graph for the same owner.
            db.execute("DELETE FROM apps WHERE owner=? AND kind='compose' AND json_extract(profile,'$.generation') <= ?",
                       (receipt['owner'],receipt['generation']))
            db.execute("UPDATE archive_removals SET state='deleted' WHERE owner=? AND command=?", (receipt['owner'],command))
        return {'status':'deleted'}


async def remove(broker,uid,profile,item,current):
    if item.get('area') != 'docker' or item.get('id') != ID or not HEX.fullmatch(item.get('version','')):
        raise ValueError('Exact archive identity required')
    turn = broker.turns[uid]
    scope = context(profile,turn)
    claim = turn.get('storageAuthorized')
    if not claim or claim[:2] != (scope,turn['inputId']) or item not in claim[2]:
        raise PermissionError('Подтвердите удаление всего сохранённого Docker.')
    command = hashlib.sha256(json.dumps([scope,turn['inputId'],item],sort_keys=True).encode()).hexdigest()
    settings = execution.load_settings(broker.config)
    owner = profile['userId']
    loop = asyncio.get_running_loop()

    async def authorized():
        await current()
        fresh = await broker.authorize(uid,require_generation=True)
        if fresh.get('role') not in ROLES or any(fresh[k]!=profile[k] for k in ('userId','role','profileId','generation')):
            raise PermissionError('Role changed')

    def perform():
        with _database() as db:
            _schema(db)
            def receipt():
                return db.execute('SELECT * FROM archive_removals WHERE owner=? AND command=?',(owner,command)).fetchone()
            prior = receipt()
            if prior:
                result = _finish(db,prior,settings)
                if result['status'] != 'retry_selection':
                    return result
            with _held(profile,settings) as archive:
                if not archive:
                    return {'status':'absent'}
                parent,key,source,open_entry,freeze = archive
                if _record(profile,settings,source,open_entry)['version'] != item['version']:
                    return {'status':'changed'}
                asyncio.run_coroutine_threadsafe(authorized(),loop).result()
                freeze()
                info = os.fstat(source)
                with db:
                    db.execute("INSERT OR REPLACE INTO archive_removals(owner,command,version,volume,inode,uid,quota,generation,state) "
                               "VALUES (?,?,?,?,?,?,?,?,'planned')",
                               (owner,command,item['version'],settings['volumeUuid'],info.st_ino,info.st_uid,
                                _quota(source,directory=True),profile['generation']))
                target = key+'-'+command
                trash = _trash(parent,open_entry)
                try:
                    try:
                        os.stat(target,dir_fd=trash,follow_symlinks=False)
                    except FileNotFoundError:
                        os.rename(key,target,src_dir_fd=parent,dst_dir_fd=trash)
                        os.fsync(trash)
                        os.fsync(parent)
                    else:
                        raise PermissionError('Unexpected archive tombstone')
                finally:
                    os.close(trash)
            return _finish(db,receipt(),settings)
    await authorized()
    try:
        return await asyncio.to_thread(perform)
    except BlockingIOError:
        return {'status':'busy'}
    finally:
        wake = getattr(broker,'project_wake',None)
        if wake is not None:
            wake.set()


async def reconcile(settings):
    def finish():
        with _database() as db:
            _schema(db)
            pending = db.execute("SELECT * FROM archive_removals WHERE state!='deleted'").fetchall()
            retry = False
            for row in pending:
                try:
                    _finish(db,row,settings)
                except (OSError, ValueError, RuntimeError):
                    retry = True
            return retry
    return await asyncio.to_thread(finish)


def schedule_recovery(broker,db,settings):
    # A large detached graph must not delay HTTP recovery for other owners.
    running = getattr(broker,'project_archive_cleanup',None)
    if running is not None:
        if not running.done():
            return True
        broker.project_archive_cleanup = None
        running.result()
    if db.execute("SELECT 1 FROM sqlite_master WHERE name='archive_removals' AND type='table'").fetchone() is None:
        return False
    trash = execution.STORAGE/'docker'/'.retired'
    for row in db.execute("SELECT owner,command,state FROM archive_removals WHERE state!='deleted'"):
        key = hashlib.sha256(row['owner'].encode()).hexdigest()
        if not HEX.fullmatch(row['command']):
            raise PermissionError('Invalid archive recovery identity')
        # A planned operation without its detached directory awaits a fresh authorized
        # request. Never resume a deletion against the owner's active canonical path.
        if row['state'] == 'detached' or (trash/(key+'-'+row['command'])).is_dir():
            broker.project_archive_cleanup=asyncio.create_task(reconcile(settings))
            return True
    return False
