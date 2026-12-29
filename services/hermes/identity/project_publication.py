# ABOUTME: Публикует проверенный каталог проекта на заранее назначенном владельцу домене.
# ABOUTME: Неизменяемые версии находятся под квотой владельца. Caddy видит только активную ссылку.
import asyncio
from contextlib import ExitStack, contextmanager
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import shutil
import stat
import struct
import tempfile
import uuid

from . import project_execution as execution
from .project_execution_command import PROJECT_NAME

CONFIG = Path(f'/etc/brai-{execution.INSTANCE}/project-publications.json')
STORAGE = execution.STORAGE
ACTIVE = Path(f'/run/brai-{execution.INSTANCE}-project-active')
EDGE = Path(f'/run/brai-{execution.INSTANCE}-project-edge')
BACKENDS = Path(f'/run/brai-{execution.INSTANCE}-project-backends')
REVISION = re.compile('[0-9a-f]{64}')
LABEL = re.compile(r'[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?')
DIRECTORY = os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW
ACTIONS = {
    'status': set(), 'publish_static': {'source'}, 'publish_app': set(),
    'rollback': {'revision'}, 'unpublish': set(), 'purge': {'revision'},
}


def key(owner):
    return hashlib.sha256(owner.encode()).hexdigest()


def revocation_marker(owner):
    return ACTIVE / ('.revoked-' + key(owner))


def selector_name(host):
    return "active-" + key(host)


def route_key(owner, project):
    return key(owner + '\0' + project)


def assignments(raw):
    if not isinstance(raw, dict) or set(raw) != {'zone', 'assignments'}:
        raise ValueError('Invalid domain registry')
    zone = raw['zone']
    if (not isinstance(zone, str) or '.' not in zone or len(zone) > 253
            or not all(LABEL.fullmatch(label) for label in zone.split('.')) or not isinstance(raw['assignments'], list)):
        raise ValueError('A dedicated DNS zone is required')
    hosts, projects = {}, set()
    for row in raw['assignments']:
        if not isinstance(row, dict) or set(row) != {'host', 'owner', 'project'}:
            raise ValueError('Invalid domain assignment')
        host, owner, project = row['host'], row['owner'], row['project']
        if (not isinstance(host, str) or len(host) > 253 or host.partition('.')[2] != zone
                or not LABEL.fullmatch(host.partition('.')[0]) or not isinstance(owner, str)
                or not owner or '\0' in owner or not isinstance(project, str) or not PROJECT_NAME.fullmatch(project)
                or host in hosts or (owner, project) in projects):
            raise ValueError('Domain must uniquely identify a project inside the dedicated zone')
        hosts[host] = (owner, project)
        projects.add((owner, project))
    return hosts


def read_assignments():
    from .broker import protected_json
    return assignments(protected_json(CONFIG))


def enabled(config):
    try:
        return execution.enabled(config) and CONFIG.is_file()
    except OSError:
        return False


def source_parts(source):
    if source == '.':
        return ()
    if (not isinstance(source, str) or '\0' in source
            or any(not part or part.startswith('.') for part in source.split('/'))):
        raise ValueError('Choose a relative public build directory')
    return source.split('/')


def validate(params):
    if not isinstance(params, dict):
        raise ValueError('Invalid publication request')
    action, project = params.get('action'), params.get('project')
    if (not isinstance(action, str) or action not in ACTIONS or set(params) != {'action', 'project'} | ACTIONS[action]
            or not isinstance(project, str) or not PROJECT_NAME.fullmatch(project)):
        raise ValueError('Invalid publication request')
    if 'revision' in params and (not isinstance(params['revision'], str) or not REVISION.fullmatch(params['revision'])):
        raise ValueError('Invalid publication revision')
    if 'source' in params:
        source_parts(params['source'])


