# ABOUTME: Запускает поручение Креатора через штатный BB Codex под служебным пользователем.
# ABOUTME: Передаёт Codex только команду получения поручения и сохраняет квитанцию запуска.
"""Systemd socket activation (Accept=yes), подключённый UNIX socket на fd 0.

Вызов development.status принимает те же project, requestId и claimToken, что
development.start, и читает квитанцию. Пока исполнитель держит блокировку
запуска, status ждёт её освобождения и перечитывает квитанцию. Отсутствующая
или оставшаяся после сбоя запись даёт outcome_unknown. Заголовок «🔧 Hermes
<проект> <первые 16 знаков requestId>» служит для ручного поиска треда.
"""
import argparse
import asyncio
from contextlib import contextmanager, suppress
import fcntl
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import socket
import sqlite3
import stat
from dataclasses import dataclass

from .ipc import AUTHORIZATION_TIMEOUT, MAX_FRAME, Peer, RpcError, peer_uid


@dataclass(frozen=True)
class Target:
    """Зарегистрированный источник BB и его штатная среда разработки."""

    project_id: str
    host_id: str
    path: Path
    environment_id: str | None = None


PROJECT_PATHS = {'brai': Path('/srv/projects/brai-dev'), 'admin': Path('/srv/projects/admin')}
HEX_ID = re.compile(r'[0-9a-f]{64}')
CLAIM_PROMPT = (
    'Сначала получи поручение из Hermes. Выполни в рабочем каталоге команду\n\n'
    '/usr/local/bin/brai-dev-development-claim {claim_token}\n\n'
    'Клиент сверяет системного владельца сокета на хосте DEV. Для этой единственной команды запроси '
    'штатное разрешение Codex на выполнение вне файловой песочницы (require_escalated). '
    'Укажи, что разрешение нужно для получения поручения из Hermes. Дождись решения штатной проверки. '
    'Используй токен только в этой команде. При отказе, ошибке или отсутствии поручения остановись. '
    'При успехе выполни полученное поручение с соблюдением инструкций репозитория.'
)
LOG = logging.getLogger(__name__)


def _unique_object(items):
    result = dict(items)
    if len(result) != len(items):
        raise ValueError('Duplicate development configuration key')
    return result


def _parse_targets(raw):
    config = json.loads(raw, object_pairs_hook=_unique_object)
    if not isinstance(config, dict) or set(config) != PROJECT_PATHS.keys():
        raise ValueError('Both registered development projects are required')
    targets = {}
    for name, path in PROJECT_PATHS.items():
        values = config[name]
        patterns = {'projectId': r'proj_[a-z0-9]+', 'hostId': r'host_[a-z0-9]+'}
        if name == 'admin':
            patterns['environmentId'] = r'env_[a-z0-9]+'
        if (not isinstance(values, dict) or set(values) != patterns.keys()
                or any(not isinstance(values[key], str) or not re.fullmatch(pattern, values[key])
                       for key, pattern in patterns.items())):
            raise ValueError('Invalid registered development project')
        targets[name] = Target(values['projectId'], values['hostId'], path, values.get('environmentId'))
    if targets['brai'].project_id == targets['admin'].project_id:
        raise ValueError('Distinct registered development projects required')
    return targets


