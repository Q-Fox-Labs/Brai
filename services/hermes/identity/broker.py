# ABOUTME: Связывает системный UID профиля с доверенными портами Brai.
# ABOUTME: Проверяет SO_PEERCRED и не передаёт секреты Auth агентам.
"""Корневой broker: Unix JSON-RPC, фиксированный control и проверенные файлы."""
import argparse
import asyncio
import contextlib
import hashlib
import json
import os
from pathlib import Path
import re
import signal
import pwd
import socket
import sqlite3
import stat
import struct
import sys
import time
import uuid

from . import storage_cleanup
from . import project_file_delivery
from . import project_ports
from . import timeline
from .development import (DevelopmentGrants, bind_request, parse_request, prepared_request, runner_installed,
                          runner_interaction, runner_request)
from .development_decisions import DECISION_METHODS, DevelopmentDecisions, validate_decision_params
from .memory_registry import load_registry
from .storage_project_file import enabled as project_file_read_enabled
from .lifecycle import LIFECYCLE_POLL_SECONDS, LifecycleRunner
from .ipc import AUTHORIZATION_TIMEOUT, safe_failure
try:
    from ..files.identity import OwnerFiles
    from ..files.generated import GeneratedFiles
except ImportError:
    from files.identity import OwnerFiles
    from files.generated import GeneratedFiles

TOOL_POLICY = json.loads((Path(__file__).with_name('tool-policy.json')).read_text())

MAX_FRAME = 2 * 1024 * 1024 + 65536
REQUEST_SLOTS = 32

# AIDEV-NOTE: В журнал попадают только заранее утверждённые категории; текст ошибки может содержать данные.
_INGRESS_DENIAL_CODES = {
    'Another turn active': 'turn_conflict',
    'Turn unavailable': 'turn_unavailable',
    'Owner input changed': 'input_changed',
    'Telegram account binding changed': 'binding_changed',
    'Telegram binding changed': 'binding_changed',
    'Invitation required': 'identity_unavailable',
    'Profile unavailable': 'profile_unavailable',
    'Principal mismatch': 'principal_mismatch',
    'Principal changed': 'principal_changed',
    'Role unavailable': 'role_unavailable',
    'Control rejected request': 'control_rejected',
    'Login delivery state unavailable': 'receipt_store_unavailable',
}
_INGRESS_TRACE_KEY = os.urandom(32)


def ingress_failure_details(method, params, error):
    """Вернуть только безопасную категорию и привязки в пределах жизни broker."""
    if method not in ('ingress.admit', 'ingress.close'):
        return {}
    detail = {}
    if isinstance(error, PermissionError):
        message = error.args[0] if len(error.args) == 1 and isinstance(error.args[0], str) else None
        detail['ingress_reason'] = _INGRESS_DENIAL_CODES.get(message, 'permission_unknown')
    diagnostic = getattr(error, 'diagnostic', None)
    if isinstance(diagnostic, dict):
        filtered = safe_failure(**{key: diagnostic.get(key) for key in ('reason', 'stage')})
        detail['control_reason'] = filtered['reason']
        detail['control_stage'] = filtered['stage']
    subject = params.get('expectedUid') if method == 'ingress.admit' else params.get('uid')
    turn = params.get('turnId')
    for name, value in (('subject_ref', subject), ('turn_ref', turn), ('input_ref', params.get('inputId'))):
        if type(value) is int and 0 < value < 10**20:
            value = str(value)
        if isinstance(value, str) and 0 < len(value) <= 128:
            detail[name] = hashlib.blake2s(value.encode('utf-8', 'surrogatepass'), key=_INGRESS_TRACE_KEY, digest_size=8).hexdigest()
    return detail


def protected_json(path):
    """Прочитать неизменяемую операторскую конфигурацию без symlink."""
    path = Path(path)
    for parent in (path.parent, *path.parent.parents):
        info = parent.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise PermissionError('Unprotected directory')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077 or info.st_size > MAX_FRAME:
            raise PermissionError('Unprotected configuration')
        with os.fdopen(fd, 'r', closefd=False) as stream:
            return json.load(stream)
    finally:
        os.close(fd)


def _secure_login_state_path(path):
    """Создать или проверить root-owned SQLite файл в защищённом каталоге."""
    path = Path(path)
    if not path.is_absolute() or '..' in path.parts:
        raise PermissionError('Invalid login state path')
    for directory in (path.parent, *path.parent.parents):
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise PermissionError('Unprotected login state directory')
    fd = os.open(path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o600):
            raise PermissionError('Unprotected login state')
    finally:
        os.close(fd)
    return str(path)


class LoginDeliveryState:
    """Сохраняет только requestId и исход отправки; код и пользовательский текст не записываются."""

    def __init__(self, path, max_records=1_000_000):
        """Открыть root-only state; memory используется только явно внедрёнными тестами."""
        if type(max_records) is not int or max_records < 1:
            raise ValueError('Invalid login state capacity')
        self.max_records = max_records
        self.db = sqlite3.connect(':memory:' if path == ':memory:' else _secure_login_state_path(path),
                                  isolation_level=None, timeout=3)
        self.db.execute('PRAGMA journal_mode=DELETE')
        self.db.execute('PRAGMA synchronous=FULL')
        self.db.execute("CREATE TABLE IF NOT EXISTS login_receipts (request_id TEXT PRIMARY KEY, outcome TEXT NOT NULL CHECK(outcome IN ('sent','failed','unknown')))")
        self.db.execute('CREATE TABLE IF NOT EXISTS login_delivery_bindings (binding TEXT PRIMARY KEY, request_id TEXT NOT NULL)')

    def lookup(self, request_id):
        """Прочитать прежний исход без повторной отправки, включая после перезапуска."""
        row = self.db.execute('SELECT outcome FROM login_receipts WHERE request_id=?', (request_id,)).fetchone()
        return row[0] if row else None

    def claim(self, request_id, binding=None):
        """Зафиксировать unknown до network write; существующий receipt не захватывается повторно."""
        self.db.execute('BEGIN IMMEDIATE')
        try:
            if binding is not None:
                row = self.db.execute('SELECT request_id FROM login_delivery_bindings WHERE binding=?', (binding,)).fetchone()
                if row is not None and row[0] != request_id:
                    raise PermissionError('Login delivery binding changed')
                self.db.execute('INSERT OR IGNORE INTO login_delivery_bindings VALUES (?,?)', (binding, request_id))
            previous = self.lookup(request_id)
            if previous is not None:
                self.db.execute('COMMIT')
                return False, previous
            count = self.db.execute('SELECT count(*) FROM login_receipts').fetchone()[0]
            if count >= self.max_records:
                raise PermissionError('Login delivery state capacity reached')
            self.db.execute("INSERT INTO login_receipts(request_id,outcome) VALUES (?,'unknown')", (request_id,))
            self.db.execute('COMMIT')
            return True, 'unknown'
        except BaseException:
            if self.db.in_transaction:
                self.db.execute('ROLLBACK')
            raise

    def finish(self, request_id, outcome):
        """Сохранить известный исход после квитанции отдельным FULL synchronous commit."""
        if outcome not in ('sent', 'failed', 'unknown'):
            raise ValueError('Invalid login outcome')
        self.db.execute('BEGIN IMMEDIATE')
        try:
            self.db.execute('UPDATE login_receipts SET outcome=? WHERE request_id=?', (outcome, request_id))
            self.db.execute('COMMIT')
        except BaseException:
            if self.db.in_transaction:
                self.db.execute('ROLLBACK')
            raise

    def close(self):
        """Закрыть SQLite connection при остановке broker."""
        self.db.close()