def sync_dir(path):
    fd = os.open(path, DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


@contextmanager
def locked_directory(path):
    fd = os.open(path, DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def make_directory(path):
    try:
        path.mkdir(mode=0o755)
        path.chmod(0o755)
        sync_dir(path.parent)
    except FileExistsError:
        pass
    checked = path.lstat()
    if not stat.S_ISDIR(checked.st_mode) or checked.st_uid != os.geteuid() or checked.st_mode & 0o022:
        raise PermissionError('Unexpected publication directory')


def project_number(path):
    fd = os.open(path, DIRECTORY)
    try:
        attributes = bytearray(struct.calcsize('=IIIII8x'))
        fcntl.ioctl(fd, 0x801c581f, attributes, True)  # FS_IOC_FSGETXATTR
        flags, _, _, number, _ = struct.unpack('=IIIII8x', attributes)
        if not flags & 0x200 or not number:
            raise PermissionError('XFS project inheritance required')
        return number
    finally:
        os.close(fd)


def _identity(info):
    return (info.st_dev, info.st_ino, info.st_uid, info.st_mode, info.st_size, info.st_mtime_ns, info.st_ctime_ns)


@contextmanager
def open_owned(parent, name, uid, device, *, directory=False):
    # Inspect the pinned inode first. A privileged reader must never open a device or FIFO.
    anchor = os.open(name, os.O_PATH | os.O_NOFOLLOW, dir_fd=parent)
    try:
        info = os.fstat(anchor)
        if (info.st_dev != device or info.st_uid != uid
                or not (stat.S_ISDIR(info.st_mode) or not directory and stat.S_ISREG(info.st_mode))):
            raise PermissionError('Only owned regular files and directories can be published')
        flags = os.O_RDONLY | (os.O_DIRECTORY if stat.S_ISDIR(info.st_mode) else 0)
        fd = os.open(f'/proc/self/fd/{anchor}', flags)
        try:
            yield fd
        finally:
            os.close(fd)
    finally:
        os.close(anchor)


def _field(digest, value):
    digest.update(len(value).to_bytes(8, 'big'))
    digest.update(value)


def _tree(fd, output, uid, device, digest, relative=b''):
    prior = _identity(os.fstat(fd))
    total = 0
    for name in sorted(os.listdir(fd), key=os.fsencode):
        if name.startswith('.') and name != '.well-known':
            raise ValueError('Build directory contains hidden source or settings; choose a clean build output')
        name_bytes = relative + os.fsencode(name)
        with open_owned(fd, name, uid, device) as child:
            info = os.fstat(child)
            _field(digest, name_bytes)
            if stat.S_ISDIR(info.st_mode):
                digest.update(b'D')
                nested = output / name if output else None
                if nested:
                    nested.mkdir(mode=0o755)
                    nested.chmod(0o755)
                total += _tree(child, nested, uid, device, digest, name_bytes + b'/')
            else:
                digest.update(b'F')
                file_hash = hashlib.sha256()
                target = (output / name).open('xb') if output else None
                try:
                    remaining = info.st_size
                    while remaining:
                        chunk = os.read(child, min(remaining, 1024 * 1024))
                        if not chunk:
                            raise ValueError('Build file changed during publication')
                        remaining -= len(chunk)
                        file_hash.update(chunk)
                        if target:
                            target.write(chunk)
                    if target:
                        target.flush()
                        os.fchmod(target.fileno(), 0o644)
                        os.fsync(target.fileno())
                finally:
                    if target:
                        target.close()
                digest.update(file_hash.digest())
                total += info.st_size
                if _identity(os.fstat(child)) != _identity(info):
                    raise ValueError('Build file changed during publication')
    if _identity(os.fstat(fd)) != prior:
        raise ValueError('Build directory changed during publication')
    if output:
        sync_dir(output)
    return total


class Store:
    def __init__(self, storage, active):
        self.storage, self.active = Path(storage), Path(active)

    def prepare(self, owner, project):
        base = self.storage / 'publications' / key(owner)
        # The operator must have tagged this directory before accepting any bytes.
        execution._protected_directory(base)
        for path in (base / project, base / project / 'revisions'):
            make_directory(path)
        return base / project

    def selections(self, owner, project):
        owner_dir = self.active / key(owner)
        for path in (self.active, owner_dir, owner_dir / project):
            make_directory(path)
        return owner_dir / project

    def snapshot(self, project_dir, build_fd, project_uid):
        revisions = project_dir / 'revisions'
        device = os.fstat(build_fd).st_dev
        with locked_directory(revisions):
            # An interrupted copy is private and never selected. Clear its quota before retry.
            for orphan in revisions.glob('.stage-*'):
                shutil.rmtree(orphan)
            for deleted in revisions.glob('.purge-*'):
                if REVISION.fullmatch(deleted.name.removeprefix('.purge-')):
                    shutil.rmtree(deleted)
            first = hashlib.sha256(b'brai-static-v1\0')
            total = _tree(build_fd, None, project_uid, device, first)
            revision = first.hexdigest()
            release = revisions / revision
            if release.is_dir():
                return revision
            staging = Path(tempfile.mkdtemp(prefix='.stage-', dir=revisions))
            try:
                site = staging / 'site'
                site.mkdir(mode=0o755)
                site.chmod(0o755)
                copied = hashlib.sha256(b'brai-static-v1\0')
                if _tree(build_fd, site, project_uid, device, copied) != total or copied.hexdigest() != revision:
                    raise ValueError('Build output changed during publication; retry with a completed build')
                self._seal(staging, release, 'static', total)
            finally:
                if staging.exists():
                    shutil.rmtree(staging)
            return revision

    @staticmethod
    def _seal(staging, release, kind, size):
        # The filenames are also Caddy matchers. The marker is published with the whole tree.
        with (staging / kind).open('x') as marker:
            marker.write(str(size))
            marker.flush()
            os.fchmod(marker.fileno(), 0o644)
            os.fsync(marker.fileno())
        staging.chmod(0o755)
        sync_dir(staging)
        staging.rename(release)
        sync_dir(release.parent)

    def seal_app_locked(self, project_dir):
        """Вызывается с блокировками проекта и его версий после проверки приложения."""
        revisions = project_dir / 'revisions'
        revision = hashlib.sha256(b'brai-dynamic-endpoint-v1').hexdigest()
        release = revisions / revision
        if not release.exists():
            staging = Path(tempfile.mkdtemp(prefix='.stage-', dir=revisions))
            try:
                self._seal(staging, release, 'dynamic', 0)
            finally:
                if staging.exists():
                    shutil.rmtree(staging)
        return revision

    @staticmethod
    def info(project_dir, revision):
        path = project_dir / 'revisions' / revision
        for kind in ('static', 'dynamic'):
            marker = path / kind
            if marker.is_file():
                return {'revision': revision, 'kind': kind, 'bytes': int(marker.read_text('ascii'))}
        raise ValueError('Published version does not exist')

    @staticmethod
    def desired(project_dir):
        try:
            return json.loads((project_dir / 'desired.json').read_text('utf-8'))
        except FileNotFoundError:
            return None

    def deactivate(self, selections, project_dir):
        _close(selections)
        (project_dir / 'desired.json').unlink(missing_ok=True)
        sync_dir(project_dir)

    def activate(self, selections, project_dir, grant, host, revision):
        selected = selections / selector_name(host)
        for old in selections.glob("active-*"):
            if old != selected:
                old.unlink()
        self.info(project_dir, revision)
        value = {'grant':execution.grant_binding(grant), 'host':host, 'revision':revision}
        intended = project_dir / 'desired.json'
        with tempfile.NamedTemporaryFile(dir=project_dir, mode='w', delete=False) as state:
            temporary = Path(state.name)
            try:
                json.dump(value, state)
                state.flush()
                os.fsync(state.fileno())
                temporary.replace(intended)
            finally:
                temporary.unlink(missing_ok=True)
        sync_dir(project_dir)
        link = selected.parent / ('.active-' + uuid.uuid4().hex)
        try:
            link.symlink_to(project_dir / 'revisions' / revision)
            link.replace(selected)
            sync_dir(selected.parent)
        finally:
            link.unlink(missing_ok=True)

    def status(self, selections, project_dir, host):
        revisions = project_dir / 'revisions'
        desired = self.desired(project_dir)
        active = None
        if host and desired and desired['host'] == host:
            selected = selections / selector_name(host)
            expected = revisions / desired['revision']
            if selected.is_symlink() and selected.readlink() == expected:
                active = desired['revision']
        return {'host':host, 'url':('https://' + host) if host else None, 'active':active,
                'versions':[self.info(project_dir, item.name) for item in sorted(revisions.iterdir())
                            if REVISION.fullmatch(item.name)]}


def _check_storage(broker, profile, uid):
    account, owner_key = execution.scope(profile)
    settings = execution.load_settings(broker.config)
    owner_path = STORAGE / 'projects' / owner_key
    tree = STORAGE / 'publications' / owner_key
    execution.verify_volume(owner_path, settings['volumeUuid'])
    execution._protected_directory(owner_path.parent)
    execution._protected_directory(tree)
    info = owner_path.lstat()
    project_uid = pwd.getpwnam(account).pw_uid
    if (not stat.S_ISDIR(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o700
            or not project_uid or project_uid == uid or info.st_uid != project_uid
            or info.st_dev != tree.stat().st_dev or project_number(tree) != project_number(owner_path)):
        raise PermissionError('Owner project storage and published files must share the enforced XFS budget')
    return owner_path, project_uid


def _prepare_revision(store, owner, params, source_root, project_uid):
    action = params['action']
    if action not in ('publish_static', 'publish_app'):
        return store.storage / 'publications' / key(owner) / params['project'], params.get('revision')
    root_fd = os.open(source_root, DIRECTORY)
    try:
        if os.fstat(root_fd).st_uid != project_uid:
            raise PermissionError('Project owner changed')
        device = os.fstat(root_fd).st_dev
        with ExitStack() as opened:
            source_fd = opened.enter_context(open_owned(root_fd, params['project'], project_uid, device, directory=True))
            project_dir = store.prepare(owner, params['project'])
            if action == 'publish_app':
                # Сохраняем версию маршрута только после проверки приложения под блокировкой проекта.
                return project_dir, None
            for part in source_parts(params['source']):
                source_fd = opened.enter_context(open_owned(source_fd, part, project_uid, device, directory=True))
            return project_dir, store.snapshot(project_dir, source_fd, project_uid)
    finally:
        os.close(root_fd)


def _under_admission(profile, function, *args):
    # A cancelled asyncio caller cannot release the lease while its filesystem worker is running.
    fd = execution.admission_lock(key(profile['userId']), profile)
    try:
        return function(*args)
    finally:
        os.close(fd)


async def request(broker, uid, profile, params):
    validate(params)
    if not enabled(broker.config):
        raise PermissionError('Project publication unavailable')
    owner, project, action = profile['userId'], params['project'], params['action']
    current = await broker.authorize(uid, require_generation=True)
    if not execution.same_access(current, profile):
        raise PermissionError('Project publication grant changed')
    if action == 'purge':
        from . import storage_cleanup
        revision = params['revision']
        return await storage_cleanup.request(broker, uid, profile, {
            'items': [{'area': 'publication', 'id': project + '/' + revision, 'version': revision}],
        })
    host = next((name for name, binding in read_assignments().items() if binding == (owner, project)), None)
    if action not in {'status', 'unpublish'} and host is None:
        raise PermissionError('No domain assigned to this project')
    source_root, project_uid = await asyncio.to_thread(_check_storage, broker, profile, uid)
    store = Store(STORAGE, ACTIVE)
    try:
        project_dir, revision = await asyncio.to_thread(
            _under_admission, profile, _prepare_revision, store, owner, params, source_root, project_uid)
        current = await broker.authorize(uid, require_generation=True)
        if not execution.same_access(current, profile):
            raise PermissionError('Project publication grant changed')
        return await asyncio.to_thread(_under_admission, profile, _apply, store, owner, project, project_dir,
                                       host, profile, revision, action, project_uid)
    except OSError as error:
        if error.errno == errno.EDQUOT:
            failure = OSError('Недостаточно места для опубликованной версии.')
            failure.diagnostic = {'reason': 'OWNER_QUOTA_EXCEEDED', 'stage': 'broker'}
            raise failure from error
        raise


def _apply(store, owner, project, project_dir, host, profile, revision, action, project_uid):
    if not project_dir.exists():
        if action in ('status', 'unpublish'):
            return {'host': host, 'url': ('https://' + host) if host else None, 'active': None, 'versions': []}
        raise ValueError('Published version does not exist')
    with locked_directory(project_dir), ExitStack() as locks:
        # Порядок как при очистке версий. За время копирования сайта могут измениться и адрес, и допуск.
        if action == 'publish_app':
            locks.enter_context(locked_directory(project_dir / 'revisions'))
        registered = read_assignments()
        if host and registered.get(host) != (owner, project):
            raise PermissionError('Domain assignment changed')
        selections = store.active / key(owner) / project
        if action in ('publish_app', 'publish_static', 'rollback'):
            selections = store.selections(owner, project)
            if action == 'publish_app' or store.info(project_dir, revision)['kind'] == 'dynamic':
                from .project_compose import backend_authorized
                from .project_publication_edge import connect_backend
                if not backend_authorized(owner, project, profile['profileId'], execution.grant_binding(profile)['generation']):
                    raise PermissionError('Application endpoint is not active for this owner and generation')
                with connect_backend(owner, project, project_uid):
                    pass
            # Revocation can close the grant while an earlier request waits for this project lock.
            os.close(execution.admission_lock(key(owner), profile))
            if action == 'publish_app':
                revision = store.seal_app_locked(project_dir)
            store.activate(selections, project_dir, profile, host, revision)
        elif action == 'unpublish':
            store.deactivate(selections, project_dir)
        return store.status(selections, project_dir, host)


def _retained_storage(broker, profile, uid):
    """A former project owner has an XFS archive and UID binding even without an execution account."""
    owner_key = key(profile['userId'])
    settings = execution.load_settings(broker.config)
    execution.verify_volume(STORAGE, settings['volumeUuid'])
    archive = STORAGE / 'publications' / owner_key
    registry = STORAGE / 'owners'
    execution._protected_directory(archive)
    execution._protected_directory(registry)
    device = STORAGE.stat().st_dev
    if archive.stat().st_dev != device or registry.stat().st_dev != device:
        raise PermissionError('Publication archive is outside the quota filesystem')
    for name, value in ((owner_key, str(uid)), (str(uid), owner_key)):
        fd = os.open(registry / name, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077
                    or info.st_nlink != 1 or info.st_dev != device or os.read(fd, 128) != (value + '\n').encode()):
                raise PermissionError('Retained publication owner changed')
        finally:
            os.close(fd)
    project_root = STORAGE / 'projects' / owner_key
    # On downgrade ownership of this root returns to the operator; its original quota number survives.
    execution._protected_directory(project_root)
    if project_root.stat().st_dev != device or project_number(project_root) != project_number(archive):
        raise PermissionError('Retained publication quota owner changed')


async def remove_retained_revision(broker, uid, profile, project, revision, current):
    if profile.get('role') != 'guest' or not execution.enabled(broker.config):
        raise PermissionError('Retained publication cleanup unavailable')
    return await _remove_confirmed(broker, uid, profile, project, revision, current, retained=True)


async def remove_revision(broker, uid, profile, project, revision, current):
    if not enabled(broker.config) or profile.get('role') not in ('user', 'admin', 'creator'):
        raise PermissionError('Publication cleanup unavailable')
    return await _remove_confirmed(broker, uid, profile, project, revision, current, retained=False)


async def _remove_confirmed(broker, uid, profile, project, revision, current, *, retained):
    """Only storage_cleanup calls this after reconciling an immutable revision with the owner's turn."""
    validate({'action':'purge', 'project':project, 'revision':revision})
    async def check_turn():
        await current()
        checked = await broker.authorize(uid, require_generation=True)
        if not execution.same_access(checked, profile):
            raise PermissionError('Owner or profile generation changed')
    await check_turn()
    owner = profile['userId']
    store = Store(STORAGE, ACTIVE)
    project_dir = store.storage / 'publications' / key(owner) / project
    selections = store.active / key(owner) / project
    loop = asyncio.get_running_loop()

    def remove():
        if retained:
            _retained_storage(broker, profile, uid)
        else:
            _check_storage(broker, profile, uid)
        if not project_dir.exists():
            return {'status':'absent'}
        execution._protected_directory(project_dir)
        with locked_directory(project_dir), locked_directory(project_dir / 'revisions'):
            desired = store.desired(project_dir)
            if ((desired and desired['revision'] == revision)
                    or any(link.readlink().name == revision for link in selections.glob('active-*'))):
                return {'status':'active'}
            versions = project_dir / 'revisions'
            candidate = versions / revision
            tombstone = versions / ('.purge-' + revision)
            if not candidate.exists() and not tombstone.exists():
                return {'status':'absent'}
            if candidate.exists():
                info = store.info(project_dir, revision)
                if retained and info['kind'] != 'static':
                    return {'status':'changed'}
            # The event loop remains available to the broker while this thread holds both locks.
            asyncio.run_coroutine_threadsafe(check_turn(), loop).result()
            if tombstone.exists():
                shutil.rmtree(tombstone)
            if candidate.exists():
                candidate.rename(tombstone)
                sync_dir(versions)
                shutil.rmtree(tombstone)
            sync_dir(versions)
        return {'status':'deleted'}

    if retained:
        return await asyncio.to_thread(remove)
    return await asyncio.to_thread(_under_admission, profile, remove)


def revoke(owner, *, expected_generation=None):
    """Lifecycle calls under its exclusive grant lock, before downgrading the account."""
    base = STORAGE / 'publications' / key(owner)
    runtime = ACTIVE / key(owner)
    if not base.exists():
        if runtime.exists():
            execution._protected_directory(runtime)
            for project in runtime.iterdir():
                if PROJECT_NAME.fullmatch(project.name):
                    for link in project.glob('active-*'):
                        link.unlink()
                    sync_dir(project)
        return
    execution._protected_directory(base)
    store = Store(STORAGE, ACTIVE)
    for project_dir in base.iterdir():
        if PROJECT_NAME.fullmatch(project_dir.name):
            with locked_directory(project_dir):
                value = store.desired(project_dir)
                if expected_generation is None or value is None or value['grant']['generation'] == expected_generation:
                    store.deactivate(store.active / key(owner) / project_dir.name, project_dir)


def suspend_backend(owner, project):
    """After the application is marked stopped, exclude it from new public requests."""
    if not isinstance(project, str) or not PROJECT_NAME.fullmatch(project):
        raise ValueError('Invalid project')
    base = STORAGE / 'publications' / key(owner) / project
    selectors = ACTIVE / key(owner) / project
    if not selectors.exists():
        return
    execution._protected_directory(selectors)
    if not base.exists():
        _close(selectors)
        return
    execution._protected_directory(base)
    with locked_directory(base):
        for link in selectors.glob('active-*'):
            if (link / 'dynamic').is_file() or not link.exists():
                link.unlink()
        sync_dir(selectors)


def _close(selectors, keep=None):
    if selectors.exists():
        for link in selectors.glob('active-*'):
            if link != keep:
                link.unlink()
        sync_dir(selectors)


def _close_if_current(base, selectors, wanted):
    if base.is_dir():
        with locked_directory(base):
            try:
                current = Store.desired(base)
            except (OSError, ValueError):
                _close(selectors)
                return
            if current == wanted:
                _close(selectors)
    else:
        _close(selectors)


def _bindings(root, active):
    if not root.exists():
        return set()
    execution._protected_directory(root)
    result = set()
    for owner in root.iterdir():
        if not REVISION.fullmatch(owner.name):
            continue
        execution._protected_directory(owner)
        for project in owner.iterdir():
            if PROJECT_NAME.fullmatch(project.name):
                execution._protected_directory(project)
                if (project / 'desired.json').exists() or active and any(project.glob('active-*')):
                    result.add((owner.name, project.name))
    return result


def _restore_checked(broker, uid, grant, store, project, wanted):
    owner, host = grant['userId'], wanted['host']
    base = store.storage / 'publications' / key(owner) / project
    with locked_directory(base):
        if Store.desired(base) != wanted:
            return True  # A newer request has won.
        selectors = store.selections(owner, project)
        if read_assignments().get(host) != (owner, project):
            _close(selectors)
            return True
        _, project_uid = _check_storage(broker, grant, uid)
        revision = wanted['revision']
        if not isinstance(revision, str) or not REVISION.fullmatch(revision):
            raise ValueError('Invalid publication receipt')
        kind = store.info(base, revision)['kind']
        link = selectors / selector_name(host)
        target = base / 'revisions' / revision
        if kind == 'dynamic':
            from .project_compose import backend_authorized
            if not backend_authorized(owner, project, grant['profileId'], grant['generation']):
                _close(selectors)
                return True
            if not link.is_symlink() or link.readlink() != target:
                from .project_publication_edge import connect_backend
                with connect_backend(owner, project, project_uid):
                    pass
        os.close(execution.admission_lock(key(owner), grant))
        if link.is_symlink() and link.readlink() == target:
            _close(selectors, keep=link)
        else:
            store.activate(selectors, base, grant, host, revision)
        return True


async def reconcile(broker):
    """Restore only the unchanged intent, current Auth generation and exact assigned hostname."""
    if not enabled(broker.config):
        if execution.installed_instance(broker.config):
            for owner_key, project in _bindings(ACTIVE, True):
                _close(ACTIVE / owner_key / project)
        return {'state':'ready'}
    store = Store(STORAGE, ACTIVE)
    volatile = _bindings(store.active, True)
    try:
        bindings = volatile | _bindings(store.storage / 'publications', False)
    except (OSError, ValueError):
        for owner_key, project in volatile:
            _close(store.active / owner_key / project)
        return {'state':'pending'}
    if not bindings:
        return {'state':'ready'}
    try:
        hosts = read_assignments()
        registry = broker.profiles()
    except Exception:
        for owner_key, project in bindings:
            _close(store.active / owner_key / project)
        return {'state':'pending'}
    pending = False
    for owner_key, project in bindings:
        base = store.storage / 'publications' / owner_key / project
        selectors = store.active / owner_key / project
        wanted = None
        try:
            wanted = store.desired(base)
            grant = wanted['grant'] if wanted else {}
            owner = grant.get('userId')
            match = [(uid, row) for uid, row in registry.items()
                     if owner and row.get('userId') == owner and row.get('status') == 'active'
                     and row.get('profileId') == grant.get('profileId')]
            if (not wanted or not isinstance(owner, str) or key(owner) != owner_key or len(match) != 1
                    or hosts.get(wanted.get('host')) != (owner, project)):
                await asyncio.to_thread(_close_if_current, base, selectors, wanted)
                continue
            uid = match[0][0]
            current = await broker.authorize(uid, require_generation=True)
            if (grant.get('role') not in ('user', 'admin', 'creator')
                    or execution.grant_binding(current) != grant):
                await asyncio.to_thread(_close_if_current, base, selectors, wanted)
                continue
            await asyncio.to_thread(_under_admission, grant, _restore_checked, broker, uid, grant, store, project, wanted)
        except Exception:
            # A temporary outage keeps the intent for recovery. Never keep serving an unverified route.
            await asyncio.to_thread(_close_if_current, base, selectors, wanted)
            pending = True
    return {'state':'pending' if pending else 'ready'}
