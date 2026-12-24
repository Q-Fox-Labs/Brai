# ABOUTME: Persist the desired state of DEV owner applications and reconcile it against current Auth.
# ABOUTME: A distinct root-owned journal serializes each owner's changes and records start receipts.
import asyncio
from contextlib import asynccontextmanager, closing, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import stat
import uuid
from weakref import WeakValueDictionary

from . import project_execution as execution
from .project_compose_runtime import Runtime, StorageFailure, check_grant, _docker_socket, _engine_request, _owner_metadata, owner_docker_volumes
from .project_compose_spec import ROLES, identity_key, validate


STATE = Path(f'/var/lib/brai-{execution.INSTANCE}-project-apps')
LOCAL_CONFIG = {'registryPath': execution.REGISTRY}
BINDING = ('userId', 'profileId', 'generation', 'role')


def enabled(config):
    try:
        return execution.enabled(config) and STATE.is_dir()
    except OSError:
        return False


def _directory():
    execution._protected_directory(STATE)
    if stat.S_IMODE(STATE.stat().st_mode) != 0o700:
        raise PermissionError('Журнал приложений недоступен.')


@contextmanager
def _guard(owner):
    _directory()
    key = hashlib.sha256(owner.encode()).hexdigest()
    fd = os.open(STATE / (key + '.lock'), os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o077:
            raise PermissionError('Недопустимый файл блокировки приложения.')
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise BlockingIOError('Управление приложениями этого владельца уже выполняется.') from None
        yield
    finally:
        os.close(fd)


_owner_locks = WeakValueDictionary()


@asynccontextmanager
async def _owner_state(owner, *, background=False):
    # A status request just after start can overlap the broker's own health check.
    # Readers wait locally; the supervisor moves on when another task owns this account.
    lock = _owner_locks.get(owner)
    if lock is None:
        lock = asyncio.Lock()
        _owner_locks[owner] = lock
    if background and lock.locked():
        raise BlockingIOError('Выполняется другая операция с приложениями владельца.')
    async with lock:
        with _guard(owner), _database() as db:
            yield db


@contextmanager
def _database():
    _directory()
    path = STATE / 'applications.sqlite3'
    fd = os.open(path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o077:
            raise PermissionError('Недопустимая база приложений.')
    finally:
        os.close(fd)
    with closing(sqlite3.connect(path)) as db:
        db.row_factory = sqlite3.Row
        db.execute('PRAGMA synchronous = FULL')
        db.executescript('''
            CREATE TABLE IF NOT EXISTS apps (
                owner TEXT NOT NULL, project TEXT NOT NULL, kind TEXT NOT NULL, profile TEXT NOT NULL,
                uid INTEGER NOT NULL, spec TEXT NOT NULL, revision TEXT NOT NULL,
                desired TEXT NOT NULL,
                settled INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(owner,project)
            );
            CREATE TABLE IF NOT EXISTS image_imports (
                owner TEXT NOT NULL, request TEXT NOT NULL, loaded INTEGER NOT NULL, PRIMARY KEY(owner,request)
            );
            CREATE TABLE IF NOT EXISTS starts (
                owner TEXT NOT NULL, request TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(owner,request)
            );
            CREATE TABLE IF NOT EXISTS cleanup (
                owner TEXT NOT NULL, command TEXT NOT NULL, result TEXT NOT NULL, PRIMARY KEY(owner,command)
            );
            CREATE TABLE IF NOT EXISTS storage_failures (
                owner TEXT NOT NULL, request TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(owner,request)
            );
        ''')
        yield db


def _binding(profile):
    return {field: profile[field] for field in BINDING}


async def _authorize(broker, uid, expected, kind, *, restoring=False):
    fresh = await broker.authorize(uid, require_generation=True)
    bound = (execution.grant_binding(fresh) == execution.grant_binding(expected) if restoring
             else execution.same_access(fresh, expected))
    if not bound or fresh['role'] not in ROLES[kind]:
        raise PermissionError('Роль или профиль проекта изменились.')
    return {**fresh, 'uid': uid}


def _saved(db, owner, name):
    return db.execute('SELECT * FROM apps WHERE owner=? AND project=?', (owner, name)).fetchone()


def _replay_storage_failure(db, owner, revision):
    row = db.execute('SELECT reason FROM storage_failures WHERE owner=? AND request=?', (owner, revision)).fetchone()
    if row:
        raise StorageFailure(row['reason'])


def _record_storage_failure(db, owner, revision, error):
    db.execute('INSERT OR REPLACE INTO storage_failures VALUES (?,?,?)',
               (owner, revision, error.diagnostic['reason']))


def _intend_start(db, uid, profile, kind, params, existing):
    owner, name, revision = profile['userId'], params['project'], params['requestId']
    spec = {key: params[key] for key in ('command', 'manifest', 'webService') if key in params}
    snapshot = json.dumps(execution.grant_binding(profile), separators=(',', ':'), sort_keys=True)
    serialized = json.dumps(spec, separators=(',', ':'), sort_keys=True)
    digest = hashlib.sha256(json.dumps([name, kind, snapshot, serialized]).encode()).hexdigest()
    with db:
        receipt = db.execute('SELECT digest FROM starts WHERE owner=? AND request=?', (owner, revision)).fetchone()
        if receipt is not None:
            if receipt['digest'] != digest:
                raise ValueError('UUID уже использован для другой версии приложения.')
            _replay_storage_failure(db, owner, revision)
            if not existing or existing['revision'] != revision or existing['desired'] != 'running':
                return False
            return True
        if existing and (existing['kind'] != kind or existing['desired'] == 'removed' and not existing['settled']):
            raise ValueError('Завершите удаление предыдущего приложения этого проекта.')
        if kind == 'compose':
            previous = json.loads(existing['spec']) if existing else {}
            manifest = spec['manifest']
            # Detached volumes stay owned by this project until their exact identities are removed.
            retained = {**previous.get('manifest', {}).get('volumes', {}), **manifest.get('volumes', {})}
            if retained:
                ids = {key:previous.get('volumeIds', {}).get(key) or str(uuid.uuid4()) for key in retained}
                spec = {**spec, 'manifest':{**manifest, 'volumes':retained}, 'volumeIds':ids}
                serialized = json.dumps(spec, separators=(',', ':'), sort_keys=True)
        db.execute('INSERT INTO starts VALUES (?,?,?)', (owner, revision, digest))
        db.execute('''INSERT INTO apps(owner,project,kind,profile,uid,spec,revision,desired) VALUES (?,?,?,?,?,?,?,'running')
            ON CONFLICT(owner,project) DO UPDATE SET profile=excluded.profile,uid=excluded.uid,spec=excluded.spec,
            revision=excluded.revision,desired='running',settled=0''',
            (owner, name, kind, snapshot, uid, serialized, revision))
    return True


def _stop_intent(db, row, desired):
    with db:
        db.execute('UPDATE apps SET desired=?,settled=0 WHERE owner=? AND project=?',
                   (desired, row['owner'], row['project']))


def _suspend(owner, project):
    from .project_publication import suspend_backend
    suspend_backend(owner, project)


async def _apply(db, row, runtime):
    spec, kind = json.loads(row['spec']), row['kind']
    if row['desired'] == 'running':
        if row['settled']:
            try:
                observed = await runtime.status(kind, spec)
                if observed['state'] in ('active', 'activating', 'running'):
                    return False
            except (FileNotFoundError, ConnectionRefusedError):
                # The live owner grant permits starting their daemon again after reboot.
                pass
            with db:
                db.execute('UPDATE apps SET settled=0 WHERE owner=? AND project=?', (row['owner'], row['project']))
        _suspend(row['owner'], row['project'])
        try:
            await runtime.start(kind, spec, row['revision'])
        except StorageFailure as error:
            with db:
                _record_storage_failure(db, row['owner'], row['revision'], error)
                db.execute("UPDATE apps SET desired='stopped',settled=0 WHERE owner=? AND project=?",
                           (row['owner'], row['project']))
            try:
                await _apply(db, _saved(db, row['owner'], row['project']), runtime)
            except (RuntimeError, OSError, ValueError):
                # The committed stop stays pending for the next authorized reconciliation.
                pass
            raise
    else:
        try:
            _suspend(row['owner'], row['project'])
        finally:
            await runtime.stop(kind, spec, remove_containers=row['desired'] == 'removed')
    with db:
        keep_volumes = kind == 'compose' and spec['manifest'].get('volumes')
        if row['desired'] == 'removed' and not keep_volumes:
            db.execute('DELETE FROM apps WHERE owner=? AND project=?', (row['owner'], row['project']))
        else:
            db.execute('UPDATE apps SET settled=1 WHERE owner=? AND project=?', (row['owner'], row['project']))
    return True


async def _check_running_grant(db, broker, row, profile, runtime, *, restoring=False):
    try:
        await _authorize(broker, row['uid'], profile, row['kind'], restoring=restoring)
        check_grant(profile)
    except PermissionError:
        _stop_intent(db, row, 'stopped')
        await _apply(db, _saved(db, row['owner'], row['project']), runtime)
        raise
    except (OSError, ValueError, RuntimeError):
        # Close access immediately; only fresh authorization may resume the existing intent.
        with db:
            db.execute('UPDATE apps SET settled=0 WHERE owner=? AND project=?', (row['owner'], row['project']))
        try:
            _suspend(row['owner'], row['project'])
        finally:
            await runtime.stop(row['kind'], json.loads(row['spec']), remove_containers=False)
        raise


async def _load_image(db, broker, uid, profile, params, runtime):
    owner, revision = profile['userId'], params['requestId']
    digest = hashlib.sha256(json.dumps(['compose.load_image', _binding(profile), params['project'], params['archive']],
                                      sort_keys=True, separators=(',', ':')).encode()).hexdigest()
    receipt = db.execute("""SELECT s.digest, i.loaded FROM starts s LEFT JOIN image_imports i USING(owner,request)
                            WHERE s.owner=? AND s.request=?""", (owner, revision)).fetchone()
    if receipt is not None:
        if receipt['digest'] != digest or receipt['loaded'] is None:
            raise ValueError('UUID использован для другой операции.')
        _replay_storage_failure(db, owner, revision)
        return {'state':'loaded' if receipt['loaded'] else 'outcome_unknown', 'requestId':revision}

    reserved = False
    async def reserve():
        nonlocal reserved
        await _authorize(broker, uid, profile, 'compose')
        check_grant(profile)
        with db:
            db.execute('INSERT INTO starts VALUES (?,?,?)', (owner, revision, digest))
            db.execute('INSERT INTO image_imports VALUES (?,?,0)', (owner, revision))
        reserved = True

    try:
        await runtime.load_image(params['archive'], reserve)
    except StorageFailure as error:
        if reserved:
            with db:
                _record_storage_failure(db, owner, revision, error)
        raise
    with db:
        db.execute('UPDATE image_imports SET loaded=1 WHERE owner=? AND request=?', (owner, revision))
    await _authorize(broker, uid, profile, 'compose')
    check_grant(profile)
    return {'state':'loaded', 'requestId':revision}


async def _remove_object(broker, uid, profile, current, *args):
    from .storage_cleanup import context
    settings = execution.load_settings(broker.config)
    async with _owner_state(profile['userId']) as db:
        checked = await _authorize(broker, uid, profile, 'compose')
        _, key = execution.scope(checked)
        grant = execution.admission_lock(key, checked)
        try:
            await current()
            turn = broker.turns[uid]
            scope = context(profile,turn)
            claim = turn.get('storageAuthorized')
            if args[0] == 'remove-image':
                item = {'area':'docker','id':args[1],'version':args[1].removeprefix('sha256:')}
            else:
                item = {'area':'docker','id':'volume:'+args[1],'version':args[2]}
            if not claim or claim[:2] != (scope,turn['inputId']) or item not in claim[2]:
                raise PermissionError('Для этого объекта требуется точная команда владельца или подтверждение списка.')
            command = hashlib.sha256(json.dumps([scope, turn['inputId'], args]).encode()).hexdigest()
            owner = checked['userId']
            prior = db.execute('SELECT result FROM cleanup WHERE owner=? AND command=?', (owner,command)).fetchone()
            if prior:
                return {'status':prior['result']}
            runtime = Runtime(checked, '', settings)
            await runtime._ensure_engine()
            await runtime._docker_client()
            path = _docker_socket(runtime.account, key)
            await _authorize(broker, uid, checked, 'compose')
            await current()
            check_grant(checked)
            with db:
                db.execute("INSERT INTO cleanup VALUES (?,?,'unconfirmed')", (owner,command))
            result = await _engine_request(path, execution.STORAGE / 'docker' / key / 'engine', runtime.account, *args)
            with db:
                db.execute('UPDATE cleanup SET result=? WHERE owner=? AND command=?', (result['status'], owner, command))
                if args[0] == 'remove-volume' and result['status'] in ('removed','absent'):
                    _forget_removed_volume(db, owner, args[1])
            return result
        finally:
            os.close(grant)


def _forget_removed_volume(db, owner, name):
    from .project_compose_engine import VOLUME_NAME
    namespace, label = VOLUME_NAME.fullmatch(name).groups()
    for row in db.execute("SELECT project,spec,desired FROM apps WHERE owner=? AND kind='compose'", (owner,)):
        if namespace != 'brai-' + identity_key(owner, row['project']):
            continue
        spec = json.loads(row['spec'])
        declared = spec['manifest'].get('volumes', {})
        if row['desired'] == 'removed':
            declared.pop(label, None)
            spec.get('volumeIds', {}).pop(label, None)
        elif label in declared:
            # The next deliberate start creates a new incarnation, even within the same second.
            spec.setdefault('volumeIds', {})[label] = str(uuid.uuid4())
        if declared or row['desired'] != 'removed':
            db.execute('UPDATE apps SET spec=? WHERE owner=? AND project=?', (json.dumps(spec), owner, row['project']))
        else:
            db.execute('DELETE FROM apps WHERE owner=? AND project=?', (owner,row['project']))
        return


async def remove_image(broker, uid, profile, image, current):
    """Called only after storage_cleanup selected the exact object in a private owner turn."""
    from .project_compose_engine import IMAGE_ID
    if not isinstance(image, str) or not IMAGE_ID.fullmatch(image):
        raise ValueError('Требуется полный sha256 ID образа.')
    return await _remove_object(broker, uid, profile, current, 'remove-image', image)


async def remove_volume(broker, uid, profile, item, current):
    from .project_compose_engine import VOLUME_NAME
    name = item['id'].removeprefix('volume:')
    if not item['id'].startswith('volume:') or not VOLUME_NAME.fullmatch(name):
        raise ValueError('Требуется точный ID тома из каталога.')
    return await _remove_object(broker, uid, profile, current, 'remove-volume', name, item['version'])


async def _select_volumes(broker, uid, profile, params):
    from . import storage_cleanup
    owner, project = profile['userId'], params['project']
    async with _owner_state(owner) as db:
        checked = await _authorize(broker, uid, profile, 'compose')
        row = _saved(db, owner, project)
        if row and (row['kind'] != 'compose' or row['desired'] != 'removed' or not row['settled']):
            return {'state':'remove_containers_first',
                    'message':'Сначала выполните compose.remove с сохранением томов. Затем выберите данные для удаления.'}
        records = await owner_docker_volumes(checked, execution.load_settings(broker.config))
        if records is None:
            raise RuntimeError('Не удалось сверить список томов личного Docker.')
        namespace = 'brai-' + identity_key(owner, project)
        items = [{'area':'docker','id':r['id'],'version':r['version']} for r in records if r['namespace'] == namespace]
        if not items:
            if row:
                with db:
                    db.execute('DELETE FROM apps WHERE owner=? AND project=?', (owner,project))
            return {'state':'removed','volumesRetained':False}
    # The consent boundary owns the notice and calls remove_volume for the approved objects.
    return await storage_cleanup.request(broker, uid, checked, {'items':items})


async def request(broker, uid, profile, params):
    kind, action = validate(params, profile.get('role'))
    if kind == 'compose' and action == 'remove' and params.get('deleteVolumes') is True:
        return await _select_volumes(broker, uid, profile, params)
    if action == 'remove_image':
        from . import storage_cleanup
        image = params['image']
        return await storage_cleanup.request(broker, uid, profile, {'items': [
            {'area':'docker', 'id':image, 'version':image.removeprefix('sha256:')}]})
    settings = execution.load_settings(broker.config)
    owner, name = profile['userId'], params['project']
    async with _owner_state(owner) as db:
        checked = await _authorize(broker, uid, profile, kind)
        _, key = execution.scope(checked)
        grant = execution.admission_lock(key, checked)
        try:
            runtime = Runtime(checked, name, settings)
            if action == 'images':
                page = await _owner_metadata(checked, settings, 'images', params.get('cursor', ''))
                if page is None:
                    raise RuntimeError('Личный Docker недоступен для чтения списка образов.')
                return {**page,'items':[{**item, 'area':'docker','version':item['id'].removeprefix('sha256:')}
                                       for item in page['items']]}
            if action == 'load_image':
                return await _load_image(db, broker, uid, checked, params, runtime)
            row = _saved(db, owner, name)
            if row and row['kind'] != kind:
                raise ValueError('У приложения другой тип.')
            if action == 'start':
                runtime.project_ready()
                if not _intend_start(db, uid, checked, kind, params, row):
                    return {'state': 'superseded', 'requestId': params['requestId']}
            elif not row:
                return {'state': 'absent'} if action != 'logs' else {'entries': [], 'hasMore': False, 'nextCursor': None}
            elif action == 'status':
                if row['desired'] == 'removed' and row['settled']:
                    return {'state':'removed', 'volumesRetained':True}
                status = await runtime.status(kind, json.loads(row['spec']))
                return {**status, 'desired': row['desired'], 'requestId': row['revision']}
            elif action == 'logs':
                return await runtime.logs(kind, params.get('cursor'))
            else:
                if action == 'stop' and row['desired'] == 'removed':
                    return {'state': 'removed'}
                _stop_intent(db, row, 'removed' if action == 'remove' else 'stopped')
            row = _saved(db, owner, name)
            await _authorize(broker, uid, checked, kind)
            await _apply(db, row, runtime)
            if row['desired'] == 'running':
                await _check_running_grant(db, broker, row, checked, runtime)
            return {'state': row['desired'], 'requestId': row['revision']}
        finally:
            os.close(grant)


async def revoke(profile, *, processes_stopped=False):
    """Retire owner intents; lifecycle may supply a separately confirmed, empty owner process slice."""
    owner = profile['userId']
    with _guard(owner), _database() as db:
        rows = db.execute("SELECT * FROM apps WHERE owner=? AND (desired='running' OR settled=0)", (owner,)).fetchall()
        # Persist every stop first, including cancellation of any pending destructive user request.
        with db:
            db.execute("UPDATE apps SET desired='stopped',settled=0 "
                       "WHERE owner=? AND (desired='running' OR settled=0)", (owner,))
        failures = []
        for row in rows:
            saved = _saved(db, owner, row['project'])
            try:
                if processes_stopped:
                    _suspend(owner, row['project'])
                    with db:
                        db.execute('UPDATE apps SET settled=1 WHERE owner=? AND project=?',(owner,row['project']))
                    continue
                runtime = Runtime({**json.loads(saved['profile']), 'uid': saved['uid']}, row['project'], None)
                # On revocation avoid needing Auth or a live settings read just to stop an ordinary service.
                if row['kind'] == 'compose':
                    runtime.settings = execution.load_settings(LOCAL_CONFIG)
                await _apply(db, saved, runtime)
            except (OSError, RuntimeError, ValueError) as exc:
                failures.append(type(exc).__name__)
        if failures:
            raise RuntimeError('Остановка приложений ещё не подтверждена.')


async def reconcile(broker):
    """Run at broker startup and lifecycle changes; the caller schedules retries of unavailable targets."""
    if not enabled(broker.config):
        return {'state':'ready', 'watchRunning':False, 'changed':False}
    settings = execution.load_settings(broker.config)
    with _database() as db:
        pairs = db.execute('SELECT owner,project FROM apps WHERE settled=0 OR desired=\'running\'').fetchall()
    pending = changed = False
    for owner, project in pairs:
        try:
            async with _owner_state(owner, background=True) as db:
                row = _saved(db, owner, project)
                if not row:
                    continue
                original = {**json.loads(row['profile']), 'uid': row['uid']}
                runtime = Runtime(original, project, settings)
                if row['desired'] != 'running':
                    changed |= await _apply(db, row, runtime)
                    continue
                try:
                    checked = await _authorize(broker, row['uid'], original, row['kind'], restoring=True)
                    _, key = execution.scope(original)
                    grant = execution.admission_lock(key, original)
                except (BlockingIOError, ConnectionError, TimeoutError):
                    raise
                except PermissionError:
                    _stop_intent(db, row, 'stopped')
                    changed |= await _apply(db, _saved(db, owner, project), runtime)
                    continue
                try:
                    changed |= await _apply(db, row, runtime)
                    await _check_running_grant(db, broker, row, checked, runtime, restoring=True)
                finally:
                    os.close(grant)
        except (OSError, ValueError, RuntimeError, KeyError, sqlite3.Error):
            pending = True
    from .project_compose_archive import schedule_recovery
    with _database() as db:
        pending |= schedule_recovery(broker,db,settings)
        watch_running = db.execute("SELECT 1 FROM apps WHERE desired='running' LIMIT 1").fetchone() is not None
    return {'state':'pending' if pending else 'ready', 'watchRunning':watch_running, 'changed':changed}


def backend_authorized(owner, project, profile_id, generation):
    """Read only route metadata. The edge still authenticates the live account and Unix peer on every connection."""
    with _database() as db:
        row = db.execute("""SELECT desired, settled, profile, kind,
            CASE WHEN kind='compose' THEN json_extract(spec,'$.webService') END AS web_service
            FROM apps WHERE owner=? AND project=?""", (owner, project)).fetchone()
        if row is None or row['desired'] != 'running' or not row['settled']:
            return False
        binding = json.loads(row['profile'])
        return (binding['userId'] == owner and binding['profileId'] == profile_id
                and binding['generation'] == generation and (row['kind'] == 'app' or bool(row['web_service'])))