def _load_targets(path):
    if not path.is_absolute() or path.resolve(strict=True) != path:
        raise PermissionError('Absolute development configuration path required')
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, 'rb') as config:
        info = os.fstat(config.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
            raise PermissionError('Protected Root-owned development configuration required')
        return _parse_targets(config.read())


class Receipts:
    """Общий журнал запуска для всех экземпляров одноразового исполнителя."""

    def __init__(self, path):
        self.path = path
        directory = path.parent.stat()
        if (not path.is_absolute() or not stat.S_ISDIR(directory.st_mode)
                or directory.st_uid != os.getuid() or directory.st_mode & 0o077):
            raise PermissionError('Private receipt directory required')
        try:
            existing = path.lstat()
        except FileNotFoundError:
            pass
        else:
            if (not stat.S_ISREG(existing.st_mode) or existing.st_uid != os.getuid()
                    or existing.st_mode & 0o077):
                raise PermissionError('Private receipt database required')
        self.db = sqlite3.connect(path, isolation_level=None)
        try:
            self.db.execute('PRAGMA synchronous = EXTRA')
            self.db.execute('''CREATE TABLE IF NOT EXISTS launches (
                request_id TEXT PRIMARY KEY NOT NULL,
                payload_sha256 TEXT NOT NULL,
                thread_id TEXT
            )''')
        except sqlite3.Error:
            self.db.close()
            raise

    @contextmanager
    def lock_file(self, request_id, *, create=False):
        """Открыть приватный дескриптор запроса. Сохранять inode для всех ожидающих."""
        if not HEX_ID.fullmatch(request_id):
            raise ValueError('Invalid development request identifier')
        path = self.path.with_name(f'{self.path.name}.{request_id}.lock')
        flags = os.O_RDWR | os.O_CREAT if create else os.O_RDONLY
        try:
            fd = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        except FileNotFoundError:
            if create:
                raise
            yield None
            return
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise PermissionError('Private development lock file required')
            yield fd
        finally:
            os.close(fd)

    def lookup(self, request_id, digest):
        """Прочитать квитанцию. None означает отсутствие строки."""
        existing = self.db.execute(
            'SELECT payload_sha256, thread_id FROM launches WHERE request_id = ?', (request_id,),
        ).fetchone()
        if existing is None:
            return None
        stored_digest, thread_id = existing
        if stored_digest != digest:
            raise ValueError('Development request does not match receipt')
        if thread_id is None:
            return {'state': 'outcome_unknown'}
        return {'state': 'started', 'threadId': thread_id}

    def reserve(self, request_id, digest):
        """Записать допуск единственного запуска или вернуть сохранённый исход."""
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            existing = self.lookup(request_id, digest)
            if existing is None:
                self.db.execute('INSERT INTO launches VALUES (?, ?, NULL)', (request_id, digest))
            return existing

    def release(self, request_id):
        """Освободить допуск только при подтверждённом отсутствии вызова BB spawn."""
        self.db.execute('DELETE FROM launches WHERE request_id = ? AND thread_id IS NULL', (request_id,))

    def started(self, request_id, thread_id):
        """Сохранить подтверждение BB до отправки результата брокеру."""
        updated = self.db.execute('UPDATE launches SET thread_id = ? WHERE request_id = ? AND thread_id IS NULL',
                                  (thread_id, request_id))
        if updated.rowcount != 1:
            raise sqlite3.IntegrityError('Development receipt missing or already finished')


async def _wait_for_launch(fd):
    # AIDEV-NOTE: Дочерний flock ждёт в ядре и использует тот же открытый дескриптор.
    # Его можно остановить при разрыве RPC, не задерживая завершение экземпляра.
    process = await asyncio.create_subprocess_exec(
        '/usr/bin/flock', '--shared', str(fd), pass_fds=(fd,),
        stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        if await process.wait() != 0:
            raise OSError('Development lock unavailable')
    except asyncio.CancelledError:
        if process.returncode is None:
            with suppress(ProcessLookupError):
                process.kill()
        await process.wait()
        raise


class DevelopmentRunner:
    """Обслуживает полученное от Root соединение, используя локальный BB CLI."""

    def __init__(self, bb_path, receipts, targets):
        self.bb_path = bb_path
        self.receipts = receipts
        self.targets = targets
        # AIDEV-NOTE: Контекст интерактивного треда не должен наследоваться CLI.
        self.env = {'HOME': str(Path.home()), 'PATH': os.environ.get('PATH', os.defpath)}

    async def _bb(self, target, *arguments, prompt=None):
        process = await asyncio.create_subprocess_exec(
            self.bb_path, *arguments, cwd=target.path, env=self.env,
            stdin=asyncio.subprocess.DEVNULL if prompt is None else asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        output, _ = await process.communicate(prompt)
        if process.returncode != 0:
            raise ValueError('BB command failed')
        reply = json.loads(output)
        if not isinstance(reply, dict) or reply.get('ok') is False:
            raise ValueError('Invalid BB response')
        return reply

    async def _verify_target(self, target):
        if target.path.resolve(strict=True) != target.path or not target.path.is_dir():
            raise ValueError('BB source is not the registered directory')
        project = await self._bb(target, 'project', 'show', target.project_id, '--json')
        sources = project.get('sources')
        if project.get('id') != target.project_id or not isinstance(sources, list):
            raise ValueError('BB project changed')
        local_sources = [source for source in sources if isinstance(source, dict)
                         and source.get('hostId') == target.host_id]
        if (len(local_sources) != 1 or local_sources[0].get('path') != str(target.path)
                or local_sources[0].get('type') != 'local_path'
                or local_sources[0].get('projectId') != target.project_id):
            raise ValueError('BB source changed')
        if target.environment_id is not None:
            environment = await self._bb(target, 'environment', 'show', target.environment_id, '--json')
            expected = {'id': target.environment_id, 'projectId': target.project_id, 'hostId': target.host_id,
                        'path': str(target.path), 'status': 'ready', 'branchName': 'main',
                        'environmentProviderId': 'project-checkout'}
            if any(environment.get(key) != value for key, value in expected.items()):
                raise ValueError('BB checkout changed')

    async def _spawn(self, target, prompt, title):
        command = ['thread', 'spawn', '--project', target.project_id, '--provider', 'codex',
                   '--permission-mode', 'accept-edits', '--prompt-file', '-', '--json', '--title', title]
        if target.environment_id is None:
            command += ['--machine', target.host_id, '--new-environment', 'worktree',
                        '--base-branch', 'origin/dev']
        else:
            # BB разрешает указать либо готовую среду, либо хост. Хост среды проверен перед запуском.
            command += ['--environment', target.environment_id]
        result = await self._bb(target, *command, prompt=prompt)
        thread = result.get('id')
        environment = result.get('environmentId')
        if (not isinstance(thread, str) or not re.fullmatch(r'thr_[a-z0-9]+', thread)
                or result.get('projectId') != target.project_id
                or not isinstance(environment, str) or not re.fullmatch(r'env_[a-z0-9]+', environment)
                or (target.environment_id is not None and environment != target.environment_id)):
            raise ValueError('BB did not confirm the registered target')
        return thread

    def _request_digest(self, project, request_id, claim_token):
        if (not isinstance(project, str) or project not in self.targets
                or not isinstance(claim_token, str) or not HEX_ID.fullmatch(claim_token)
                or not isinstance(request_id, str) or not HEX_ID.fullmatch(request_id)):
            raise ValueError('Invalid development request')
        payload = json.dumps([project, claim_token]).encode()
        return hashlib.sha256(payload).hexdigest()

    async def _start(self, peer, project, claim_token, request_id):
        digest = self._request_digest(project, request_id, claim_token)
        with self.receipts.lock_file(request_id, create=True) as fd:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                return self.receipts.lookup(request_id, digest) or {'state': 'outcome_unknown'}
            return await self._launch(peer, project, claim_token, request_id, digest)

    async def _launch(self, peer, project, claim_token, request_id, digest):
        target = self.targets[project]
        # AIDEV-NOTE: Текст поручения выдаёт broker после старта Codex, даже если BB держал запуск в очереди.
        prompt = CLAIM_PROMPT.format(claim_token=claim_token).encode()
        title = f'🔧 Hermes {project} {request_id[:16]}'
        existing = self.receipts.reserve(request_id, digest)
        if existing is not None:
            return existing
        try:
            try:
                await self._verify_target(target)
            except (OSError, ValueError) as exc:
                LOG.warning('BB target unavailable for development project %s', project)
                raise RpcError(-32001, 'BB target unavailable') from exc
            try:
                approval = await peer.call('development.recheck', {'project': project, 'requestId': request_id},
                                           timeout=AUTHORIZATION_TIMEOUT)
            except RpcError as exc:
                if exc.code == -32003:
                    raise PermissionError('Development authorization denied') from exc
                raise RpcError(-32001, 'Development authorization unavailable') from exc
            except (ConnectionError, TimeoutError) as exc:
                raise RpcError(-32001, 'Development authorization unavailable') from exc
            if (not isinstance(approval, dict) or set(approval) != {'allowed'}
                    or approval['allowed'] is not True or peer.closed):
                raise PermissionError('Development authorization unavailable')
        except (RpcError, PermissionError, asyncio.CancelledError):
            self.receipts.release(request_id)
            raise

        # AIDEV-NOTE: После передачи BB любой сбой оставляет квитанцию с неизвестным исходом.
        # При обрыве сокета уже начатый вызов продолжает работу и сохраняет результат.
        try:
            thread = await self._spawn(target, prompt, title)
            self.receipts.started(request_id, thread)
        except (OSError, ValueError, sqlite3.Error):
            LOG.warning('BB launch outcome unknown for development project %s', project)
            return {'state': 'outcome_unknown'}
        return {'state': 'started', 'threadId': thread}

    async def _status(self, project, request_id, claim_token):
        digest = self._request_digest(project, request_id, claim_token)
        receipt = self.receipts.lookup(request_id, digest)
        if receipt is None:
            return {'state': 'outcome_unknown'}
        if receipt['state'] == 'started':
            return receipt
        with self.receipts.lock_file(request_id) as fd:
            if fd is not None:
                try:
                    fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
                except BlockingIOError:
                    await _wait_for_launch(fd)
                return self.receipts.lookup(request_id, digest) or {'state': 'outcome_unknown'}
        return receipt

    async def connection(self, reader, writer, *, broker_uid=0):
        """Принять JSON-RPC только от доверенного UID и дождаться сохранения запущенных операций."""
        if peer_uid(writer) != broker_uid:
            writer.close()
            await writer.wait_closed()
            return
        pending = set()

        def finished(operation):
            pending.discard(operation)
            if not operation.cancelled():
                operation.exception()

        async def start(project, requestId, claimToken):
            operation = asyncio.create_task(self._start(peer, project, claimToken, requestId))
            pending.add(operation)
            operation.add_done_callback(finished)
            return await asyncio.shield(operation)

        async def status(project, requestId, claimToken):
            return await self._status(project, requestId, claimToken)

        peer = Peer(reader, writer, {'development.start': start, 'development.status': status})
        try:
            await peer.run()
        except ConnectionError:
            pass
        finally:
            await asyncio.gather(*pending, return_exceptions=True)


async def _serve(socket_fd, bb_path, receipt_path, targets):
    with socket.socket(fileno=socket_fd) as connected:
        if connected.family != socket.AF_UNIX or connected.type != socket.SOCK_STREAM:
            raise PermissionError('Connected UNIX socket required')
        reader, writer = await asyncio.open_unix_connection(sock=connected, limit=MAX_FRAME + 1)
        if peer_uid(writer) != 0:
            writer.close()
            await writer.wait_closed()
            return
        receipts = Receipts(receipt_path)
        try:
            await DevelopmentRunner(bb_path, receipts, targets).connection(reader, writer)
        finally:
            receipts.db.close()


def main():
    """Запустить непривилегированного исполнителя для одного подключения systemd."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--bb', required=True, type=Path)
    parser.add_argument('--receipts', required=True, type=Path)
    parser.add_argument('--targets', required=True, type=Path)
    args = parser.parse_args()
    if os.getuid() == 0 or os.geteuid() == 0:
        raise SystemExit('Development runner requires a non-root account')
    if not args.bb.is_absolute() or not args.bb.is_file() or not os.access(args.bb, os.X_OK):
        raise SystemExit('Absolute executable BB CLI path required')
    os.umask(0o077)
    try:
        targets = _load_targets(args.targets)
        asyncio.run(_serve(0, args.bb, args.receipts, targets))
    except (OSError, ValueError, sqlite3.Error):
        raise SystemExit('Development runner configuration, socket or receipt storage unavailable') from None


if __name__ == '__main__':
    main()
