# ABOUTME: Записывает результат Понимания в проверенный личный куб MemOS.
# ABOUTME: До add фиксирует intent; после потери ответа восстанавливает результат чтением.
"""Закрытый owner adapter, вызываемый только на административном сокете памяти."""

from contextlib import closing, contextmanager
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import time
from uuid import UUID


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def digest(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def text(value):
    return isinstance(value, str) and bool(value.strip()) and '\0' not in value


def valid_uuid(value):
    try:
        return isinstance(value, str) and str(UUID(value)) == value
    except ValueError:
        return False


class MemoryInputError(ValueError):
    """Подтверждённый отказ формы, владельца или целостности."""


def material_text(understood, *, legacy=False):
    summary = understood.get('summary')
    if isinstance(summary, dict):
        for name in (('detailed', 'short') if legacy else ('short', 'detailed')):
            if text(summary.get(name)):
                return summary[name].strip()
    parts = dict.fromkeys(row['text'].strip() for row in understood.get('representations') or []
                          if isinstance(row, dict) and text(row.get('text')))
    if parts:
        return next(iter(parts)) if legacy else '\n\n'.join(parts)
    raise MemoryInputError('INTAKE_MEMORY_INVALID')


def validate_scope(scope):
    if (not isinstance(scope, dict) or set(scope) != {'userId', 'profileId', 'generation', 'role', 'authorTelegramId'}
            or not valid_uuid(scope['profileId']) or not text(scope['userId'])
            or scope['role'] not in ('creator', 'admin', 'user', 'guest') or not text(scope['authorTelegramId'])
            or not re.fullmatch(r'[1-9][0-9]*', scope['authorTelegramId'])
            or type(scope['generation']) is not int or scope['generation'] < 0):
        raise MemoryInputError('INTAKE_MEMORY_INVALID')
    return scope


def validate(body):
    if (not isinstance(body, dict) or set(body) != {'scope', 'understanding'}
            or not isinstance(body['understanding'], dict)):
        raise MemoryInputError('INTAKE_MEMORY_INVALID')
    scope, understood = validate_scope(body['scope']), body['understanding']
    provenance, source = (understood.get(key) for key in ('provenance', 'source'))
    if (not text(understood.get('resultRef')) or len(understood['resultRef']) > 255
            or type(understood.get('version')) is not int or understood['version'] < 1
            or not isinstance(provenance, dict) or set(provenance) != {'packetId', 'materialId', 'revision', 'inputHash'}
            or not valid_uuid(provenance['packetId'])
            or not text(provenance['materialId']) or len(provenance['materialId']) > 255
            or type(provenance['revision']) is not int or not 1 <= provenance['revision'] <= 2147483647
            or not isinstance(provenance['inputHash'], str) or not re.fullmatch(r'[0-9a-f]{64}', provenance['inputHash'])
            or not isinstance(source, dict) or not text(source.get('inboxRef')) or source.get('direction') not in ('incoming', 'outgoing')
            or not isinstance(understood.get('representations'), list)
            or not isinstance(understood.get('coverage'), list)):
        raise MemoryInputError('INTAKE_MEMORY_INVALID')
    try:
        digest(understood)
    except (TypeError, ValueError, RecursionError):
        raise MemoryInputError('INTAKE_MEMORY_INVALID') from None
    return scope, understood, material_text(understood)


def protected_directory(path):
    if not isinstance(path, str) or not Path(path).is_absolute() or str(Path(path)) != path or '..' in Path(path).parts:
        raise ValueError('Invalid Intake memory journal path')
    directory = Path(path)
    for parent in (directory, *directory.parents):
        info = parent.lstat()
        denied = 0o077 if parent == directory else 0o022
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & denied:
            raise ValueError('Unprotected Intake memory journal')
    return directory


class Journal:
    """Хранит только идентичность write intent и проверенный ID MemOS."""

    def __init__(self, directory):
        self.directory = Path(directory)

    @contextmanager
    def transaction(self, key):
        flags = os.O_RDWR | os.O_NOFOLLOW | os.O_CREAT | os.O_CLOEXEC
        fd = os.open(self.directory / 'journal.lock', flags, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield self.directory / (key + '.json')
        finally:
            os.close(fd)

    @staticmethod
    def load(path):
        try:
            return json.loads(path.read_bytes())
        except FileNotFoundError:
            return None

    def save(self, path, value):
        fd, temporary = tempfile.mkstemp(prefix='.intake-memory-', dir=self.directory)
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as output:
                output.write(canonical(value))
                output.flush()
                os.fsync(output.fileno())
            os.replace(temporary, path)
            fd = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            Path(temporary).unlink(missing_ok=True)


def current_profile(boundary, scope, cube):
    from .memory_gateway import Denied

    profiles = boundary.registry_loader(boundary.registry)
    match = [(uid, profile) for uid, profile in profiles.items() if profile['userId'] == scope['userId']]
    if len(match) != 1:
        raise Denied('INTAKE_MEMORY_SCOPE_DENIED')
    uid, profile = match[0]
    if (profile['status'] != 'active' or profile['profileId'] != scope['profileId']
            or str(profile['telegramId']) != scope['authorTelegramId']
            or profile.get('role') != scope['role'] or cube not in profile['cubes']):
        raise Denied('INTAKE_MEMORY_SCOPE_DENIED')
    if not boundary.authorize(scope['userId'], scope['profileId'], scope['generation']):
        raise Denied('INTAKE_MEMORY_SCOPE_DENIED')
    return uid, profile


def memory_database_ready(boundary, profile=None):
    """Проверить доступ к PostgreSQL через пустой защищённый поток MemOS."""
    from .memory_gateway import physical_cube

    timeout = 4  # Совпадает с имеющимся health запроса MemOS.
    if profile is None:
        cube = owner = 'bootstrap'
        client = boundary.clients({'base_url': boundary.upstream, 'user_id': owner,
                                   'cube_id': cube, 'request_timeout': timeout})
        filters = {'id': ''}
    else:
        cube, owner = physical_cube(profile, 'main'), profile['userId']
        client = boundary.client(profile, 'main')
        filters = boundary.filters(profile, {'id': ''})
    capabilities = client.request('/product/memory_capabilities', timeout=timeout).get('data')
    if (not isinstance(capabilities, dict)
            or any(type(capabilities.get(name)) is not int or capabilities[name] != 1
                   for name in ('memory_stream', 'recall_index'))):
        return False
    request = {'mem_cube_id': cube, 'user_id': owner, 'filter': filters}
    with closing(client.iter_memory(request, time.monotonic() + timeout)) as rows:
        return next(rows, None) is None


def memory_status(boundary, body):
    """Проверить готовность без создания intent, запуска модели и добавления памяти."""
    if set(body) - {'scope'}:
        raise MemoryInputError('INTAKE_MEMORY_INVALID')
    scope = validate_scope(body['scope']) if 'scope' in body else None
    journal = False
    if boundary.intake_journal is not None:
        try:
            directory = protected_directory(str(boundary.intake_journal.directory))
            journal = (os.access(directory, os.R_OK | os.W_OK | os.X_OK, effective_ids=True)
                       and not os.statvfs(directory).f_flag & os.ST_RDONLY)
        except (OSError, ValueError):
            pass
    selected = None
    if scope is not None:
        try:
            selected = current_profile(boundary, scope, 'main')
        except Exception:
            pass
    try:
        memos = memory_database_ready(boundary, selected[1] if selected else None)
    except Exception:
        memos = False
    owner = None if scope is None else False
    if selected is not None and journal and memos:
        try:
            owner = current_profile(boundary, scope, 'main') == selected
        except Exception:
            pass
    return {'gatewayJournal': journal, 'memos': memos, 'ownerWriteAdmission': owner}


def memory_record(boundary, request):
    """Получить ID единственного полностью сверенного результата."""
    from .memory_gateway import Denied, INTAKE_EVENT_PREFIX, UnconfirmedWrite, physical_cube

    scope, understood, value = validate(request)
    provenance = understood['provenance']
    key = digest([scope['userId'], provenance, understood['resultRef']])
    event = INTAKE_EVENT_PREFIX + key
    understanding_hash = digest(understood)
    cube = 'main'

    with boundary.intake_journal.transaction(key) as path:
        principal, profile = current_profile(boundary, scope, cube)
        physical = physical_cube(profile, cube)
        info = {
            'hermes_event_id': event, 'hermes_kind': 'intake_material',
            'hermes_home_scope': profile['homeScope'], 'hermes_memory_epoch': profile['memoryEpoch'],
            'hermes_author_id': profile['authorId'], 'hermes_owner_id': scope['userId'],
            'hermes_profile_id': scope['profileId'], 'hermes_cube': physical,
            'hermes_memberships': [physical], 'hermes_primary_cube': physical,
            'hermes_intake_generation': scope['generation'], 'hermes_intake_scope': scope,
            'hermes_intake_understanding': {name: understood[name] for name in ('resultRef', 'version', 'source', 'provenance')},
            'hermes_intake_sha256': understanding_hash,
        }
        state = boundary.intake_journal.load(path)
        filters = {'info.hermes_event_id': event, 'info.hermes_owner_id': scope['userId'],
                   'info.hermes_profile_id': scope['profileId']}
        rows = boundary.rows(profile, cube, filters) if state is None else None
        expected = digest(info)
        # Existing intents keep their original read-back contract, including after a lost add response.
        if ((isinstance(state, dict) and state.get('binding') != expected)
                or (state is None and rows and
                    ((rows[0].get('metadata') or {}).get('info') or {}).get('hermes_kind') == 'fact')):
            value = material_text(understood, legacy=True)
            info.update(hermes_kind='fact', hermes_fact_text=value,
                        hermes_fact_sha256=hashlib.sha256(value.encode()).hexdigest(),
                        hermes_intake_understanding=understood)
            expected = digest(info)
        if state is not None and (not isinstance(state, dict) or state.get('binding') != expected):
            raise MemoryInputError('INTAKE_MEMORY_BINDING_CONFLICT')
        if rows is None:
            rows = boundary.rows(profile, cube, filters)
        if not rows and state is None:
            # AIDEV-NOTE: После fsync новый add запрещён до проверки результата того же события.
            role = 'user' if understood['source']['direction'] == 'incoming' else 'assistant'
            body = {'session_id': event, 'messages': [{'role': role, 'content': value}], 'info': info,
                    'writable_cube_ids': [physical], 'user_id': scope['userId'],
                    'chat_history': [], 'async_mode': 'sync', 'mode': 'fast', 'mem_cube_id': physical}
            with boundary.lock:
                if current_profile(boundary, scope, cube) != (principal, profile):
                    raise Denied('INTAKE_MEMORY_SCOPE_DENIED')
                boundary.intake_journal.save(path, {'binding': expected})
                receipt = boundary.client(profile, cube).request('/product/add', body).get('data')
            if (not isinstance(receipt, list) or len(receipt) != 1 or not isinstance(receipt[0], dict)
                    or receipt[0].get('cube_id') != physical or not text(receipt[0].get('memory_id'))):
                raise UnconfirmedWrite
            state = {'binding': expected, 'memoryId': receipt[0]['memory_id']}
            boundary.intake_journal.save(path, state)
            rows = boundary.rows(profile, cube, filters)
        if not rows:
            raise UnconfirmedWrite
        if len(rows) != 1:
            raise MemoryInputError('INTAKE_MEMORY_READBACK_CONFLICT')
        row = rows[0]
        meta = row.get('metadata') or {}
        stored = meta.get('info') or {}
        normalized = re.sub(r'^(?:user|assistant): \[[^\]\n]+\]:[ \t]*', '', row.get('memory', '')).rstrip('\n')
        logical_info = {**info, 'hermes_cube': cube, 'hermes_memberships': [cube], 'hermes_primary_cube': cube}
        ident = row.get('id')
        if (not text(ident) or not re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', ident)
                or row.get('_cube_id') != cube or meta.get('user_id') != scope['userId']
                or meta.get('session_id') != event or normalized != value
                or digest({name: stored.get(name) for name in info}) != digest(logical_info)
                or state is not None and state.get('memoryId', ident) != ident):
            raise MemoryInputError('INTAKE_MEMORY_READBACK_CONFLICT')
        if current_profile(boundary, scope, cube) != (principal, profile):
            raise Denied('INTAKE_MEMORY_SCOPE_DENIED')
        boundary.intake_journal.save(path, {'binding': expected, 'memoryId': ident})
        return {'resultRef': 'memos:' + ident, 'provenance': provenance,
                'understandingRef': understood['resultRef']}
