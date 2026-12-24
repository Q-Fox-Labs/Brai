# ABOUTME: Передаёт приватному файловому транспорту снимок точно выбранной версии на общем XFS.
import array
import asyncio
from contextlib import asynccontextmanager, ExitStack
import ctypes
import fcntl
import json
import os
from pathlib import Path
import re
import socket
import stat
import sys

# Этот файл запускается и напрямую через python3 -I, без пакета identity.
INSTANCE = os.environ.get('BRAI_IDENTITY_INSTANCE', 'dev')
if INSTANCE not in ('dev', 'release'):
    raise PermissionError('Unknown project storage instance')
OPERATOR = Path('/opt/brai-identity/release/operator' if INSTANCE == 'release' else '/opt/brai-identity/dev/operator')
MOUNT = Path(f'/var/lib/brai-{INSTANCE}/project-storage')
LEDGER = MOUNT/'owners/file-removals-v2'


def enabled(config):
    try:
        return (config.get('registryPath') == f'/etc/brai-{INSTANCE}/identity/registry.json' and
                (OPERATOR/'owner_catalog.py').is_file() and LEDGER.is_dir())
    except OSError:
        return False


def selection(item):
    if (not isinstance(item,dict) or set(item) != {'id','version'} or not isinstance(item['id'],str)
            or not item['id'] or '\0' in item['id'] or not isinstance(item['version'],str)
            or not re.fullmatch('[a-f0-9]{64}',item['version'])):
        raise ValueError('Нужны путь и версия файла из личного каталога.')
    parts=item['id'].split('/')
    if any(p in ('','.','..') for p in parts):
        raise ValueError('Неверный путь файла проекта.')
    return parts


def _receive(sock):
    descriptors = array.array('i')
    data, controls, flags, _ = sock.recvmsg(4096,socket.CMSG_SPACE(descriptors.itemsize),socket.MSG_CMSG_CLOEXEC)
    for level, kind, value in controls:
        if level == socket.SOL_SOCKET and kind == socket.SCM_RIGHTS:
            descriptors.frombytes(value[:len(value) - len(value) % descriptors.itemsize])
    if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or not data or len(descriptors) != 1:
        for fd in descriptors:
            os.close(fd)
        if data == b'changed':
            raise FileNotFoundError('Файл отсутствует или его версия изменилась.')
        if data == b'large':
            raise OverflowError('Файл превышает предел передачи.')
        if data == b'denied':
            raise PermissionError('Нет доступа к выбранному файлу.')
        raise OSError('Не удалось подготовить снимок файла проекта.')
    fd,=descriptors
    try:
        metadata=json.loads(data)
        return fd,metadata
    except BaseException:
        os.close(fd)
        raise


def _selected_source(root,account,parts,item):
    from owner_catalog import enter_project
    from project_removal import open_entry,open_parent,revision
    parent,child=socket.socketpair(type=socket.SOCK_SEQPACKET)
    pid=os.fork()
    if not pid:
        try:
            for entry in os.listdir('/proc/self/fd'):
                fd=int(entry)
                if fd>2 and fd not in (root,child.fileno()):
                    try: os.close(fd)
                    except OSError: pass
            enter_project(root,account)
            libc=ctypes.CDLL(None,use_errno=True)
            if libc.prctl(4,0,0,0,0) or libc.prctl(38,1,0,0,0):
                raise PermissionError()
            directory=open_parent(parts[:-1])
            before=os.stat(parts[-1],dir_fd=directory,follow_symlinks=False)
            if not stat.S_ISREG(before.st_mode) or revision(before)!=item['version']:
                raise FileNotFoundError()
            source=open_entry(directory,parts[-1],os.O_RDONLY|os.O_NONBLOCK)
            info=os.fstat(source)
            if not stat.S_ISREG(info.st_mode) or revision(info)!=item['version']:
                raise FileNotFoundError()
            socket.send_fds(child,[b'{}'],[source])
        except BaseException as error:
            child.send(b'changed' if isinstance(error,FileNotFoundError) else b'denied')
        finally:
            os._exit(0)
    child.close()
    try:
        with parent:
            source,_=_receive(parent)
            return source
    finally:
        os.waitpid(pid,0)


