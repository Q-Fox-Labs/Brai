# ABOUTME: Запускает поручение Креатора через штатный BB Codex под служебным пользователем.
# ABOUTME: Передаёт Codex только команду получения поручения и сохраняет квитанцию запуска.
"""Systemd socket activation (Accept=yes), подключённый UNIX socket на fd 0.

Вызов development.status принимает те же project, requestId и claimToken, что
development.start, и читает квитанцию. Пока исполнитель держит блокировку
запуска, status ждёт её освобождения и перечитывает квитанцию. После неясного
ответа BB исполнитель один раз сверяет тред по заголовку, исходному запросу
и назначенной среде без повторного spawn. Отсутствующая или оставшаяся после
сбоя запись даёт outcome_unknown.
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
import shutil
import signal
import socket
import sqlite3
import stat
import time
from dataclasses import dataclass, replace

from .ipc import AUTHORIZATION_TIMEOUT, MAX_FRAME, Peer, RpcError, peer_uid


@dataclass(frozen=True)
class Target:
    """Зарегистрированный источник BB и его штатная среда разработки."""

    project_id: str
    host_id: str
    path: Path
    environment_id: str | None = None
    workspace: Path | None = None
    branch: str | None = None


PROJECT_PATHS = {'brai': Path('/srv/projects/brai-dev'), 'admin': Path('/srv/projects/admin')}
BRAI_CHECKOUTS = Path('/var/lib/brai-dev-creator-checkouts')
BRAI_ORIGIN = 'https://github.com/Q-Fox-Labs/Brai.git'
PREPARE = '/usr/local/bin/brai-worktree-prepare'
HEX_ID = re.compile(r'[0-9a-f]{64}')
THREAD_ID = re.compile(r'thr_[a-z0-9]+')
ENVIRONMENT_ID = re.compile(r'env_[a-z0-9]+')
BB_THREAD_LIST_PAGE = 200  # Documented default page size of bb thread list.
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
        self._interaction_port = None
        # AIDEV-NOTE: Контекст интерактивного треда не должен наследоваться CLI.
        self.env = {'HOME': str(Path.home()), 'PATH': os.environ.get('PATH', os.defpath), 'GIT_TERMINAL_PROMPT': '0'}
        if 'BB_DATA_DIR' in os.environ:
            self.env['BB_DATA_DIR'] = os.environ['BB_DATA_DIR']

    async def _command(self, cwd, *arguments, prompt=None):
        process = await asyncio.create_subprocess_exec(
            *arguments, cwd=cwd, env=self.env, start_new_session=True,
            stdin=asyncio.subprocess.DEVNULL if prompt is None else asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        try:
            output, _ = await process.communicate(prompt)
        except asyncio.CancelledError:
            # Git fetch and credential helpers can fork. Stop the whole local command.
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            await process.wait()
            raise
        if process.returncode != 0:
            raise ValueError('Development command failed')
        return output

    async def _bb(self, target, *arguments, prompt=None, response_type=dict):
        output = await self._command(target.path, self.bb_path, *arguments, prompt=prompt)
        reply = json.loads(output)
        if not isinstance(reply, response_type) or isinstance(reply, dict) and reply.get('ok') is False:
            raise ValueError('Invalid BB response')
        return reply

    async def _prepare_checkout(self, target, request_id):
        """Prepare an independent, private Git repository before publishing its path to BB."""
        root = BRAI_CHECKOUTS
        info = root.lstat()
        if (root.resolve(strict=True) != root or not stat.S_ISDIR(info.st_mode)
                or info.st_uid != os.geteuid() or stat.S_IMODE(info.st_mode) != 0o700):
            raise PermissionError('Private checkout directory required')

        origin = await self._command(target.path, '/usr/bin/git', 'remote', 'get-url', 'origin')
        if origin.strip() != BRAI_ORIGIN.encode():
            raise ValueError('Unexpected Brai Git origin')
        destination = root / request_id
        # mkdir is exclusive. A directory left by an interrupted launch requires reconciliation.
        destination.mkdir(mode=0o700)
        try:
            await self._command(destination, '/usr/bin/git', 'init', '--quiet')
            await self._command(destination, '/usr/bin/git', 'remote', 'add', 'origin', BRAI_ORIGIN)
            await self._command(destination, '/usr/bin/git', 'fetch', '--no-tags', 'origin',
                      'refs/heads/dev:refs/remotes/origin/dev')
            base = await self._command(destination, '/usr/bin/git', 'rev-parse', '--verify', 'refs/remotes/origin/dev^{commit}')
            base = base.strip()
            if not re.fullmatch(rb'[0-9a-f]{40}', base):
                raise ValueError('Invalid Brai base commit')
            branch = f'feature/creator-{request_id[:16]}-{base.decode()[:8]}'
            await self._command(destination, '/usr/bin/git', 'checkout', '--quiet', '--no-track', '-b', branch, 'origin/dev')
            await self._command(destination, PREPARE, str(destination))
            await self._command(destination, PREPARE, '--check', str(destination))
            await self._configure_checkout_hooks(target.path, destination)
            return replace(target, workspace=destination, branch=branch)
        except BaseException:
            # BB has never been given this newly created path. There is no user work here.
            shutil.rmtree(destination)
            raise

    async def _configure_checkout_hooks(self, source, destination):
        """Retain the registered repository's hooks without sharing mutable per-repository files."""
        args = ('/usr/bin/git', 'rev-parse', '--path-format=absolute', '--git-path', 'hooks')
        source_hooks = Path(os.fsdecode((await self._command(source, *args)).rstrip(b'\n')))
        dest_hooks = Path(os.fsdecode((await self._command(destination, *args)).rstrip(b'\n')))
        if source_hooks == dest_hooks:
            # A system or operator hook path already applies identically to both repositories.
            return
        if source_hooks != source / '.git/hooks':
            # A repository can use a versioned directory such as .githooks.
            if (source_hooks.resolve(strict=True) != source_hooks or not source_hooks.is_relative_to(source)
                    or source_hooks.is_relative_to(source / '.git')):
                raise ValueError('Unsupported repository-local hooks directory')
            relative = source_hooks.relative_to(source)
            new_hooks = destination / relative
            if new_hooks.resolve(strict=True) != new_hooks or not new_hooks.is_dir():
                raise ValueError('Versioned hooks unavailable in the new checkout')
            await self._command(destination, '/usr/bin/git', 'config', '--local', 'core.hooksPath', str(relative))
            return
        if (source_hooks.resolve() != source_hooks or dest_hooks != destination / '.git/hooks'
                or dest_hooks.resolve() != dest_hooks):
            raise ValueError('Unsupported hooks directory')
        if not source_hooks.exists():
            return
        # Copy symlinks as links, never dereference them. Reject before the copy can be handed to BB.
        shutil.copytree(source_hooks, dest_hooks, dirs_exist_ok=True, symlinks=True,
                        ignore=shutil.ignore_patterns('*.sample'))
        for folder, directories, files in os.walk(dest_hooks):
            for entry in (*directories, *files):
                if (Path(folder) / entry).is_symlink():
                    raise ValueError('External Git hook is not a standalone checkout file')

    async def _verify_target(self, target, request_id=None):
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
            if not self._matches_environment(target, target.environment_id, environment):
                raise ValueError('BB checkout changed')
        else:
            await self._verify_folders(target)
            if request_id is not None:
                return await self._prepare_checkout(target, request_id)
        return target

    async def _verify_folders(self, target):
        folders = await self._bb(target, 'project', 'folder', 'list', target.project_id, '--machine',
                                 target.host_id, '--json', response_type=list)
        if folders:
            raise ValueError('Extra mutable project folders are outside the Brai task checkout')

    async def _confirm_environment(self, target, environment_id):
        environment = await self._bb(target, 'environment', 'show', environment_id, '--json')
        if not self._matches_environment(target, environment_id, environment):
            raise ValueError('BB did not confirm the registered request environment')
        if target.workspace is not None:
            await self._verify_folders(target)

    @staticmethod
    def _matches_environment(target, environment_id, environment):
        expected = {'id': environment_id, 'projectId': target.project_id, 'hostId': target.host_id, 'status': 'ready',
                    'additionalPaths': []}
        if target.environment_id is not None:
            expected.update(path=str(target.path), branchName='main', environmentProviderId='project-checkout')
        else:
            if target.workspace is None or target.branch is None:
                return False
            expected.update(environmentProviderId='project-checkout', path=str(target.workspace),
                            branchName=target.branch, workspaceProvisionType='unmanaged')
            if environment.get('managed') is not False or environment.get('isWorktree') is not False:
                return False
        return (target.environment_id in (None, environment_id)
                and all(environment.get(key) == value for key, value in expected.items()))

    async def _spawn(self, target, prompt, title):
        command = ['thread', 'spawn', '--project', target.project_id, '--provider', 'codex',
                   '--permission-mode', 'accept-edits', '--prompt-file', '-', '--json', '--title', title]
        if target.environment_id is None:
            if target.workspace is None or target.branch is None:
                raise ValueError('Verified Brai checkout required')
            command += ['--machine', target.host_id, '--environment-provider', 'project-checkout',
                        '--environment-inputs', json.dumps({'path': str(target.workspace)})]
        else:
            # BB разрешает указать либо готовую среду, либо хост. Хост среды проверен перед запуском.
            command += ['--environment', target.environment_id]
        result = await self._bb(target, *command, prompt=prompt)
        thread = result.get('id')
        environment = result.get('environmentId')
        if (not isinstance(thread, str) or not THREAD_ID.fullmatch(thread)
                or result.get('projectId') != target.project_id
                or not isinstance(environment, str) or not ENVIRONMENT_ID.fullmatch(environment)
                or (target.environment_id is not None and environment != target.environment_id)):
            raise ValueError('BB did not confirm the registered target')
        await self._confirm_environment(target, environment)
        return thread

    async def _spawn_event(self, target, thread_id, prompt):
        events = await self._bb(target, 'thread', 'log', thread_id, '--limit', '1', '--json', response_type=list)
        if len(events) != 1 or not isinstance(events[0], dict):
            raise ValueError('BB initial event unavailable')
        event = events[0]
        if (event.get('threadId') != thread_id or type(event.get('seq')) is not int or event['seq'] != 1
                or event.get('type') != 'client/turn/requested'):
            raise ValueError('Invalid BB initial event')
        data = event.get('data')
        if not isinstance(data, dict) or data.get('source') != 'spawn' or not isinstance(data.get('input'), list):
            raise ValueError('Invalid BB initial request')
        expected = [{'type': 'text', 'text': prompt, 'mentions': []}]
        return event if data.get('input') == expected else None

    async def _recover_spawn(self, target, prompt, title, not_before):
        """One read-only pass over registered project threads. Persist only a proved match."""
        offset, seen, match = 0, set(), None
        while True:
            rows = await self._bb(target, 'thread', 'list', '--project', target.project_id,
                                  '--include-archived', '--include-hidden', '--limit', str(BB_THREAD_LIST_PAGE),
                                  '--offset', str(offset), '--json', response_type=list)
            if len(rows) > BB_THREAD_LIST_PAGE:
                raise ValueError('Invalid BB thread list page')
            for row in rows:
                if not isinstance(row, dict) or row.get('projectId') != target.project_id:
                    raise ValueError('Invalid BB thread list item')
                thread = row.get('id')
                if not isinstance(thread, str) or not THREAD_ID.fullmatch(thread) or thread in seen:
                    raise ValueError('Unstable BB thread list')
                seen.add(thread)
                if row.get('title') != title:
                    continue
                event = await self._spawn_event(target, thread, prompt)
                if event is None:
                    continue
                if match is not None:
                    raise ValueError('Ambiguous BB launch receipt')
                created, requested = row.get('createdAt'), event.get('createdAt')
                environment = row.get('environmentId')
                if (type(created) is not int or type(requested) is not int
                        or not not_before <= created <= requested <= time.time_ns() // 1_000_000
                        or row.get('providerId') != 'codex' or row.get('parentThreadId') is not None
                        or row.get('archivedAt') is not None or row.get('deletedAt') is not None):
                    raise ValueError('BB launch does not match the current request')
                match = thread, environment, created
            if len(rows) < BB_THREAD_LIST_PAGE:
                break
            offset += len(rows)
        if match is None:
            raise ValueError('BB launch not confirmed')
        thread, listed_environment, created = match
        confirmed = await self._bb(target, 'thread', 'show', thread, '--json')
        current, environment = confirmed.get('thread'), confirmed.get('environment')
        if not isinstance(current, dict) or not isinstance(environment, dict):
            raise ValueError('BB launch thread or environment unavailable')
        environment_id = current.get('environmentId')
        expected_thread = {'id': thread, 'title': title, 'projectId': target.project_id, 'providerId': 'codex',
                           'createdAt': created, 'parentThreadId': None, 'archivedAt': None, 'deletedAt': None}
        if (any(current.get(key) != value for key, value in expected_thread.items())
                or not isinstance(environment_id, str) or not ENVIRONMENT_ID.fullmatch(environment_id)
                or listed_environment not in (None, environment_id)
                or not self._matches_environment(target, environment_id, environment)):
            raise ValueError('BB launch environment does not match the registered target')
        await self._confirm_environment(target, environment_id)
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
                target = await self._verify_target(target, request_id)
            except (OSError, ValueError) as exc:
                LOG.warning('BB target unavailable for development project %s', project)
                raise RpcError(-32001, 'BB target unavailable') from exc
            if isinstance(target, Target) and target.workspace is not None:
                try:
                    await self._verify_folders(target)
                except (OSError, ValueError) as exc:
                    raise RpcError(-32001, 'BB target unavailable') from exc
            await self._recheck(peer, project, request_id)
        except (RpcError, PermissionError, asyncio.CancelledError):
            if isinstance(target, Target) and target.workspace is not None:
                shutil.rmtree(target.workspace)
            self.receipts.release(request_id)
            raise

        # Передача BB и запись квитанции завершаются под тем же lock даже при обрыве RPC.
        submitted = asyncio.create_task(self._submit(target, prompt, title, project, request_id))
        try:
            return await asyncio.shield(submitted)
        except asyncio.CancelledError:
            await submitted
            raise

    async def _submit(self, target, prompt, title, project, request_id):
        not_before = time.time_ns() // 1_000_000
        try:
            try:
                thread = await self._spawn(target, prompt, title)
            except (OSError, ValueError):
                thread = await self._recover_spawn(target, prompt.decode(), title, not_before)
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

    def _confirmed_target(self, project, request_id, claim_token, thread_id):
        digest = self._request_digest(project, request_id, claim_token)
        receipt = self.receipts.lookup(request_id, digest)
        if receipt != {'state': 'started', 'threadId': thread_id}:
            raise PermissionError('Development interaction requires a confirmed launch')
        return self.targets[project]

    def _interactions(self):
        if self._interaction_port is None:
            from .development_interactions import DevelopmentInteractions

            # Use the SDK from the same installed BB distribution as the runner CLI.
            executable = Path(self.bb_path).resolve(strict=True)
            package = next((parent for parent in executable.parents if parent.name == 'bb-app'
                            and (parent / 'package.json').is_file()), None)
            if package is None:
                raise ValueError('BB CLI must belong to the installed bb-app package')
            self._interaction_port = DevelopmentInteractions(package / 'dist/index.js')
        return self._interaction_port

    async def _recheck(self, peer, project, request_id):
        try:
            approval = await peer.call('development.recheck', {'project': project, 'requestId': request_id},
                                       timeout=AUTHORIZATION_TIMEOUT)
        except RpcError as exc:
            if exc.code == -32003:
                raise PermissionError('Development authorization denied') from exc
            raise RpcError(-32001, 'Development authorization unavailable') from exc
        except (ConnectionError, TimeoutError) as exc:
            raise RpcError(-32001, 'Development authorization unavailable') from exc
        if approval != {'allowed': True} or approval['allowed'] is not True or peer.closed:
            raise PermissionError('Development authorization unavailable')

    async def _pending_interactions(self, peer, project, request_id, claim_token, thread_id):
        target = self._confirmed_target(project, request_id, claim_token, thread_id)

        async def authorize():
            await self._recheck(peer, project, request_id)

        return await self._interactions().watch(thread_id, authorize=authorize, claim_token=claim_token,
                                                expected_prompt=CLAIM_PROMPT.format(claim_token=claim_token),
                                                expected_project_id=target.project_id)

    async def _resolve_interaction(self, peer, project, request_id, claim_token, thread_id, interaction_id, request_hash, decision):
        target = self._confirmed_target(project, request_id, claim_token, thread_id)

        async def authorize():
            await self._recheck(peer, project, request_id)

        return await self._interactions().resolve(thread_id, interaction_id, request_hash, decision,
                                                  authorize=authorize, claim_token=claim_token,
                                                  expected_prompt=CLAIM_PROMPT.format(claim_token=claim_token),
                                                  expected_project_id=target.project_id)

    async def connection(self, reader, writer, *, broker_uid=0):
        """Принять JSON-RPC только от доверенного UID и дождаться сохранения запущенных операций."""
        if peer_uid(writer) != broker_uid:
            writer.close()
            await writer.wait_closed()
            return
        async def start(project, requestId, claimToken):
            return await self._start(peer, project, claimToken, requestId)

        async def status(project, requestId, claimToken):
            return await self._status(project, requestId, claimToken)

        async def interactions(project, requestId, claimToken, threadId):
            return await self._pending_interactions(peer, project, requestId, claimToken, threadId)

        async def resolve(project, requestId, claimToken, threadId, interactionId, requestHash, decision):
            return await self._resolve_interaction(peer, project, requestId, claimToken, threadId, interactionId, requestHash, decision)

        peer = Peer(reader, writer, {'development.start': start, 'development.status': status,
                                    'development.pending': interactions, 'development.resolve': resolve})
        try:
            await peer.run()
        except ConnectionError:
            pass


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