def login_request_id(uid, profile, chat_id, input_id):
    """Связать receipt с подтверждённым пользователем, профилем и реальным Telegram input."""
    binding = {'uid': uid, 'userId': profile['userId'], 'profileId': profile['profileId'],
               'telegramId': str(profile['telegramId']), 'chatId': str(chat_id), 'inputId': input_id}
    return 'telegram-login:' + hashlib.sha256(json.dumps(binding, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def login_delivery_binding(uid, profile, chat_id, delivery_id):
    """Закрепить квитанцию за допущенным входом без хранения текста или кода."""
    binding = {'uid': uid, 'userId': profile['userId'], 'profileId': profile['profileId'],
               'telegramId': str(profile['telegramId']), 'chatId': str(chat_id), 'deliveryId': delivery_id}
    return hashlib.sha256(json.dumps(binding, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


class ControlPort:
    """Один привилегированный процесс; неизвестные записи автоматически не повторяются."""
    def __init__(self, command, config):
        self.command, self.config = command, config
        self.process = self.reader = None
        self.pending = {}
        self.pending_budgets = {False: 0, True: 0, 'topic': 0}
        self.write_lock = asyncio.Lock()
        self.counter = 0

    async def start(self):
        """Запустить только фиксированный argv из защищённой конфигурации."""
        if not isinstance(self.command, list) or not self.command or not all(isinstance(s, str) and s for s in self.command):
            raise ValueError('Invalid control command')
        self.process = await asyncio.create_subprocess_exec(
            *self.command, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL, limit=MAX_FRAME + 1,
            env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'BRAI_IDENTITY_CONTROL_CONFIG': self.config,
                 'BRAI_IDENTITY_INSTANCE': project_ports.project_execution.INSTANCE})
        self.reader = asyncio.create_task(self.read())

    async def read(self):
        """Доставлять ответы по ID; обрыв завершает все ожидающие вызовы."""
        try:
            while line := await self.process.stdout.readline():
                if len(line) > MAX_FRAME:
                    raise ValueError('Frame too large')
                value = json.loads(line)
                future = self.pending.get(value.get('id'))
                if (future is None and type(value.get('id')) is int and 0 < value['id'] <= self.counter
                        or future is not None and future.cancelled()):
                    continue
                if value.get('jsonrpc') != '2.0' or future is None or future.done():
                    raise ValueError('Invalid control response')
                if 'error' in value:
                    data = value['error'].get('data') if isinstance(value['error'], dict) else None
                    diagnostic = safe_failure(**{k: data.get(k) for k in ('reason', 'stage')}) if isinstance(data, dict) else safe_failure(stage='control')
                    error = (PermissionError('Control rejected request')
                             if diagnostic['reason'] in {'FORBIDDEN', 'OWNER_MISMATCH'}
                             else ConnectionError('Control unavailable'))
                    error.diagnostic = diagnostic
                    future.set_exception(error)
                elif 'result' in value:
                    future.set_result(value['result'])
                else:
                    raise ValueError('Invalid control result')
        finally:
            for future in self.pending.values():
                if not future.done():
                    future.set_exception(ConnectionError('Control unavailable'))

    async def call(self, method, params, timeout=35):
        """Послать один вызов с ограниченным сроком и без повтора."""
        budget = 'topic' if method == 'dialogues.topic-suggestion' else method == 'authorize'
        # AIDEV-NOTE: Ожидающие tools.call требуют обратного Auth; его ёмкость резервируется отдельно.
        if (not self.process or self.process.returncode is not None
                or self.pending_budgets[budget] >= (96 if budget is True else REQUEST_SLOTS)):
            raise ConnectionError('Control unavailable')
        self.pending_budgets[budget] += 1
        self.counter += 1
        request_id = self.counter
        future = asyncio.get_running_loop().create_future()
        self.pending[request_id] = future
        payload = json.dumps({'jsonrpc': '2.0', 'id': request_id, 'method': method, 'params': params}, ensure_ascii=False).encode() + b'\n'
        try:
            async with self.write_lock:
                self.process.stdin.write(payload)
                await self.process.stdin.drain()
            return await asyncio.wait_for(future, timeout)
        finally:
            self.pending.pop(request_id, None)
            self.pending_budgets[budget] -= 1

    async def close(self):
        """Завершить дочерний процесс вместе с broker."""
        if self.process and self.process.returncode is None:
            self.process.terminate()
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(self.process.wait(), 10)
            if self.process.returncode is None:
                self.process.kill()
                await self.process.wait()
        if self.reader:
            self.reader.cancel()
            await asyncio.gather(self.reader, return_exceptions=True)


class Broker:
    """Применить права ядра и актуальную идентичность до любого владельческого порта."""
    def __init__(self, config, control):
        self.project_wake = asyncio.Event() if project_ports.project_execution.installed_instance(config) else None
        self.config, self.control = config, control
        self.turns, self.locks = {}, {}
        self.summary_lock = asyncio.Lock()
        self.link_offers = {}
        self.unlink_offers = {}
        self.storage_offers = {}
        self.storage_locks = {}
        self.login_locks, self.login_state = {}, None
        self.files = OwnerFiles(config, control, protected_json)
        self.generated = GeneratedFiles(self.files,self.authorize)
        self._dev_gateway = None
        self.development_grants = None
        self._development_decisions = None

    def grants(self):
        if self.development_grants is None:
            path = _secure_login_state_path('/var/lib/brai-dev-creator-grants/requests.sqlite3')
            self.development_grants = DevelopmentGrants(path)
        return self.development_grants

    def development_ready(self):
        return self.config.get('registryPath') == '/etc/brai-dev/identity/registry.json' and runner_installed()

    def development_decisions(self):
        if self._development_decisions is None:
            async def resolve(telegram_id, *, require_generation):
                return await self.resolve(telegram_id, require_generation=require_generation)

            async def runner(request, authorize, *, operation, payload):
                return await runner_interaction(request, authorize, operation=operation, payload=payload)

            self._development_decisions = DevelopmentDecisions(self.grants().db, resolve, runner)
        return self._development_decisions

    def dev_gateway(self):
        """Load only the Root-owned fixed DEV dispatcher; caller never supplies paths."""
        if self.config.get('registryPath') != '/etc/brai-dev/identity/registry.json':
            raise PermissionError('DEV release unavailable')
        if self._dev_gateway is None:
            import importlib.util
            path = Path('/usr/local/libexec/brai-dev-release/dev_gateway.py')
            for parent in (path.parent, *path.parents):
                info = parent.lstat()
                if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                    raise PermissionError('DEV dispatcher unavailable')
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o022:
                raise PermissionError('DEV dispatcher unavailable')
            spec = importlib.util.spec_from_file_location('_brai_fixed_dev_gateway', path)
            module = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(module)
            if Path(module.__file__).resolve() != path:
                raise PermissionError('DEV dispatcher changed')
            self._dev_gateway = module.load()
        return self._dev_gateway

    def delivery_state(self):
        """Открыть постоянные квитанции из защищённой операторской конфигурации."""
        if self.login_state is None:
            path = self.config.get('loginDeliveryStatePath')
            if not isinstance(path, str) or not Path(path).is_absolute():
                raise PermissionError('Login delivery state unavailable')
            self.login_state = LoginDeliveryState(path, self.config.get('maxLoginReceipts', 1_000_000))
        return self.login_state

    def profiles(self):
        """Повторно прочитать защищённый реестр после каждого обновления."""
        return load_registry(self.config['registryPath'])

    async def authorize(self, uid, *, timeout=AUTHORIZATION_TIMEOUT, require_generation=False):
        """Сверить профиль с текущим состоянием Auth."""
        profile = self.profiles().get(uid)
        if not profile or profile['status'] != 'active':
            raise PermissionError('Profile unavailable')
        principal = await self.control.call('authorize', {'uid': uid}, timeout=timeout)
        if (principal.get('userId') != profile['userId'] or
                principal.get('profileId') != profile['profileId']):
            raise PermissionError('Principal mismatch')
        if principal.get('role') not in TOOL_POLICY['roles']:
            raise PermissionError('Role unavailable')
        generation = principal.get('generation', 0)
        if require_generation and (type(principal.get('generation')) is not int or generation < 0):
            raise PermissionError('Creator generation unavailable')
        if 'appliedGeneration' in principal:
            applied = principal['appliedGeneration']
            if (type(applied) is not int or type(generation) is not int or not 0 <= applied <= generation
                    or type(profile.get('generation')) is not int or profile['generation'] != applied
                    or profile.get('role') != principal['role']):
                raise PermissionError('Installed profile changed')
            profile = {**profile, 'appliedGeneration': applied}
        return {**profile, 'role': principal['role'], 'generation': generation}

    async def resolve(self, telegram_id, *, require_generation=False):
        """Найти только действующую связь Telegram → системный профиль."""
        resolved = (await self.resolve_known(telegram_id, require_generation=True) if require_generation
                    else await self.resolve_known(telegram_id))
        if resolved.get('state') != 'known':
            raise PermissionError('Invitation required')
        return resolved['profile']

    async def resolve_known(self, telegram_id, *, require_generation=False):
        """Различить достоверное отсутствие Auth от отказа или сбоя до Telegram ack."""
        if not isinstance(telegram_id, str) or not telegram_id.isascii() or not telegram_id.isdecimal():
            raise ValueError('Invalid Telegram identity')
        async def resolved():
            answer = await self.control.call('identity.resolve', {'telegramId': telegram_id}, timeout=None)
            if not isinstance(answer, dict) or 'user' not in answer:
                raise ValueError('Auth identity response unavailable')
            user = answer['user']
            if user is None:
                return None
            if (not isinstance(user, dict) or any(not isinstance(user.get(key), str) or not user[key]
                    for key in ('id', 'profileId', 'telegramId', 'status'))):
                raise ValueError('Auth identity response unavailable')
            return user
        user = await resolved()
        if user is None:
            return {'state': 'unregistered'}
        if user['status'] != 'active':
            if user.get('role') == 'welcome' and user.get('status') == 'provisioning':
                return {'state': 'unregistered'}
            if user.get('role') in ('guest', 'user') and user['status'] == 'provisioning':
                return {'state': 'unregistered', 'welcomePending': True}
            return {'state': 'forbidden'}
        matches = [(uid, profile) for uid, profile in self.profiles().items()
                   if profile['userId'] == user['id'] and profile['profileId'] == user['profileId']
                   and str(profile['telegramId']) == user['telegramId'] and profile['status'] == 'active']
        if len(matches) != 1:
            raise PermissionError('Profile unavailable')
        uid, profile = matches[0]
        checked = (await self.authorize(uid, timeout=None, require_generation=True) if require_generation
                   else await self.authorize(uid, timeout=None))
        if checked['userId'] != user['id'] or checked['profileId'] != user['profileId']:
            raise PermissionError('Principal changed')
        current = await resolved()
        if current is None or any(current[key] != user[key] for key in ('id', 'profileId', 'telegramId', 'status')):
            raise PermissionError('Telegram binding changed')
        if require_generation and (current.get('role') != checked['role']
                or type(current.get('generation')) is not int or current['generation'] != checked['generation']):
            raise PermissionError('Development authority changed')
        development = checked['role'] == 'creator' and self.development_ready()
        development_flags = {'developmentStart': True, 'developmentDecisions': True} if development else {}
        return {'state': 'known', 'profile': {'uid': uid, **checked, **development_flags,
                'authorTelegramId': str(profile['telegramId']), 'telegramId': telegram_id}}

    async def publish(self, uid, profile, params):
        """Сохранить внутренний порт публикации через owner-bound snapshot."""
        return await self.files.publish(uid, profile, params)

    async def authorize_dialogues(self, peer_uid):
        """Проверить UID обработчика и его неизменную связь с актуальным Auth."""
        if peer_uid in (0, self.config['ingressUid']) or peer_uid in self.profiles():
            raise PermissionError('Separate service UID required')
        path = self.config.get('dialoguesServicesPath')
        if not isinstance(path, str):
            raise PermissionError('Dialogues unavailable')
        data = protected_json(path)
        services = data.get('services') if isinstance(data, dict) and data.get('version') == 1 else None
        binding = services.get(str(peer_uid)) if isinstance(services, dict) else None
        if not isinstance(binding, dict) or set(binding) != {'workerUid', 'userId', 'profileId'}:
            raise PermissionError('Unknown personal service')
        uid = binding['workerUid']
        if type(uid) is not int or uid <= 0 or uid == peer_uid:
            raise PermissionError('Invalid personal service')
        profile = await self.authorize(uid)
        if any(profile.get(key) != binding[key] for key in ('userId', 'profileId')):
            raise PermissionError('Service profile changed')
        return {'userId': profile['userId'], 'profileId': profile['profileId']}

    async def stream_dialogues_summary(self, peer_uid, request, reader, writer):
        """Передать свёртку через ограниченные буферы; всё вычисление живёт в контейнере."""
        identifier = request.get('id')
        if (set(request) != {'jsonrpc', 'id', 'method', 'params'} or request['jsonrpc'] != '2.0'
                or request['params'] != {} or not isinstance(identifier, str) or not 0 < len(identifier) <= 256):
            raise ValueError('Invalid stream header')
        async def reply(value):
            encoded = json.dumps({'jsonrpc': '2.0', 'id': identifier, 'result': value}, ensure_ascii=False).encode() + b'\n'
            if len(encoded) > 65536:
                raise ValueError('Summary frame too large')
            writer.write(encoded)
            await asyncio.wait_for(writer.drain(), 5)
        principal = await self.authorize_dialogues(peer_uid)
        if self.summary_lock.locked():
            await reply({'status': 'busy'})
            return
        async with self.summary_lock:
            command = self.config.get('dialoguesSummaryCommand')
            config_path = self.config.get('dialoguesSummaryConfigPath')
            if (not isinstance(command, list) or not command or not all(isinstance(x, str) and x for x in command)
                    or not Path(command[0]).is_absolute() or not isinstance(config_path, str)):
                raise PermissionError('Summary executor unavailable')
            protected_json(config_path)
            child = await asyncio.create_subprocess_exec(*command, stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
                start_new_session=True, limit=65537,
                env={'PATH': '/usr/local/bin:/usr/bin:/bin', 'DIALOGUES_SUMMARY_CONFIG': config_path})
            tasks = []
            try:
                await reply({'status': 'ready'})
                async def input_frames():
                    while True:
                        raw = await asyncio.wait_for(reader.readline(), 5)
                        if len(raw) > 65536 or not raw.endswith(b'\n'):
                            raise ValueError('Invalid input frame')
                        part = json.loads(raw)
                        if not isinstance(part, dict) or part.get('id') != identifier:
                            raise ValueError('Invalid input identity')
                        terminal = set(part) == {'id', 'end'} and part['end'] is True
                        if not terminal and (set(part) != {'id', 'text'} or not isinstance(part['text'], str)):
                            raise ValueError('Invalid input chunk')
                        if await self.authorize_dialogues(peer_uid) != principal:
                            raise PermissionError('Summary principal changed')
                        child.stdin.write(raw)
                        await asyncio.wait_for(child.stdin.drain(), 5)
                        if terminal:
                            child.stdin.close()
                            return
                async def output_frames():
                    offset, digest = 0, hashlib.sha256()
                    while True:
                        raw = await child.stdout.readline()
                        if len(raw) > 65536 or not raw.endswith(b'\n'):
                            raise ValueError('Invalid output frame')
                        part = json.loads(raw)
                        if await self.authorize_dialogues(peer_uid) != principal:
                            raise PermissionError('Summary principal changed')
                        if part.get('status') == 'chunk':
                            if set(part) != {'status', 'offset', 'text'} or part['offset'] != offset or not isinstance(part['text'], str):
                                raise ValueError('Invalid output chunk')
                            encoded = part['text'].encode()
                            offset += len(encoded)
                            digest.update(encoded)
                            await reply(part)
                        elif part.get('status') == 'completed':
                            if set(part) != {'status', 'totalBytes', 'sha256'} or part['totalBytes'] != offset or part['sha256'] != digest.hexdigest():
                                raise ValueError('Invalid output checksum')
                            if await child.wait() != 0:
                                raise PermissionError('Summary execution failed')
                            await reply(part)
                            return
                        else:
                            raise ValueError('Invalid output status')
                tasks = [asyncio.create_task(input_frames()), asyncio.create_task(output_frames())]
                deadline = asyncio.get_running_loop().time() + 170
                while not all(task.done() for task in tasks):
                    await asyncio.wait(tasks, timeout=1, return_when=asyncio.FIRST_EXCEPTION)
                    for task in tasks:
                        if task.done():
                            task.result()
                    if await self.authorize_dialogues(peer_uid) != principal:
                        raise PermissionError('Summary principal changed')
                    if asyncio.get_running_loop().time() >= deadline:
                        raise TimeoutError('Summary deadline exceeded')
                for task in tasks:
                    task.result()
            finally:
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                if child.returncode is None:
                    with contextlib.suppress(ProcessLookupError):
                        os.killpg(child.pid, signal.SIGTERM)
                    try:
                        await asyncio.wait_for(child.wait(), 20)
                    except asyncio.TimeoutError:
                        with contextlib.suppress(ProcessLookupError):
                            os.killpg(child.pid, signal.SIGKILL)
                        await child.wait()

    async def open_artifact(self, peer_uid, params):
        """Выдать FD только ingress после Auth и повторной проверки текущего хода."""
        if peer_uid != self.config['ingressUid']:
            raise PermissionError('Ingress required')
        validate_params('ingress.open-artifact', params)
        uid = params['uid']
        turn = self.turns.get(uid) if 'turnId' in params else None
        def current():
            if 'turnId' in params and (turn is None or self.turns.get(uid) is not turn
                    or turn['turnId'] != params['turnId']
                    or 'inputId' in params and turn['inputId'] != params['inputId']):
                raise PermissionError('Owner turn changed')
        current()
        profile = await self.authorize(uid)
        if turn is not None:
            origin = await self.resolve(str(turn['telegramId']))
            if origin['uid'] != uid or origin['profileId'] != profile['profileId']:
                raise PermissionError('Telegram account binding changed')
        current()
        metadata, fd = await self.files.open_ingress(uid, profile, params['artifactId'])
        try:
            checked = await self.authorize(uid)
            if checked['userId'] != profile['userId'] or checked['profileId'] != profile['profileId']:
                raise PermissionError('Profile changed')
            if turn is not None:
                origin = await self.resolve(str(turn['telegramId']))
                if origin['uid'] != uid or origin['profileId'] != profile['profileId']:
                    raise PermissionError('Telegram account binding changed')
            current()
            return metadata, fd
        except BaseException:
            os.close(fd)
            raise

    async def browser_lifecycle(self, uid, pid, action):
        """Вывести оба имени служб из доверенного пути и личного профиля."""
        instance = {'/etc/brai-dev/identity/registry.json': 'dev',
                    '/etc/brai-release/identity/registry.json': 'release'}.get(self.config.get('registryPath'))
        if (not instance
                or uid in (0, self.config['ingressUid']) or not pid or action not in ('start', 'stop')):
            raise PermissionError('Browser lifecycle is unavailable')
        profile = self.profiles().get(uid)
        if profile is None:
            raise PermissionError('Browser owner is unavailable')
        profile_id = str(uuid.UUID(profile['profileId']))
        worker = f'brai-hermes-{instance}-user-' + profile_id + '.service'
        browser = f'brai-hermes-{instance}-browser-' + profile_id + '.service'
        if action == 'start':
            authorized = await self.authorize(uid)
            if authorized['profileId'] != profile_id:
                raise PermissionError('Browser owner changed')
        process = await asyncio.create_subprocess_exec(
            '/usr/bin/systemctl', 'show', '--property=MainPID', '--value', worker,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        output, _ = await process.communicate()
        if process.returncode or output.strip() != str(pid).encode():
            raise PermissionError('Browser requester is not the worker service')
        process = await asyncio.create_subprocess_exec(
            '/usr/bin/systemctl', action, '--job-mode=fail', browser,
            stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL)
        if await process.wait():
            raise RuntimeError('Browser service transition failed')
        return {}

    async def call(self, peer_uid, method, params, *, peer_pid=None):
        """Принять один запрос; worker никогда не выбирает собственный UID или owner."""
        if not isinstance(params, dict):
            raise ValueError('Invalid params')
        if method == 'browser.lifecycle':
            return await self.browser_lifecycle(peer_uid, peer_pid, params['action'])
        # Вызов закрепляется до первой авторизации/ожидания, не по более позднему turn.
        request_turn = self.turns.get(peer_uid)
        ingress = peer_uid == self.config['ingressUid']
        trusted = peer_uid == 0
        if method == 'ingress.updates':
            if not ingress or os.environ.get('BRAI_UPDATES_ENABLED') != '1':
                raise PermissionError('Updates unavailable')
            validate_params(method, params)
            profile = await self.authorize(params['uid'], require_generation=True)
            if any(params[key] != profile[key] for key in ('userId', 'profileId', 'generation')):
                raise PermissionError('Update profile changed')
            return await self.control.call('updates.profile', params)
        if method in DECISION_METHODS:
            if not ingress or not self.development_ready():
                raise PermissionError('Development decisions unavailable')
            validate_params(method, params)
            decisions = self.development_decisions()
            if method == 'ingress.development-notices':
                return await decisions.notices()
            if method == 'ingress.development-notice-check':
                return await decisions.notice_check(**params)
            if method == 'ingress.development-notified':
                return decisions.notified(**params)
            return await decisions.answer(**params)
        if method in ('dev.development-claim', 'dev.development-delivered'):
            if (self.config.get('registryPath') != '/etc/brai-dev/identity/registry.json'
                    or peer_uid != pwd.getpwnam('agent').pw_uid or peer_uid == 0
                    or ingress or peer_uid in self.profiles()):
                raise PermissionError('Development executor unavailable')
            token, thread = params['claimToken'], params['threadId']
            grants = self.grants()
            if method == 'dev.development-delivered':
                return grants.delivered(token, thread)
            row = grants.lookup(token)
            async def recheck_claim():
                current = await self.resolve(row['telegram'], require_generation=True)
                if (current['role'] != 'creator' or current['uid'] != row['uid'] or current['userId'] != row['owner']
                        or current['profileId'] != row['profile'] or current['generation'] != row['generation']):
                    raise PermissionError('Development authority changed')
            await recheck_claim()
            grant = {'project':row['project'], 'requestId':row['request_id'], 'claimToken':token}
            receipt = await runner_request(grant, recheck_claim, operation='development.status')
            if receipt.get('state') == 'outcome_unknown':
                return {'state':'outcome_unknown'}
            if receipt.get('state') != 'started' or receipt.get('threadId') != thread:
                raise PermissionError('Development thread mismatch')
            self.development_decisions().confirm(row['request_id'], thread)
            return grants.claim(token, thread)
        if method == 'ingress.development-bind' and ingress:
            uid = params['uid']
            turn = self.turns.get(uid)
            if (self.config.get('registryPath') != '/etc/brai-dev/identity/registry.json'
                    or not turn or not turn.get('developmentOwner') or not turn['privateChat']
                    or turn['turnId'] != params['turnId'] or turn['inputId'] != params['inputId']):
                raise PermissionError('Development input unavailable')
            current = await self.resolve(turn['telegramId'], require_generation=True)
            bound = bind_request(params['text'], current, turn['messageId'], turn['chatId'])
            if (self.turns.get(uid) is not turn or current['uid'] != uid or not bound
                    or turn['developmentOwner'] != bound[0] or turn.get('development', bound) != bound):
                raise PermissionError('Development input changed')
            turn['development'] = bound
            return {'bound': True}
        if method == 'ingress.delivery-artifact' and ingress:
            if set(params) != {'uid', 'artifactId'}:
                raise ValueError('Invalid delivery artifact')
            uid = params['uid']
            profile = await self.authorize(uid)
            return await self.files.fetch(uid, profile, {'artifactId': params['artifactId']}, ingress=True)
        if method == 'ingress.input-ready' and ingress and not params:
            gateway = self.dev_gateway()
            return {'ready': await asyncio.to_thread(gateway.input_ready)}
        if method == 'ingress.profiles-strict' and ingress and not params:
            profiles = []
            registry = self.profiles()
            for uid, candidate in registry.items():
                if candidate['status'] == 'active':
                    profiles.append({'uid': uid, **(await self.authorize(uid, timeout=None))})
            return {'profiles': profiles, 'allProfileIds': [candidate['profileId'] for candidate in registry.values()]}
        if method == 'ingress.profiles' and ingress and not params:
            profiles = []
            development_ready = self.development_ready()
            for uid, candidate in self.profiles().items():
                if candidate['status'] != 'active':
                    continue
                try:
                    profile = await self.authorize(uid)
                except PermissionError:
                    continue
                flags = {'developmentDecisions': True} if development_ready and profile['role'] == 'creator' else {}
                profiles.append({'uid': uid, **profile, **flags})
            return {'profiles': profiles}
        if method == 'dialogues.authorize':
            if params:
                raise ValueError('Service authorization has no arguments')
            return await self.authorize_dialogues(peer_uid)
        if method == 'authorize' and trusted:
            try:
                await self.authorize(params.get('uid'))
                return {'allowed': True}
            except PermissionError:
                return {'allowed': False}
        if method == 'ingress.resolve-known' and ingress:
            if set(params) != {'telegramId'}:
                raise ValueError('Invalid identity request')
            return await self.resolve_known(params['telegramId'])
        if method == 'ingress.watcher-addresses' and ingress:
            uid = params['uid']
            if type(uid) is not int or uid <= 0:
                raise ValueError('Invalid worker uid')
            profile = await self.authorize(uid, require_generation=True)
            current = await self.control.call('identity.get', {'userId': profile['userId']})
            user = current.get('user') or {}
            addresses = current.get('telegramIds')
            if (user.get('status') != 'active' or user.get('id') != profile['userId']
                    or user.get('profileId') != profile['profileId']
                    or user.get('generation') != profile['generation']
                    or user.get('role') != profile['role'] or profile['role'] not in ('creator','admin','user')
                    or not isinstance(addresses, list) or len(addresses) > 2
                    or not all(isinstance(a, str) and re.fullmatch('[1-9][0-9]{0,19}', a) for a in addresses)
                    or len(set(addresses)) != len(addresses)):
                raise PermissionError('Watcher binding changed')
            return {'addresses': addresses}
        if method == 'identity.resolve' and ingress:
            return await self.resolve(params.get('telegramId'))
        if method == 'ingress.login-receipt' and ingress:
            profile = await self.resolve(params['telegramId'])
            if profile['uid'] != params['uid'] or str(params['chatId']) != str(params['telegramId']):
                raise PermissionError('Login receipt binding changed')
            async with self.login_locks.setdefault(params['uid'], asyncio.Lock()):
                state = self.delivery_state()
                binding = login_delivery_binding(params['uid'], profile, params['chatId'], params['deliveryId'])
                link_binding = 'telegram-link-command:' + binding
                requests = dict(state.db.execute('SELECT binding,request_id FROM login_delivery_bindings WHERE binding IN (?,?)',
                                                 (binding, link_binding)))
                if 'inputId' in params:
                    previous = login_request_id(params['uid'], profile, params['chatId'], params['inputId'])
                    requests.setdefault(binding, previous)
                    requests.setdefault(link_binding, 'telegram-link-command:' + previous)
                login_outcome = state.lookup(requests.get(binding))
                link_outcome = state.lookup(requests.get(link_binding))
            return {'sent': 'sent' in (login_outcome, link_outcome), 'unknown': login_outcome == 'unknown'}
        if method == 'ingress.bind-delivery' and ingress:
            turn = self.turns.get(params['uid'])
            if not turn or turn['turnId'] != params['turnId'] or turn['inputId'] != params['inputId']:
                raise PermissionError('Delivery input changed')
            if turn.get('deliveryId') not in (None, params['deliveryId']):
                raise PermissionError('Delivery binding changed')
            turn['deliveryId'] = params['deliveryId']
            return {'bound': True}
        if method == 'ingress.topic-suggestion' and ingress:
            profile = await self.resolve(params['telegramId'])
            if profile['profileId'] != params['profileId']:
                raise PermissionError('Topic profile changed')
            return await self.control.call('dialogues.topic-suggestion',
                {'uid': profile['uid'], 'profileId': profile['profileId'], 'input': params['input']}, timeout=1800)
        if method == 'identity.link-redeem' and ingress:
            allowed = {'telegramId', 'code'}
            if set(params) != allowed:
                raise ValueError('Invalid Telegram account request')
            return await self.control.call(method, params)
        if method == 'identity.invite-redeem' and ingress:
            if set(params) - {'telegramId', 'code', 'name'}:
                raise ValueError('Invalid invitation')
            if not self.config.get('accessCommand'):
                raise PermissionError('Provisioning unavailable')
            lock = self.locks.setdefault(str(params.get('telegramId')), asyncio.Lock())
            async with lock:
                result = await self.control.call(method, params)
                user = result.get('user')
                if not isinstance(user, dict) or user.get('status') not in ('provisioning', 'active'):
                    raise PermissionError('Invitation unavailable')
                # AIDEV-NOTE: Приглашение использует ту же постоянную очередь Auth.
                # Прямой subprocess после ожидания lock мог запускать уже отозванный профиль.
                for _ in range(330):
                    current = (await self.control.call('identity.resolve', {
                        'telegramId': str(params['telegramId'])})).get('user')
                    if (not isinstance(current, dict) or current.get('id') != user['id']
                            or current.get('status') == 'blocked'):
                        raise PermissionError('Invitation unavailable')
                    if current.get('status') == 'active':
                        return await self.resolve(str(params['telegramId']))
                    await asyncio.sleep(2)
                raise TimeoutError('Invitation provisioning pending')
        if method in ('ingress.admit', 'ingress.status', 'ingress.close',
                      'ingress.prepare', 'ingress.prepare-named', 'ingress.artifact') and ingress:
            if method == 'ingress.admit':
                profile = await self.resolve(params.get('telegramId'))
                if params.get('expectedUid', profile['uid']) != profile['uid']:
                    raise PermissionError('Telegram account binding changed')
                turn_id = params.get('turnId')
                if not isinstance(turn_id, str) or len(turn_id) > 128 or not turn_id:
                    raise ValueError('Invalid turn')
                input_id = params.get('inputId', 'legacy:' + turn_id)
                if 'inputId' in params and (not isinstance(input_id, str) or len(input_id) != 64
                        or any(character not in '0123456789abcdef' for character in input_id)):
                    raise ValueError('Invalid input identity')
                private = params.get('privateChat') is True and str(params.get('chatId')) == str(profile['telegramId'])
                thread_id = params.get('threadId')
                old = self.turns.get(profile['uid'])
                request_id = login_request_id(profile['uid'], profile, params.get('chatId'), input_id)
                outcome = self.delivery_state().lookup(request_id)
                if old is not None:
                    if (old['turnId'] != turn_id or old['telegramId'] != profile['telegramId']
                            or old['chatId'] != str(params.get('chatId')) or old['privateChat'] != private
                            or old.get('threadId') != thread_id):
                        raise PermissionError('Another turn active')
                    if old['inputId'] == input_id or outcome is not None:
                        # Повтор старого input не отменяет более новое живое уточнение.
                        return profile
                receipt = {'requestId': request_id, 'outcome': outcome}
                # AIDEV-NOTE: Здесь проверяется происхождение ответа, а не словарь согласий.
                # Смысл определяет агент; исполнение дополнительно требует точной копии этого ответа.
                answer = params.get('accountAnswer', '')
                refused = params.get('accountRefused') is True
                def eligible(offer):
                    return bool(private and isinstance(answer, str) and 0 < len(answer) <= 8192 and answer.strip() and not refused
                        and offer and offer.get('delivered') and offer['expires'] > time.monotonic()
                        and offer['telegramId'] == profile['telegramId']
                        and offer['chatId'] == str(params.get('chatId')) and offer.get('threadId') == thread_id
                        and offer['inputId'] != input_id and params.get('messageId') and offer.get('messageId')
                        and int(params['messageId']) > int(offer['messageId']))
                storage_offer = self.storage_offers.get(profile['uid'])
                if private and storage_offer and input_id != storage_offer['inputId'] and (
                        params.get('storageReply') != storage_offer['messageId'] or
                        not storage_cleanup.approval(params.get('storageText',''))):
                    self.storage_offers.pop(profile['uid'],None)
                link_offer = self.link_offers.pop(profile['uid'], None)
                unlink_offer = self.unlink_offers.pop(profile['uid'], None)
                link_answer, unlink_answer = eligible(link_offer), eligible(unlink_offer)
                candidate = link_offer if link_answer and not unlink_answer else unlink_offer if unlink_answer and not link_answer else None
                self.turns[profile['uid']] = {'turnId': turn_id, 'privateChat': private, 'chatId': str(params.get('chatId')),
                    'telegramId': profile['telegramId'], 'inputId': input_id, 'messageId': params.get('messageId'), 'threadId': thread_id,
                    'requestId': receipt['requestId'], 'loginRecord': receipt,
                    'suppressFinal': receipt['outcome'] == 'sent', 'accountRefused': refused,
                    'accountAction': ('link' if link_answer else 'unlink') if candidate else None,
                    'storageText': params.get('storageText') if private else None,
                    'storageReply': params.get('storageReply') if private else None,
                    'storageBinding': storage_cleanup.access_binding(profile),
                    'accountAnswer': answer if candidate else None,
                    'accountExpires': candidate['expires'] if candidate else 0,
                    'unlinkTarget': candidate['targetTelegramId'] if candidate and unlink_answer else None,
                    'unlinkMode': candidate['target'] if candidate and unlink_answer else None}
                if private and 'inputId' in params and profile.get('developmentStart'):
                    self.turns[profile['uid']]['developmentOwner'] = (profile['userId'], profile['profileId'], profile['generation'])
                return profile
            uid = params.get('uid')
            turn = self.turns.get(uid)
            # AIDEV-NOTE: Потерянный ответ на уже выполненный close допускает безопасный повтор.
            if not turn and method == 'ingress.close':
                return {'closed': True}
            if not turn or turn['turnId'] != params.get('turnId'):
                raise PermissionError('Turn unavailable')
            if 'inputId' in params and params['inputId'] != turn['inputId']:
                raise PermissionError('Owner input changed')
            if method == 'ingress.close':
                question_id = params.get('questionMessageId')
                if question_id is not None and (not isinstance(question_id, str) or
                        not re.fullmatch(r'[1-9][0-9]{0,19}', question_id)):
                    raise ValueError('Invalid question delivery')
                for offers in (self.link_offers, self.unlink_offers):
                    offer = offers.get(uid)
                    if (offer and offer['inputId'] == turn['inputId'] and question_id
                            and params.get('inputId') == turn['inputId']
                            and params.get('accountOfferId') == offer['id']):
                        offer.update(delivered=True, messageId=str(max(int(question_id), int(offer.get('messageId') or 0))),
                                     expires=time.monotonic() + 300)
                self.turns.pop(uid, None)
                return {'closed': True}
            profile = await self.authorize(uid)
            origin = await self.resolve(str(turn['telegramId']))
            if origin['uid'] != uid or origin['profileId'] != profile['profileId']:
                raise PermissionError('Telegram account binding changed')
            if method == 'ingress.prepare-named':
                return await self.files.prepare_ingress(uid, profile, params['paths'], params['filenames'])
            if method == 'ingress.prepare':
                if set(params) != {'uid', 'turnId', 'paths'}:
                    raise ValueError('Invalid ingress preparation')
                return await self.files.prepare_ingress(uid, profile, params['paths'])
            if method == 'ingress.artifact':
                if set(params) != {'uid', 'turnId', 'artifactId'}:
                    raise ValueError('Invalid ingress artifact')
                return await self.files.fetch(uid, profile, {'artifactId': params['artifactId']}, ingress=True)
            offers = [items[uid] for items in (self.link_offers, self.unlink_offers)
                      if uid in items and items[uid]['inputId'] == turn['inputId']]
            return {'suppressFinal': turn['suppressFinal'], 'needsAccountConsent': len(offers) == 1,
                    **({'accountOfferId': offers[0]['id']} if len(offers) == 1 else {})}
        if trusted or ingress:
            raise PermissionError('Method unavailable')
        if method == 'files.configuration' and not params:
            bootstrap = self.profiles().get(peer_uid)
            if bootstrap and bootstrap['status'] == 'provisioning':
                # AIDEV-NOTE: Startup проверяется до активации. Здесь доступна лишь несекретная
                # конфигурация своего профиля; данные и инструменты требуют active Auth.
                return await self.files.configuration(peer_uid, bootstrap)
        if method == 'permissions.bootstrap':
            if params and (set(params) != {'capabilities'} or params['capabilities'] is not True):
                raise ValueError('Invalid params')
            state = await self.control.call(method, {'uid': peer_uid})
            if params and project_ports.project_execution.installed_instance(self.config):
                return {**state, 'isolatedProjectExecution': True}
            return state
        if method == 'tools.list' and not params:
            result = await self.control.call(method, {'uid': peer_uid})
            if not isinstance(result, dict):
                raise ValueError('Tool catalog unavailable')
            if self.config.get('timelineConfigPath') and (not request_turn or request_turn.get('privateChat')) and result.get('role') in ('user','admin','creator') and (self.profiles().get(peer_uid) or {}).get('status')=='active':
                profile = await self.authorize(peer_uid)
                b = timeline.binding(self.config, protected_json, profile)
                if b:
                    extras = [t for t in b['tools'] if t['name'] in timeline.PERSONAL]
                    result = {**result, 'tools': [t for t in result['tools'] if t['name'] not in timeline.PERSONAL] + extras}
            if project_ports.project_execution.installed_instance(self.config):
                result = {**result, 'storageUsage': True,'storageManaged':True}
                if result.get('role') in project_file_delivery.ALLOWED_ROLES and project_file_read_enabled(self.config):
                    result['storageProjectFile'] = True
                projects = [tool for tool in project_ports.PORTS if project_ports.allowed(self.config, result.get('role'), tool)]
                if projects:
                    result['personalProjectTools'] = projects
            if self.config.get('registryPath') == '/etc/brai-dev/identity/registry.json' and result.get('role') in ('creator', 'admin'):
                return {**result, 'devRelease': True, 'developmentStart': result['role'] == 'creator' and runner_installed()}
            return result
        if method == 'native.catalog' and isinstance(params.get('name'), str):
            if 'productSkillOnly' in params and (params['name'] not in ('terminal', 'process_manage') or params['productSkillOnly'] is not True):
                raise ValueError('Invalid params')
            state = await self.control.call('permissions.bootstrap', {'uid': peer_uid})
            name = params['name']
            allowed = state['role'] != 'guest' or name in TOOL_POLICY['guestNative']
            if (project_ports.project_execution.installed_instance(self.config)
                    and (name in TOOL_POLICY['projectWorkerDenied'] or name in ('terminal', 'process_manage') and not params.get('productSkillOnly'))):
                allowed = False
            if name.startswith('mcp__brai__'):
                short = name.removeprefix('mcp__brai__')
                catalog = await self.control.call('tools.list', {'uid': peer_uid})
                allowed = any(tool.get('name') == short for tool in catalog['tools']) or (
                    short in TOOL_POLICY['guestClient'] if state['role'] == 'guest' else short in (
                    'create_text_file','create_document_file','create_spreadsheet_file','read_text_file','fetch_file','publish_file','brai_login','brai_telegram_accounts','brai_telegram_link_account','brai_telegram_unlink_account','telegram_rename_current_topic'))
            if name.startswith('mcp__brai__') and name.removeprefix('mcp__brai__') in project_ports.PORTS:
                allowed = project_ports.allowed(self.config, state['role'], name.removeprefix('mcp__brai__'))
            if name.removeprefix('mcp__brai__') in timeline.PERSONAL and self.config.get('timelineConfigPath'):
                allowed = (not request_turn or request_turn.get('privateChat') is True) and (self.profiles().get(peer_uid) or {}).get('status')=='active' and bool(timeline.binding(self.config, protected_json, await self.authorize(peer_uid)))
            if name == 'mcp__brai__notification_preferences':
                allowed = state['role'] in ('creator','admin','user')
            if name == 'mcp__brai__brai_telegram_access':
                allowed = state['role'] in ('creator', 'admin')
            if name in ('mcp__brai__storage_usage','mcp__brai__storage_files','mcp__brai__storage_delete'):
                allowed = project_ports.project_execution.installed_instance(self.config)
            if name == 'mcp__brai__storage_send_project_file':
                allowed = state['role'] in project_file_delivery.ALLOWED_ROLES and project_file_read_enabled(self.config)
            if name == 'mcp__brai__brai_development_start':
                allowed = self.config.get('registryPath') == '/etc/brai-dev/identity/registry.json' and state['role'] == 'creator' and runner_installed()
            if name == 'mcp__brai__brai_dev_release':
                allowed = state['role'] in ('creator', 'admin') and self.config.get('registryPath') == '/etc/brai-dev/identity/registry.json'
            current = await self.control.call('permissions.bootstrap', {'uid': peer_uid})
            return {'allowed': allowed and current == state, 'role': state['role'], 'generation': state['generation']}
        if method in project_ports.PORTS.values():
            profile = await self.authorize(peer_uid, require_generation=True)
            def check_turn():
                if (self.turns.get(peer_uid) is not request_turn or
                        (request_turn is not None and request_turn.get('storageBinding') != storage_cleanup.access_binding(profile))):
                    raise PermissionError('Project turn changed')
            check_turn()
            try:
                result = await project_ports.dispatch(self, peer_uid, profile, method, params)
                check_turn()
                return result
            finally:
                if (self.project_wake is not None and method == 'projects.application'
                        and params.get('action') in project_ports.APP_CHANGES):
                    self.project_wake.set()
        profile = await self.authorize(peer_uid)
        if method in ('timeline.scope', 'timeline.call'):
            b = timeline.binding(self.config, protected_json, profile)
            if not b or not request_turn or not request_turn.get('privateChat'):
                raise PermissionError('Personal timeline context required')
            thread = json.dumps([request_turn['chatId'],request_turn.get('threadId')], separators=(',', ':'))
            turn = request_turn['turnId']
            if method == 'timeline.scope':
                return {'thread': thread, 'turn': turn}
            if params['turnId'] != turn or params['name'] not in timeline.PERSONAL:
                raise PermissionError('Timeline context changed')
            context = {'thread':thread, 'turn':turn, 'instance':str(uuid.UUID(params['instance'])), 'private':True}
            result = await asyncio.to_thread(timeline.call, b, params['name'], params['args'], context, MAX_FRAME)
            current = await self.authorize(peer_uid)
            if self.turns.get(peer_uid) is not request_turn or any(current[k] != profile[k] for k in ('userId','profileId','role','generation')):
                raise PermissionError('Timeline context changed')
            return result
        if method == 'dev.development-start':
            if (params or self.config.get('registryPath') != '/etc/brai-dev/identity/registry.json'
                    or request_turn is not self.turns.get(peer_uid)):
                raise PermissionError('Creator development request unavailable')
            request = prepared_request(request_turn, profile)

            async def recheck():
                current = await self.resolve(request_turn['telegramId'], require_generation=True)
                if (current['uid'] != peer_uid or self.turns.get(peer_uid) is not request_turn
                        or prepared_request(request_turn, current) != request):
                    raise PermissionError('Development authority changed')

            await recheck()
            grant = self.grants().issue(peer_uid, profile, request_turn['telegramId'], request)
            decisions = self.development_decisions()
            decisions.stage(request['requestId'], request_turn)
            result = await runner_request(grant, recheck)
            if result.get('state') == 'started':
                decisions.confirm(request['requestId'], result['threadId'])
            return result
        if method == 'dev.release':
            if self.config.get('registryPath') != '/etc/brai-dev/identity/registry.json' or profile['role'] not in ('creator', 'admin'):
                raise PermissionError('DEV release unavailable')
            action = params.get('action')
            if action == 'status' and set(params) == {'action', 'operationId'}:
                result = await asyncio.to_thread(self.dev_gateway().status, params['operationId'])
            elif action == 'release' and set(params) == {'action', 'requestId', 'sourceSha', 'expectedBase'}:
                request = {key:params[key] for key in ('requestId', 'sourceSha', 'expectedBase')}
                gateway = self.dev_gateway()
                prepared = await asyncio.to_thread(gateway.prepare, request)
                current = await self.authorize(peer_uid)
                if any(current.get(key) != profile.get(key) for key in ('userId','profileId','role','generation')):
                    raise PermissionError('DEV release authority changed')
                result = prepared if prepared.get('state') == 'unchanged' else await asyncio.to_thread(gateway.publish, prepared)
            else:
                raise ValueError('Invalid DEV release request')
            current = await self.authorize(peer_uid)
            if any(current.get(key) != profile.get(key) for key in ('userId','profileId','role','generation')):
                raise PermissionError('DEV release authority changed')
            return result
        if method == 'permissions.get' and not params:
            return {key: profile[key] for key in ('role', 'generation')}
        if method == 'native.authorize' and isinstance(params.get('name'), str):
            if 'notificationTurn' in params and (params['name'] != 'mcp__brai__notification_preferences'
                    or not isinstance(params['notificationTurn'], str) or not 1 <= len(params['notificationTurn']) <= 128):
                raise ValueError('Invalid params')
            if 'productSkillOnly' in params and (params['name'] not in ('terminal', 'process_manage') or params['productSkillOnly'] is not True):
                raise ValueError('Invalid params')
            name = params['name']
            allowed = profile['role'] != 'guest' or name in TOOL_POLICY['guestNative']
            if (project_ports.project_execution.installed_instance(self.config)
                    and (name in TOOL_POLICY['projectWorkerDenied'] or name in ('terminal', 'process_manage') and not params.get('productSkillOnly'))):
                allowed = False
            if name.startswith('mcp__brai__'):
                short = name.removeprefix('mcp__brai__')
                catalog = await self.control.call('tools.list', {'uid': peer_uid})
                allowed = any(tool.get('name') == short for tool in catalog['tools']) or (
                    short in TOOL_POLICY['guestClient'] if profile['role'] == 'guest' else short in (
                    'create_text_file','create_document_file','create_spreadsheet_file','read_text_file','fetch_file','publish_file','brai_login','brai_telegram_accounts','brai_telegram_link_account','brai_telegram_unlink_account','telegram_rename_current_topic'))
            if name.startswith('mcp__brai__') and name.removeprefix('mcp__brai__') in project_ports.PORTS:
                allowed = project_ports.allowed(self.config, profile['role'], name.removeprefix('mcp__brai__'))
            if name.removeprefix('mcp__brai__') in timeline.PERSONAL and self.config.get('timelineConfigPath'):
                allowed = (not request_turn or request_turn.get('privateChat') is True) and (self.profiles().get(peer_uid) or {}).get('status')=='active' and bool(timeline.binding(self.config, protected_json, await self.authorize(peer_uid)))
            if name == 'mcp__brai__brai_telegram_access':
                allowed = profile['role'] in ('creator', 'admin')
            if name in ('mcp__brai__storage_usage','mcp__brai__storage_files','mcp__brai__storage_delete'):
                allowed = project_ports.project_execution.installed_instance(self.config)
            if name == 'mcp__brai__storage_send_project_file':
                allowed = profile['role'] in project_file_delivery.ALLOWED_ROLES and project_file_read_enabled(self.config)
            if name == 'mcp__brai__brai_development_start':
                allowed = self.config.get('registryPath') == '/etc/brai-dev/identity/registry.json' and profile['role'] == 'creator' and runner_installed()
            if name == 'mcp__brai__brai_dev_release':
                allowed = profile['role'] in ('creator', 'admin') and self.config.get('registryPath') == '/etc/brai-dev/identity/registry.json'
            current = await self.authorize(peer_uid)
            if name == 'mcp__brai__notification_preferences':
                allowed = (profile['role'] in ('creator','admin','user') and request_turn is not None
                           and 'notificationTurn' in params and params['notificationTurn'] == request_turn.get('turnId')
                           and request_turn.get('privateChat') is True and self.turns.get(peer_uid) is request_turn)
            if any(current[key] != profile[key] for key in ('role','generation')):
                allowed = False
            return {'allowed': allowed, 'role': profile['role'], 'generation': profile['generation']}
        if profile['role'] == 'guest' and method in ('login.send','telegram.accounts','telegram.link','telegram.unlink','artifacts.publish'):
            raise PermissionError('Role denied')
        if method in ('generated.begin', 'generated.begin-named', 'generated.finish', 'generated.abort'):
            if profile['role'] != 'guest':
                raise PermissionError('Generation port unavailable')
            action = getattr(self.generated, method.split('.')[1].removesuffix('-named'))
            return await action(peer_uid,profile,params)
        if method == 'storage.delete' and project_ports.project_execution.installed_instance(self.config):
            return await storage_cleanup.request(self, peer_uid, profile, params)
        if method == project_file_delivery.DELIVERY_METHOD and project_file_read_enabled(self.config):
            return await project_file_delivery.request(self, peer_uid, profile, request_turn, params, protected_json)
        if method == 'watcher.timeline':
            if (self.config.get('registryPath') not in ('/etc/brai-dev/identity/registry.json',
                                                        '/etc/brai-release/identity/registry.json')
                    or profile.get('role') not in ('user','creator','admin')
                    or not self.config.get('timelineConfigPath')):
                raise PermissionError('Personal Watcher Timeline unavailable')
            if params['name'] not in ('timeline_turn', 'timeline_get'):
                raise PermissionError('Watcher source is read-only')
            from . import timeline as watcher_timeline
            bound = watcher_timeline.binding(self.config, protected_json, profile)
            if bound is None:
                raise PermissionError('Personal Watcher Timeline unbound')
            instance = str(uuid.UUID(params['instance']))
            context = {'thread':'watcher-' + instance, 'turn':str(uuid.UUID(params['turn'])),
                       'instance':instance, 'private':True}
            result = await asyncio.to_thread(watcher_timeline.call, bound, params['name'], params['args'], context, MAX_FRAME)
            current = await self.authorize(peer_uid)
            if any(current[k] != profile[k] for k in ('userId','profileId','role','generation')):
                raise PermissionError('Watcher profile changed')
            return result
        if method == 'storage.files':
            query = {'uid':peer_uid, **params}
            try:
                return await self.control.call(method,query)
            except ConnectionError as error:
                if (query.get('includeManaged') is not True or query.get('area') in ('docker','publication')
                        or getattr(error,'diagnostic',{}).get('reason') != 'INVALID_ARGUMENT'):
                    raise
                del query['includeManaged']
                return await self.control.call(method,query)
        if method == 'storage.usage' and not params:
            return await self.control.call(method, {'uid': peer_uid})
        if method == 'files.create-text':
            result = await self.files.create_text(peer_uid, profile, params)
            current = await self.authorize(peer_uid)
            if any(current[key] != profile[key] for key in ('role','generation')):
                raise PermissionError('Access changed')
            return result
        if method in ('files.create-document','files.create-spreadsheet'):
            result = await self.files.create_structured(peer_uid,profile,params,
                'document' if method == 'files.create-document' else 'workbook')
            current = await self.authorize(peer_uid)
            if any(current[key] != profile[key] for key in ('role','generation')):
                raise PermissionError('Access changed')
            return result
        if method == 'files.read-text':
            result = await self.files.read_text(peer_uid, profile, params)
            current = await self.authorize(peer_uid)
            if any(current[key] != profile[key] for key in ('role','generation')):
                raise PermissionError('Access changed')
            return result
        if method == 'telegram.avatar-photo':
            if self.config.get('registryPath') not in ('/etc/brai-dev/identity/registry.json', '/etc/brai-release/identity/registry.json'):
                raise PermissionError('Avatar unavailable')
            photo = await self.control.call(method, {**params, 'uid': peer_uid})
            current = await self.authorize(peer_uid)
            if any(current.get(key) != profile.get(key) for key in ('userId', 'profileId', 'generation')):
                raise PermissionError('Avatar binding changed')
            return photo
        if method == 'telegram.access':
            if (profile['role'] not in ('creator', 'admin') or not request_turn or not request_turn['privateChat']
                    or self.turns.get(peer_uid) is not request_turn):
                raise PermissionError('Private manager turn required')
            async def check_turn():
                current = await self.authorize(peer_uid)
                if (self.turns.get(peer_uid) is not request_turn
                        or any(current[key] != profile[key] for key in ('userId','profileId','role','generation'))):
                    raise PermissionError('Owner turn changed')
            result = await self.control.call(method, {'uid': peer_uid, 'telegramId': request_turn['telegramId'],
                'requestId': request_turn['inputId'], 'args': params['args']}, timeout=None)
            await check_turn()
            if 'prepared' in result:
                commit = await self.control.call('telegram.access-commit', {'uid':peer_uid, 'prepared':result['prepared']})
                await check_turn()
                return commit if 'code' in commit else {**commit, 'account':result['account']}
            return result
        if method == 'telegram.accounts' and not params:
            scope = {'uid': peer_uid}
            if request_turn and request_turn.get('privateChat'):
                scope['telegramId'] = request_turn['telegramId']
            result = await self.control.call(method, scope)
            if self.turns.get(peer_uid) is not request_turn:
                raise PermissionError('Owner turn changed')
            return result
        if method in ('telegram.link', 'telegram.unlink') and (request_turn is None or self.turns.get(peer_uid) is not request_turn):
            raise PermissionError('Owner turn changed')
        if method == 'tools.list' and not params:
            return await self.control.call(method, {'uid': peer_uid})
        if method in ('tools.call', 'voice.call'):
            if set(params) != {'name', 'args'}:
                raise ValueError('Invalid tool call')
            if params['name'] in ('publish_file', 'fetch_file'):
                raise PermissionError('Use bounded artifact port')
            return await self.control.call(method, {'uid': peer_uid, **params}, timeout=1800)
        if method == 'files.configuration' and not params:
            return await self.files.configuration(peer_uid, profile)
        if method in ('artifacts.publish', 'files.publish'):
            return await self.files.publish(peer_uid, profile, params, admitted=profile['role'] == 'guest')
        if method in ('artifacts.fetch', 'files.fetch'):
            return await self.files.fetch(peer_uid, profile, params)
        if method in ('files.get', 'files.list', 'files.prepare'):
            return await self.control.call(method, {'uid': peer_uid, 'args': params}, timeout=1800)
        if method == 'telegram.unlink' and {'target'} <= set(params) <= {'target', 'confirmation'} and params['target'] in ('current', 'other'):
            return await self.send_account_unlink(peer_uid, profile, params['target'], params.get('confirmation'))
        if method == 'telegram.link' and set(params) <= {'message', 'confirmation'}:
            return await self.send_account_link(peer_uid, profile, params.get('message'), params.get('confirmation'))
        if method == 'login.send' and not params:
            turn = self.turns.get(peer_uid)
            if not turn or not turn['privateChat']:
                raise PermissionError('Private Telegram turn required')
            if profile['role'] not in ('creator', 'admin'):
                return {'status': 'failed', 'reason': 'web-role-unavailable', 'suppressFinal': False}
            receipt = turn['loginRecord']
            lock = self.login_locks.setdefault(peer_uid, asyncio.Lock())
            async with lock:
                if receipt['outcome'] is None:
                    current = await self.authorize(peer_uid)
                    if (current['role'] not in ('creator', 'admin') or any(
                            current.get(key) != profile.get(key) for key in ('userId', 'profileId', 'generation', 'role'))):
                        return {'status': 'failed', 'reason': 'web-role-unavailable', 'suppressFinal': False}
                    # AIDEV-NOTE: Unknown фиксируется до записи в control. Обрыв/отмена
                    # не дают автоматического разрешения отправить тот же код ещё раз.
                    binding = (login_delivery_binding(peer_uid, {**profile, 'telegramId': turn['telegramId']}, turn['chatId'], turn['deliveryId'])
                               if turn.get('deliveryId') else None)
                    claimed, receipt['outcome'] = self.delivery_state().claim(receipt['requestId'], binding)
                    if claimed and self.turns.get(peer_uid) is turn:
                        try:
                            control_method = 'login.send-reply' if turn.get('messageId') is not None else 'login.send'
                            result = await self.control.call(control_method, {'uid': peer_uid,
                                'telegramId': str(turn['telegramId']), 'privateChat': True,
                                'requestId': receipt['requestId'],
                                **({'messageId': turn['messageId']} if turn.get('messageId') is not None else {}),
                                **({'threadId': turn['threadId']} if turn.get('threadId') is not None else {})})
                        except Exception:
                            result = {'status': 'unknown'}
                        status = result.get('status') if isinstance(result, dict) else None
                        outcome = status if status in ('sent', 'failed', 'unknown') else (
                            'failed' if status in ('denied', 'unavailable') else 'unknown')
                        self.delivery_state().finish(receipt['requestId'], outcome)
                        receipt['outcome'] = outcome
                current = self.turns.get(peer_uid) is turn
                if current:
                    turn['suppressFinal'] = receipt['outcome'] == 'sent'
                return {'status': receipt['outcome'],
                        'suppressFinal': current and receipt['outcome'] == 'sent'}
        raise PermissionError('Method unavailable')


    @staticmethod
    def account_confirmation(turn, action, confirmation, target=None):
        """Сверить точный новый человеческий ответ и закреплённую операцию до побочных эффектов."""
        if (turn.get('accountAction') != action or turn.get('accountExpires', 0) <= time.monotonic()
                or action == 'unlink' and target != turn.get('unlinkMode')):
            return 'confirmation-unavailable'
        if (not isinstance(confirmation, str) or not confirmation
                or confirmation != turn.get('accountAnswer')):
            return 'confirmation-mismatch'
        return None

    @staticmethod
    def discard_account_answer(turn):
        """Новый вопрос отменяет предыдущего кандидата; его нельзя воскресить тем же input."""
        for key in ('accountAction', 'accountAnswer', 'accountExpires', 'unlinkTarget', 'unlinkMode'):
            turn.pop(key, None)

    async def send_account_link(self, uid, profile, message=None, confirmation=None):
        """Дать агенту сведения для вопроса; исполнить только по точному новому ответу."""
        turn = self.turns.get(uid)
        if not turn or not turn['privateChat']:
            raise PermissionError('Private Telegram turn required')
        origin = await self.resolve(str(turn['telegramId']))
        if origin['uid'] != uid or origin['profileId'] != profile['profileId']:
            raise PermissionError('Telegram account binding changed')
        if turn.get('accountRefused'):
            return {'status': 'denied', 'phase': 'offer', 'suppressFinal': False, 'reason': 'consent-refused'}
        lock = self.login_locks.setdefault(uid, asyncio.Lock())
        async with lock:
            if self.turns.get(uid) is not turn:
                raise PermissionError('Owner turn changed')
            if confirmation is None:
                self.discard_account_answer(turn)
                self.unlink_offers.pop(uid, None)
                self.link_offers.pop(uid, None)
                result = await self.control.call('telegram.link', {'uid': uid, 'telegramId': turn['telegramId'], 'phase': 'offer'})
                if self.turns.get(uid) is not turn:
                    raise PermissionError('Owner turn changed')
                details = {key: result[key] for key in ('status', 'botUrl', 'accounts', 'reason') if key in result}
                if result.get('status') == 'needs_consent':
                    self.link_offers[uid] = {'id': uuid.uuid4().hex, 'telegramId': turn['telegramId'], 'chatId': turn['chatId'],
                        'threadId': turn.get('threadId'), 'inputId': turn['inputId'], 'messageId': turn.get('messageId'),
                        'expires': time.monotonic() + 300, 'delivered': False}
                return {**details, 'phase': 'offer', 'suppressFinal': False}
            reason = self.account_confirmation(turn, 'link', confirmation)
            if reason:
                return {'status': 'denied', 'phase': 'command', 'suppressFinal': False, 'reason': reason}
            if (not isinstance(message, str) or not message.strip() or len(message) > 2000
                    or re.search(r'(?:https?:|t\.me/|@[A-Za-z0-9_]|/start\b)', message, re.IGNORECASE)):
                return {'status': 'needs_instruction', 'phase': 'command', 'suppressFinal': False}
            key = 'telegram-link-command:' + login_request_id(uid, profile, turn['chatId'], turn['inputId'])
            binding = ('telegram-link-command:' + login_delivery_binding(uid, origin, turn['chatId'], turn['deliveryId'])
                       if turn.get('deliveryId') else None)
            claimed, outcome = self.delivery_state().claim(key, binding)
            if claimed:
                try:
                    result = await self.control.call('telegram.link', {'uid': uid, 'telegramId': turn['telegramId'],
                        'phase': 'command', 'message': message,
                        **({'threadId': turn['threadId']} if turn.get('threadId') is not None else {})})
                    status = result.get('status') if isinstance(result, dict) else None
                    outcome = status if status in ('sent', 'failed', 'unknown') else 'failed'
                except Exception:
                    outcome = 'unknown'
                self.delivery_state().finish(key, outcome)
            current = self.turns.get(uid) is turn
            if current and outcome == 'sent':
                turn['suppressFinal'] = True
            return {'status': outcome, 'phase': 'command', 'suppressFinal': current and outcome == 'sent'}

    async def send_account_unlink(self, uid, profile, target, confirmation=None):
        """Закрепить именованную цель; отозвать только её после нового ответа владельца."""
        turn = self.turns.get(uid)
        if not turn or not turn['privateChat']:
            raise PermissionError('Private Telegram turn required')
        origin = await self.resolve(str(turn['telegramId']))
        if origin['uid'] != uid or origin['profileId'] != profile['profileId']:
            raise PermissionError('Telegram account binding changed')
        if turn.get('accountRefused'):
            return {'status': 'denied', 'phase': 'offer', 'suppressFinal': False, 'reason': 'consent-refused'}
        lock = self.login_locks.setdefault(uid, asyncio.Lock())
        async with lock:
            if self.turns.get(uid) is not turn:
                raise PermissionError('Owner turn changed')
            if confirmation is None:
                self.discard_account_answer(turn)
                self.link_offers.pop(uid, None)
                self.unlink_offers.pop(uid, None)
                result = await self.control.call('telegram.unlink', {'uid': uid, 'telegramId': turn['telegramId'],
                    'phase': 'offer', 'target': target})
                if self.turns.get(uid) is not turn:
                    raise PermissionError('Owner turn changed')
                details = {key: result[key] for key in ('status', 'account', 'lastChannel', 'reason') if key in result}
                selected = result.get('targetTelegramId')
                if result.get('status') == 'needs_consent' and isinstance(selected, str) and re.fullmatch(r'[1-9][0-9]{0,19}', selected):
                    self.unlink_offers[uid] = {'id': uuid.uuid4().hex, 'telegramId': turn['telegramId'], 'chatId': turn['chatId'],
                        'threadId': turn.get('threadId'), 'inputId': turn['inputId'], 'messageId': turn.get('messageId'),
                        'expires': time.monotonic() + 300, 'delivered': False, 'target': target, 'targetTelegramId': selected}
                return {**details, 'phase': 'offer', 'suppressFinal': False}
            reason = self.account_confirmation(turn, 'unlink', confirmation, target)
            if reason:
                return {'status': 'denied', 'phase': 'confirm', 'suppressFinal': False, 'reason': reason}
            key = 'telegram-unlink-' + target + '-confirm:' + login_request_id(uid, profile, turn['chatId'], turn['inputId'])
            claimed, outcome = self.delivery_state().claim(key)
            reason = None
            if claimed:
                try:
                    result = await self.control.call('telegram.unlink', {'uid': uid, 'telegramId': turn['telegramId'],
                        'phase': 'confirm', 'target': target, 'targetTelegramId': turn['unlinkTarget'],
                        **({'threadId': turn['threadId']} if turn.get('threadId') is not None else {})})
                    status = result.get('status') if isinstance(result, dict) else None
                    outcome = status if status in ('sent', 'failed', 'unknown') else 'failed'
                    reason = result.get('reason') if isinstance(result, dict) else None
                except Exception:
                    outcome = 'unknown'
                self.delivery_state().finish(key, outcome)
            current = self.turns.get(uid) is turn
            if current and outcome == 'sent':
                turn['suppressFinal'] = True
            return {'status': outcome, 'phase': 'confirm', 'suppressFinal': current and outcome == 'sent',
                    **({'reason': reason} if reason in ('admin-last-channel', 'account-unavailable') else {})}


# Только именованные параметры; worker никогда не передаёт свой UID или owner.
PARAMETERS = {
    **DECISION_METHODS,
    'browser.lifecycle': ({'action'}, set()),
    'authorize': ({'uid'}, set()),
    'dialogues.authorize': (set(), set()),
    'watcher.timeline': ({'name','args','turn','instance'}, set()),
    'ingress.watcher-addresses': ({'uid'}, set()),
    'identity.resolve': ({'telegramId'}, set()),
    'ingress.updates': ({'uid', 'userId', 'profileId', 'generation', 'input'}, {'telegramId'}),
    'ingress.resolve-known': ({'telegramId'}, set()),
    'ingress.topic-suggestion': ({'telegramId', 'profileId', 'input'}, set()),
    'identity.link-redeem': ({'telegramId', 'code'}, set()),
    'identity.invite-redeem': ({'telegramId', 'code'}, {'name'}),
    'ingress.admit': ({'telegramId', 'turnId', 'chatId', 'privateChat'}, {'inputId', 'threadId', 'messageId', 'accountAnswer', 'expectedUid', 'accountRefused', 'storageText', 'storageReply'}),
    'ingress.development-bind': ({'uid', 'turnId', 'inputId', 'text'}, set()),
    'ingress.status': ({'uid', 'turnId'}, {'inputId'}),
    'ingress.login-receipt': ({'uid', 'telegramId', 'chatId', 'deliveryId'}, {'inputId'}),
    'ingress.bind-delivery': ({'uid', 'turnId', 'inputId', 'deliveryId'}, set()),
    'ingress.close': ({'uid', 'turnId'}, {'questionMessageId', 'inputId', 'accountOfferId'}),
    'ingress.prepare': ({'uid', 'turnId', 'paths'}, set()),
    'ingress.prepare-named': ({'uid', 'turnId', 'paths', 'filenames'}, set()),
    'ingress.artifact': ({'uid', 'turnId', 'artifactId'}, set()),
    'ingress.open-artifact': ({'uid', 'artifactId'}, {'turnId', 'inputId'}),
    project_file_delivery.OPEN_METHOD: ({'uid', 'ticket', 'turnId', 'inputId'}, set()),
    project_file_delivery.DELIVERY_METHOD: ({'id', 'version'}, set()),
    'storage.delete': ({'items'}, set()),
    'storage.files': (set(), {'includeManaged','sort','order','category','purpose','area','project','cursor','limit'}),
    'storage.usage': (set(), set()),
    'projects.execute': ({'action'}, {'project','requestId','argv'}),
    'projects.application': ({'action','project'}, {'requestId','command','manifest','webService','cursor','deleteVolumes','archive','image'}),
    'projects.publication': ({'action','project'}, {'source','revision'}),
    'dev.development-start': (set(), set()),
    'dev.development-claim': ({'claimToken', 'threadId'}, set()),
    'dev.development-delivered': ({'claimToken', 'threadId'}, set()),
    'dev.release': ({'action'}, {'requestId','sourceSha','expectedBase','operationId'}),
    'permissions.bootstrap': (set(), {'capabilities'}),
    'permissions.get': (set(), set()),
    'native.authorize': ({'name'}, {'productSkillOnly', 'notificationTurn'}),
    'native.catalog': ({'name'}, {'productSkillOnly'}),
    'generated.begin': ({'kind'}, set()),
    'generated.begin-named': ({'kind', 'title'}, set()),
    'generated.finish': ({'ticket','sizeBytes','sha256'}, set()),
    'generated.abort': ({'ticket'}, set()),
    'files.create-text': ({'filename','content','requestId'}, set()),
    'files.read-text': ({'artifactId'}, set()),
    'files.create-document': ({'filename','document','requestId'}, set()),
    'files.create-spreadsheet': ({'filename','workbook','requestId'}, set()),
    'timeline.scope': (set(), set()),
    'timeline.call': ({'name','args','turnId','instance'}, set()),
    'tools.list': (set(), set()),
    'tools.call': ({'name', 'args'}, set()),
    'voice.call': ({'name', 'args'}, set()),
    'ingress.input-ready': (set(), set()),
    'ingress.profiles': (set(), set()),
    'ingress.profiles-strict': (set(), set()),
    'ingress.delivery-artifact': ({'uid', 'artifactId'}, set()),
    'files.configuration': (set(), set()),
    'files.publish': ({'path', 'requestId'}, set()),
    'artifacts.publish': ({'path', 'requestId'}, set()),
    'files.fetch': ({'artifactId'}, set()),
    'artifacts.fetch': ({'artifactId'}, set()),
    'files.get': ({'artifactId'}, set()),
    'files.list': (set(), {'limit', 'offset'}),
    'files.prepare': ({'mode', 'items'}, set()),
    'login.send': (set(), set()),
    'telegram.avatar-photo': ({'telegramId', 'offset'}, set()),
    'telegram.access': ({'args'}, set()),
    'telegram.accounts': (set(), set()),
    'telegram.link': (set(), {'message', 'confirmation'}),
    'telegram.unlink': ({'target'}, {'confirmation'}),
}


def rpc_error(identifier, code, message):
    """Вернуть безопасную JSON-RPC ошибку, не раскрывая upstream сообщения."""
    return {'jsonrpc': '2.0', 'id': identifier, 'error': {'code': code, 'message': message}}


def validate_params(method, params):
    """Проверить именованную форму и базовые типы до вызова привилегированного порта."""
    required, optional = PARAMETERS[method]
    if not isinstance(params, dict) or not required <= set(params) or set(params) - required - optional:
        raise ValueError('Invalid params')
    if method == 'ingress.updates' and (not isinstance(params['input'], dict)
            or not all(isinstance(params[key], str) and params[key] for key in ('userId', 'profileId'))
            or type(params['generation']) is not int or params['generation'] < 0
            or ('telegramId' not in params and params['input'].get('op') != 'pull')):
        raise ValueError('Invalid updates request')
    if method in DECISION_METHODS:
        validate_decision_params(method, params)
    if method == 'ingress.development-bind' and (not parse_request(params['text'])
            or not isinstance(params['inputId'], str) or not re.fullmatch(r'[0-9a-f]{64}', params['inputId'])):
        raise ValueError('Invalid development input')
    if method == 'ingress.open-artifact' and 'inputId' in params and 'turnId' not in params:
        raise ValueError('Input requires turn')
    if method == project_file_delivery.OPEN_METHOD and not project_file_delivery.ticket_valid(params['ticket']):
        raise ValueError('Invalid project file grant')
    if method == project_file_delivery.DELIVERY_METHOD:
        project_file_delivery.selection(params)
    for key in ('turnId', 'requestId', 'path', 'name', 'code', 'telegramId'):
        if key in params and (not isinstance(params[key], str) or not params[key]):
            raise ValueError('Invalid string')
    for key in ('uid', 'expectedUid', 'limit', 'offset'):
        if key in params and (type(params[key]) is not int or params[key] < (0 if key == 'offset' else 1)):
            raise ValueError('Invalid integer')
    if 'messageId' in params and (not isinstance(params['messageId'], str) or not params['messageId'].isascii()
            or not params['messageId'].isdigit() or not 1 <= len(params['messageId']) <= 20 or int(params['messageId']) <= 0):
        raise ValueError('Invalid message identity')
    if 'storageReply' in params and (not isinstance(params['storageReply'],str) or not re.fullmatch(r'[1-9][0-9]{0,19}',params['storageReply'])):
        raise ValueError('Invalid storage reply')
    if 'storageText' in params and (not isinstance(params['storageText'],str) or not 0 < len(params['storageText']) <= 4096):
        raise ValueError('Invalid storage command')
    if 'includeManaged' in params and params['includeManaged'] is not True:
        raise ValueError('Invalid storage view')
    if method == 'storage.delete':
        storage_cleanup.validated(params['items'])
    for key in ('accountAnswer', 'confirmation'):
        if key in params and (not isinstance(params[key], str) or len(params[key]) > 8192
                or key == 'confirmation' and not params[key]):
            raise ValueError('Invalid account answer')
    if 'accountOfferId' in params and (not isinstance(params['accountOfferId'], str)
            or not re.fullmatch(r'[0-9a-f]{32}', params['accountOfferId'])):
        raise ValueError('Invalid account offer')
    if 'target' in params and params['target'] not in ('current', 'other'):
        raise ValueError('Invalid account target')
    if 'accountRefused' in params and type(params['accountRefused']) is not bool:
        raise ValueError('Invalid refusal')
    if 'privateChat' in params and type(params['privateChat']) is not bool:
        raise ValueError('Invalid boolean')
    if 'chatId' in params and type(params['chatId']) not in (str, int):
        raise ValueError('Invalid chat')
    if 'args' in params and not isinstance(params['args'], dict):
        raise ValueError('Invalid args')
    if method == 'ingress.topic-suggestion':
        if not isinstance(params['input'], dict):
            raise ValueError('Invalid topic input')
        uuid.UUID(params['profileId'])
    if method in ('dev.development-claim', 'dev.development-delivered'):
        if (not isinstance(params['claimToken'], str) or not re.fullmatch(r'[0-9a-f]{64}', params['claimToken'])
                or not isinstance(params['threadId'], str) or not re.fullmatch(r'thr_[a-z0-9]+', params['threadId'])):
            raise ValueError('Invalid development claim')
    elif 'threadId' in params and (type(params['threadId']) is not int
            or not 1 <= params['threadId'] <= 9007199254740991):
        raise ValueError('Invalid Telegram thread')
    if 'telegramId' in params and (not params['telegramId'].isascii() or not params['telegramId'].isdecimal()):
        raise ValueError('Invalid Telegram identity')
    if 'inputId' in params and (not isinstance(params['inputId'], str) or len(params['inputId']) != 64
            or any(character not in '0123456789abcdef' for character in params['inputId'])):
        raise ValueError('Invalid input identity')
    if 'deliveryId' in params and (not isinstance(params['deliveryId'], str) or not re.fullmatch(r'[0-9a-f]{64}', params['deliveryId'])):
        raise ValueError('Invalid delivery identity')
    if 'turnId' in params and len(params['turnId']) > 128:
        raise ValueError('Invalid turn')
    if 'requestId' in params and len(params['requestId']) > 256:
        raise ValueError('Invalid request ID')
    if 'path' in params and not Path(params['path']).is_absolute():
        raise ValueError('Invalid path')
    if 'paths' in params and (not isinstance(params['paths'], list) or len(params['paths']) > 100
            or any(not isinstance(path, str) or not Path(path).is_absolute() for path in params['paths'])):
        raise ValueError('Invalid input paths')
    if 'artifactId' in params:
        uuid.UUID(params['artifactId'])
    if method == 'files.prepare':
        items = params['items']
        if params['mode'] not in ('files', 'album') or not isinstance(items, list) or not 1 <= len(items) <= 100:
            raise ValueError('Invalid file set')
        for item in items:
            if (not isinstance(item, dict) or 'artifactId' not in item or set(item) - {'artifactId', 'caption', 'presentation'}
                    or 'caption' in item and (not isinstance(item['caption'], str) or len(item['caption']) > 65536)
                    or 'presentation' in item and item['presentation'] not in ('photo', 'video', 'audio', 'document', 'voice', 'animation')):
                raise ValueError('Invalid file item')
            uuid.UUID(item['artifactId'])


def _tool_failure(broker, method, params, code):
    """Связать сбой вызова с пакетом Control, не раскрывая аргументы и идентификаторы владельца."""
    if (method != 'tools.call' or not isinstance(params.get('name'), str)
            or params['name'].startswith('bug_hunt_') or code not in (
                'INTERNAL', 'DEPENDENCY_UNAVAILABLE', 'DEADLINE_EXCEEDED', 'UPSTREAM_UNAVAILABLE',
                'INVALID_UPSTREAM_RESPONSE', 'DIALOGUES_UNAVAILABLE', 'OUTCOME_UNKNOWN')):
        return None
    command = getattr(broker, 'config', {}).get('controlCommand')
    if not isinstance(command, list) or len(command) != 3 or not isinstance(command[1], str):
        return None
    match = re.fullmatch(r'/opt/brai-components/(dev|release|prod)/hermes/([a-f0-9]{64})/services/hermes/identity/runtime\.mjs', command[1])
    if not match:
        return None
    observation = dict(component_id='hermes', error_code=code, run_id=str(uuid.uuid4()),
                       deployment_revision=match[1].upper() + '@' + match[2],
                       client_occurred_at=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
    try:
        sys.stderr.write(json.dumps({'event': 'hermes_tool_failed', **observation}) + '\n')
    except (OSError, ValueError):
        # Сохраняем исходный ответ инструмента без ссылки на незаписанное событие.
        return None
    return observation


async def rpc_request(broker, uid, request, *, pid=None, single_request=True):
    """Обслужить один JSON-RPC вызов или notification с неизменным peer UID."""
    valid_id = isinstance(request, dict) and ('id' not in request or request['id'] is None or type(request['id']) in (str, int, float))
    if (not isinstance(request, dict) or request.get('jsonrpc') != '2.0'
            or not isinstance(request.get('method'), str) or not valid_id
            or set(request) - {'jsonrpc', 'id', 'method', 'params'}):
        return rpc_error(None, -32600, 'Invalid Request')
    notification = 'id' not in request
    identifier, method, params = request.get('id'), request['method'], request.get('params', {})
    if method == project_file_delivery.DELIVERY_METHOD:
        if notification:
            return None
        if not single_request:
            return rpc_error(identifier, -32600, 'Project file delivery requires one request')
    if method not in PARAMETERS:
        response = rpc_error(identifier, -32601, 'Method not found')
    else:
        try:
            validate_params(method, params)
        except (ValueError, TypeError, AttributeError):
            response = rpc_error(identifier, -32602, 'Invalid params')
        else:
            try:
                identity = {'peer_pid': pid} if method == 'browser.lifecycle' else {}
                result = await broker.call(uid, method, params, **identity)
                if method == 'tools.call' and isinstance(result, dict) and result.get('isError') is True:
                    parts = result.get('content')
                    if isinstance(parts, list) and len(parts) == 1 and isinstance(parts[0], dict):
                        try:
                            message = json.loads(parts[0].get('text'))
                        except (TypeError, ValueError, RecursionError):
                            message = None
                        if isinstance(message, dict):
                            hint = _tool_failure(broker, method, params, message.get('code'))
                            if hint:
                                result = {**result, 'content': [{**parts[0], 'text': json.dumps(
                                    {**message, 'bug_hunt': hint}, ensure_ascii=False)}]}
                response = {'jsonrpc': '2.0', 'id': identifier, 'result': result}
            except Exception as error:
                cause = error.__cause__ or error
                # Только тип и errno: исходный текст может содержать ключ или данные владельца.
                data = getattr(error, 'diagnostic', None)
                details = ingress_failure_details(method, params, error)
                if method == 'telegram.avatar-photo' and isinstance(data, dict):
                    details.update(safe_failure(**{key: data.get(key) for key in ('reason', 'stage')}))
                with contextlib.suppress(OSError, ValueError):
                    sys.stderr.write(json.dumps({'event': 'identity_request_failed', 'method': method,
                        'error': type(error).__name__, 'cause': type(cause).__name__,
                        'errno': getattr(cause, 'errno', None), **details}) + '\n')
                response = rpc_error(identifier, -32001, 'Request unavailable')
                response['error']['data'] = (safe_failure(**{k: data.get(k) for k in ('reason', 'stage')})
                    if isinstance(data, dict) else safe_failure(
                        reason=project_ports.failure_reason(error) if method in project_ports.PORTS.values() else
                        'FORBIDDEN' if isinstance(error, PermissionError) else
                        'DEADLINE_EXCEEDED' if isinstance(error, TimeoutError) else 'INTERNAL'))
                hint = _tool_failure(broker, method, params, response['error']['data']['reason'])
                if hint:
                    response['error']['data']['bug_hunt'] = hint
    return None if notification else response


def _invalid_constant(value):
    raise ValueError('Invalid JSON constant')


async def rpc_frame(broker, uid, raw, *, pid=None):
    """Принять один NDJSON frame; bounded batch исполняется последовательно."""
    try:
        request = json.loads(raw, parse_constant=_invalid_constant)
    except (ValueError, UnicodeError):
        return rpc_error(None, -32700, 'Parse error')
    if not isinstance(request, list):
        return await rpc_request(broker, uid, request, pid=pid)
    if not 1 <= len(request) <= 16:
        return rpc_error(None, -32600, 'Invalid Request')
    responses = []
    for item in request:
        response = await rpc_request(broker, uid, item, pid=pid, single_request=False)
        if response is not None:
            responses.append(response)
    return responses or None


async def artifact_response(broker, uid, request, writer):
    """Один JSON-RPC вызов с OOB FD; notification не получает ни ответа, ни FD."""
    from .artifact_read import send_response
    fd = None
    identifier = request.get('id')
    method = request['method']
    if (request.get('jsonrpc') != '2.0' or set(request) - {'jsonrpc', 'id', 'method', 'params'}
            or 'id' in request and identifier is not None and type(identifier) not in (str, int, float)):
        await send_response(writer, rpc_error(None, -32600, 'Invalid Request'))
        return
    if 'id' not in request:
        return
    try:
        try:
            validate_params(method, request.get('params', {}))
        except (ValueError, TypeError, AttributeError):
            response = rpc_error(identifier, -32602, 'Invalid params')
        else:
            try:
                async with asyncio.timeout(120):
                    if method == project_file_delivery.OPEN_METHOD:
                        metadata, fd = await project_file_delivery.open_granted(broker, uid, request['params'])
                    else:
                        metadata, fd = await broker.open_artifact(uid, request['params'])
                response = {'jsonrpc': '2.0', 'id': identifier, 'result': metadata}
            except Exception as error:
                cause = error.__cause__ or error
                sys.stderr.write(json.dumps({'event': 'identity_request_failed', 'method': method,
                    'error': type(error).__name__, 'cause': type(cause).__name__,
                    'errno': getattr(cause, 'errno', None)}) + '\n')
                response = rpc_error(identifier, -32001, 'Request unavailable')
        await send_response(writer, response, fd)
    finally:
        if fd is not None:
            os.close(fd)


async def serve(config):
    """Запустить ограниченный Unix listener и закрыть его по сигналу."""
    roots = ('/etc/brai-dev/identity/', '/etc/brai-release/identity/')
    registry, control_path = config.get('registryPath'), config.get('controlConfigPath')
    if any(registry == root + 'registry.json' or control_path == root + 'control.json' for root in roots):
        if (not project_ports.project_execution.installed_instance(config)
                or control_path != str(Path(registry).with_name('control.json'))
                or protected_json(control_path).get('registryPath') != registry):
            raise ValueError('Identity instance and registry disagree')
    control = ControlPort(config['controlCommand'], config['controlConfigPath'])
    await control.start()
    broker = Broker(config, control)
    project_wake = broker.project_wake
    lifecycle_runner = LifecycleRunner(control, config['accessCommand'], project_wake=project_wake) if config.get('accessCommand') else None
    project_reconciliation = (asyncio.create_task(project_ports.maintain(broker, project_wake, LIFECYCLE_POLL_SECONDS))
                              if project_wake is not None else None)
    lifecycle = asyncio.create_task(lifecycle_runner.run()) if lifecycle_runner else None
    storage_settings = config.get('storageReconciliation')
    storage_reconciliation = (asyncio.create_task(lifecycle_runner.reconcile_storage(
        storage_settings['pendingDirectory'], storage_settings['command']))
        if lifecycle_runner and storage_settings else None)
    async def reap_generated():
        while True:
            await asyncio.sleep(30)
            await broker.generated.reap()
    generation_reaper = asyncio.create_task(reap_generated())
    slots = asyncio.Semaphore(REQUEST_SLOTS)
    topic_slots = asyncio.Semaphore(REQUEST_SLOTS)
    project_file_slots = asyncio.Semaphore(REQUEST_SLOTS)
    # AIDEV-NOTE: tools.call может ждать обратной авторизации обработчика; общий бюджет дал бы взаимную блокировку.
    personal_slots = asyncio.Semaphore(64)
    async def accept(reader, writer, personal_only=False):
        try:
            budget = personal_slots if personal_only else slots
            if budget.locked():
                sys.stderr.write(json.dumps({'event': 'identity_connection_rejected', 'code': 'CAPACITY', 'personal': personal_only}) + '\n')
                return
            async with contextlib.AsyncExitStack() as capacity:
                await capacity.enter_async_context(budget)
                pid, uid, _ = struct.unpack('3i', writer.get_extra_info('socket').getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
                raw = await asyncio.wait_for(reader.readline(), 5)
                if len(raw) > (8192 if personal_only else MAX_FRAME) or not raw.endswith(b'\n'):
                    raise ValueError('Frame too large')
                try:
                    header = json.loads(raw, parse_constant=_invalid_constant)
                except (ValueError, UnicodeError):
                    header = None
                if personal_only and (not isinstance(header, dict) or header.get('method') not in ('dialogues.authorize', 'dialogues.summarize-stream')):
                    raise PermissionError('Personal service operation denied')
                if isinstance(header, dict) and header.get('method') == 'dialogues.summarize-stream':
                    await broker.stream_dialogues_summary(uid, header, reader, writer)
                    return
                if isinstance(header, dict) and header.get('method') in ('ingress.open-artifact', project_file_delivery.OPEN_METHOD):
                    await artifact_response(broker, uid, header, writer)
                    return
                if (not personal_only and isinstance(header, dict) and header.get('method') == 'ingress.topic-suggestion'
                        and uid == config['ingressUid']):
                    # Модель ждёт отдельно от коротких запросов доставки и Auth.
                    await capacity.aclose()
                    if topic_slots.locked():
                        raise ConnectionError('Topic suggestions busy')
                    await capacity.enter_async_context(topic_slots)
                if isinstance(header, dict) and header.get('method') == project_file_delivery.DELIVERY_METHOD:
                    await capacity.aclose()
                    if project_file_slots.locked():
                        raise ConnectionError('Project file delivery busy')
                    await capacity.enter_async_context(project_file_slots)
                response = await rpc_frame(broker, uid, raw, pid=pid)
                if response is None:
                    return
                encoded = json.dumps(response, ensure_ascii=False).encode() + b'\n'
                if len(encoded) > MAX_FRAME:
                    raise ValueError('Response too large')
                writer.write(encoded)
                await writer.drain()
        except asyncio.CancelledError:
            pass
        except Exception as error:
            sys.stderr.write(json.dumps({'event': 'identity_connection_rejected', 'code': type(error).__name__, 'personal': personal_only}) + '\n')
        finally:
            writer.close()
            with contextlib.suppress(Exception):
                await writer.wait_closed()
    path = Path(config['socketPath'])
    if path.exists() or path.is_symlink():
        if not stat.S_ISSOCK(path.lstat().st_mode) or path.lstat().st_uid != 0:
            raise PermissionError('Foreign socket')
        path.unlink()
    server = await asyncio.start_unix_server(accept, path=str(path), limit=MAX_FRAME + 1)
    os.chmod(path, 0o666)
    personal_server = None
    personal_path = config.get('dialoguesSocketPath')
    if personal_path:
        personal_path = Path(personal_path)
        parent = personal_path.parent
        parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        for directory in (parent, *parent.parents):
            meta = directory.lstat()
            if not stat.S_ISDIR(meta.st_mode) or meta.st_uid != 0 or meta.st_mode & 0o022:
                raise PermissionError('Unsafe personal socket parent')
        if personal_path.exists() or personal_path.is_symlink():
            meta = personal_path.lstat()
            if not stat.S_ISSOCK(meta.st_mode) or meta.st_uid != 0:
                raise PermissionError('Foreign personal socket')
            personal_path.unlink()
        async def personal_accept(reader, writer):
            await accept(reader, writer, True)
        personal_server = await asyncio.start_unix_server(personal_accept, path=str(personal_path), limit=65537)
        os.chmod(personal_path, 0o666)
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopped.set)
    try:
        async with server:
            await stopped.wait()
    finally:
        server.close()
        await server.wait_closed()
        if personal_server:
            personal_server.close()
            await personal_server.wait_closed()
            personal_path.unlink(missing_ok=True)
        for task in (project_reconciliation, storage_reconciliation, lifecycle):
            if task is not None:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        generation_reaper.cancel()
        await asyncio.gather(generation_reaper,return_exceptions=True)
        await broker.generated.close()
        await control.close()
        if broker.development_grants is not None:
            broker.development_grants.db.close()
        if broker.login_state is not None:
            broker.login_state.close()
        path.unlink(missing_ok=True)


def main():
    """Принять только путь защищённой операторской конфигурации."""
    parser = argparse.ArgumentParser()
    parser.add_argument('--config', required=True)
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise PermissionError('Root broker required')
    asyncio.run(serve(protected_json(args.config)))


if __name__ == '__main__':
    main()