def clone_selected(source,temporary,version,revision):
    """FICLONE makes one atomic copy-on-write snapshot. It never copies an unbounded payload into RAM."""
    before=os.fstat(source)
    if not stat.S_ISREG(before.st_mode) or revision(before)!=version:
        raise FileNotFoundError()
    fcntl.ioctl(temporary,0x40049409,source)
    if revision(os.fstat(source))!=version or os.fstat(temporary).st_size!=before.st_size:
        raise FileNotFoundError()
    # Only grant read access. An unnamed inode has no reopenable path for project users.
    return os.open('/proc/self/fd/'+str(temporary),os.O_RDONLY|os.O_CLOEXEC)


def _serve(sock, request):
    if os.geteuid()!=0:
        raise PermissionError()
    sys.path.insert(0,str(OPERATOR))
    import owner_catalog,owner_storage,removal_operator
    from project_removal import revision
    item=request['item']
    parts=selection(item)
    owner=request['userId']
    expected={'profileId':request['profileId'],'role':request['role'],'appliedGeneration':request['generation']}
    with ExitStack() as held:
        with removal_operator.active(owner) as claim:
            if claim!=expected:
                raise PermissionError()
            root,account=owner_catalog.project_root(owner,owner_storage,MOUNT)
            held.callback(os.close,root)
            removal_operator.binding(root,owner,owner_storage,MOUNT)
            source=_selected_source(root,account,parts,item)
            held.callback(os.close,source)
        info=os.fstat(source)
        maximum=request.get('maximum')
        if maximum is not None and info.st_size>maximum:
            raise OverflowError()
        ledger=removal_operator.ledger_at(MOUNT,owner_storage)
        snapshot=os.open(ledger,os.O_TMPFILE|os.O_RDWR|os.O_CLOEXEC,0o600)
        held.callback(os.close,snapshot)
        readonly=clone_selected(source,snapshot,item['version'],revision)
        held.callback(os.close,readonly)
        with removal_operator.active(owner) as claim:
            if claim!=expected: raise PermissionError()
            dto={'filename':parts[-1],'sizeBytes':info.st_size,'version':item['version']}
            socket.send_fds(sock,[json.dumps(dto).encode()],[readonly])


@asynccontextmanager
async def open_selected(broker,uid,profile,item,*,maximum=None):
    parts=selection(item)
    if (not enabled(broker.config) or profile['role'] not in ('user','creator','admin') or
            maximum is not None and (type(maximum) is not int or maximum<0)):
        raise PermissionError('Чтение файла проекта недоступно.')
    from .project_execution import grant_binding, same_access
    binding = grant_binding(profile)
    async def check():
        current=await broker.authorize(uid,require_generation=True)
        if not same_access(current, profile):
            raise PermissionError('Права владельца изменились.')
    await check()
    with ExitStack() as held:
        parent,child=socket.socketpair(type=socket.SOCK_SEQPACKET)
        held.enter_context(parent)
        held.enter_context(child)
        process=await asyncio.create_subprocess_exec('/usr/bin/python3','-I','-B',__file__,str(child.fileno()),
            pass_fds=(child.fileno(),),stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.DEVNULL,stderr=asyncio.subprocess.DEVNULL)
        child.close()
        try:
            await process.communicate(json.dumps({**binding,'maximum':maximum,'item':item}).encode())
        finally:
            if process.returncode is None:
                try: process.kill()
                except ProcessLookupError: pass
                await process.wait()
        fd,metadata=_receive(parent)
        held.callback(os.close,fd)
        info=os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink!=0 or fcntl.fcntl(fd,fcntl.F_GETFL)&os.O_ACCMODE!=os.O_RDONLY
                or metadata!={'filename':parts[-1],'version':item['version'],'sizeBytes':info.st_size}):
            raise OSError('Сервис вернул неподходящий снимок.')
        await check()
        yield fd,metadata


if __name__=='__main__':
    with socket.socket(fileno=int(sys.argv[1])) as connection:
        try:
            _serve(connection,json.load(sys.stdin))
        except (OSError,ValueError,OverflowError,KeyError) as error:
            result=(b'large' if isinstance(error,OverflowError) else b'changed' if isinstance(error,FileNotFoundError)
                    else b'denied' if isinstance(error,PermissionError) else b'failed')
            connection.send(result)
