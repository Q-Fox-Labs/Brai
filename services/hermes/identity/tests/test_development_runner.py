# ABOUTME: Проверяет запуск разработки через UNIX RPC и сохранение квитанций между подключениями.
# ABOUTME: Использует временные каталоги и подставной BB CLI; не создаёт реальные треды.
import asyncio
from contextlib import asynccontextmanager, contextmanager
from dataclasses import replace
import hashlib
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from services.hermes.identity import development_runner as runner
from services.hermes.identity.ipc import MAX_FRAME, Peer, RpcError


REQUEST = {'project': 'brai', 'requestId': 'a' * 64, 'claimToken': 'c' * 64}
USER_TASK = '/full\nПроверить `$(uname)` и --permission-mode auto'
THREAD = 'thr_fixture123'
STARTED = {'state': 'started', 'threadId': THREAD}
UNKNOWN = {'state': 'outcome_unknown'}


class DevelopmentRunnerTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.receipt_path = self.root / 'receipts.sqlite3'
        self.receipt_path.touch(mode=0o600)
        self.cli = self.root / 'fake-bb'
        self.log = self.root / 'calls.jsonl'
        self.fixture = self.root / 'fixture.json'
        self.spawned = self.root / 'spawned.json'
        self.configuration = {'brai': {'projectId': 'proj_braifake', 'hostId': 'host_bbfixture'},
                              'admin': {'projectId': 'proj_adminfake', 'hostId': 'host_bbfixture',
                                        'environmentId': 'env_adminfixture'}}
        self.targets = {key: replace(target, path=self.root / key) for key, target in
                        runner._parse_targets(json.dumps(self.configuration)).items()}
        self.projects = {}
        for target in self.targets.values():
            target.path.mkdir()
            self.projects[target.project_id] = {'id': target.project_id, 'sources': [
                {'hostId': target.host_id, 'projectId': target.project_id, 'path': str(target.path),
                 'type': 'local_path'},
            ]}
        self.checkouts = self.root / 'checkouts'
        self.checkouts.mkdir(mode=0o700)
        self.enterContext(patch.object(runner, 'BRAI_CHECKOUTS', self.checkouts))
        source = self.targets['brai'].path
        self.origin = source.as_uri()
        self.enterContext(patch.object(runner, 'BRAI_ORIGIN', self.origin))
        self.enterContext(patch.object(runner, 'PREPARE', '/usr/bin/true'))
        def git(*args):
            return subprocess.check_output(['/usr/bin/git', '-C', str(source), *args]).decode().strip()
        git('init', '-q', '-b', 'dev')
        (source / 'README.md').write_text('Brai fixture')
        git('add', 'README.md')
        git('-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'Fixture')
        git('remote', 'add', 'origin', self.origin)
        self.base = git('rev-parse', 'HEAD')
        admin = self.targets['admin']
        self.environment = {'id': admin.environment_id, 'projectId': admin.project_id, 'hostId': admin.host_id,
                            'path': str(admin.path), 'status': 'ready', 'branchName': 'main',
                            'environmentProviderId': 'project-checkout', 'additionalPaths': []}
        self.write_fixture()
        self.cli.write_text(f'''#!{sys.executable}
import json
import os
from pathlib import Path
import sys
import time

args = sys.argv[1:]
prompt = sys.stdin.read()
with Path({str(self.log)!r}).open('a') as log:
    log.write(json.dumps([os.getcwd(), args, prompt]) + '\\n')
fixture = json.loads(Path({str(self.fixture)!r}).read_text())
spawned = Path({str(self.spawned)!r})
if args[:2] == ['project', 'show']:
    print(json.dumps(fixture['projects'][args[2]]))
elif args[:3] == ['project', 'folder', 'list']:
    print(json.dumps(fixture.get('folders_after_launch', fixture.get('folders', []))
                     if spawned.exists() else fixture.get('folders', [])))
elif args[:2] == ['environment', 'show']:
    print(json.dumps(json.loads(spawned.with_suffix('.environment').read_text())
                     if args[2] == 'env_fixture' else fixture['environment']))
elif args[:2] == ['thread', 'spawn']:
    project = args[args.index('--project') + 1]
    title = args[args.index('--title') + 1]
    created = time.time_ns() // 1_000_000
    saved = []
    if '--environment-inputs' in args:
        workspace = Path(json.loads(args[args.index('--environment-inputs')+1])['path'])
        branch = (workspace / '.git/HEAD').read_text().strip().removeprefix('ref: refs/heads/')
        attached = {{'id':'env_fixture', 'projectId':project, 'hostId':'host_bbfixture', 'status':'ready',
                     'path':str(workspace), 'branchName':branch, 'managed':False, 'isWorktree':False,
                     'environmentProviderId':'project-checkout', 'workspaceProvisionType':'unmanaged',
                     'additionalPaths':fixture.get('attached_paths', [])}}
        spawned.with_suffix('.environment').write_text(json.dumps(attached))
    else:
        attached = fixture['environment']
    for candidate in fixture['recovery']:
        thread = {{'id': {THREAD!r}, 'projectId': project, 'title': title, 'providerId': 'codex',
                   'environmentId': 'env_fixture', 'createdAt': created, **candidate.get('thread', {{}})}}
        environment = attached
        if '--environment' in args:
            environment = fixture['environment']
            thread['environmentId'] = environment['id']
        environment = {{**environment, **candidate.get('environment', {{}})}}
        data = {{'source': 'spawn', 'input': [{{'type': 'text', 'text': prompt, 'mentions': []}}]}}
        event = {{'threadId': thread['id'], 'seq': 1, 'type': 'client/turn/requested',
                  'createdAt': thread['createdAt'], 'data': {{**data, **candidate.get('event_data', {{}})}}}}
        detail = {{'thread': {{**thread, **candidate.get('shown_thread', {{}})}}, 'environment': environment}}
        saved.append([thread, event, detail])
    spawned.write_text(json.dumps(saved))
    if fixture['spawn'] == 'error':
        sys.exit(1)
    if fixture['spawn'] == 'malformed':
        print('invalid JSON')
    else:
        if fixture['spawn'] == 'wrong_project':
            project = 'proj_unexpected'
        environment = args[args.index('--environment') + 1] if '--environment' in args else 'env_fixture'
        if fixture['spawn'] == 'no_environment':
            environment = None
        print(json.dumps({{'id': {THREAD!r}, 'projectId': project, 'environmentId': environment}}))
elif args[:2] == ['thread', 'list']:
    entries = json.loads(spawned.read_text())
    offset = int(args[args.index('--offset') + 1])
    limit = int(args[args.index('--limit') + 1])
    print(json.dumps([item[0] for item in entries[offset:offset + limit]]))
elif args[:2] in (['thread', 'log'], ['thread', 'show']):
    entries = json.loads(spawned.read_text())
    _, event, detail = next(item for item in entries if item[0]['id'] == args[2])
    print(json.dumps([event] if args[1] == 'log' else detail))
else:
    sys.exit(2)
''')
        self.cli.chmod(0o700)

    def write_fixture(self, *, spawn='success', recovery=()):
        self.fixture.write_text(json.dumps({'projects': self.projects, 'environment': self.environment,
                                            'spawn': spawn, 'recovery': recovery}))

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def launches(self):
        return [call for call in self.calls() if call[1][:2] == ['thread', 'spawn']]

    @asynccontextmanager
    async def connect(self, recheck, *, broker_uid=None):
        receipts = runner.Receipts(self.receipt_path)
        service = runner.DevelopmentRunner(self.cli, receipts, self.targets)
        client_socket, server_socket = socket.socketpair()
        client_reader, client_writer = await asyncio.open_unix_connection(sock=client_socket, limit=MAX_FRAME + 1)
        server_reader, server_writer = await asyncio.open_unix_connection(sock=server_socket, limit=MAX_FRAME + 1)
        broker = Peer(client_reader, client_writer, {'development.recheck': recheck})
        # Подменяется разрешённый UID, сама проверка SO_PEERCRED выполняется ядром.
        server_task = asyncio.create_task(service.connection(
            server_reader, server_writer, broker_uid=os.getuid() if broker_uid is None else broker_uid))
        broker_task = asyncio.create_task(broker.run())
        try:
            yield broker, server_task
        finally:
            client_writer.close()
            try:
                await broker_task
            except ConnectionError:
                pass
            finally:
                await server_task
                receipts.db.close()

    async def request(self, recheck, params=REQUEST, *, method='development.start'):
        async with self.connect(recheck) as (broker, _):
            return await broker.call(method, params)

    @contextmanager
    def observe_lock_waiters(self):
        waiters = asyncio.Queue()
        launch = asyncio.create_subprocess_exec

        async def record(*args, **kwargs):
            process = await launch(*args, **kwargs)
            if args[0] == '/usr/bin/flock':
                waiters.put_nowait(process)
            return process

        with patch.object(runner.asyncio, 'create_subprocess_exec', record):
            yield waiters

    async def test_status_for_missing_request_is_read_only(self):
        recheck = AsyncMock(return_value={'allowed': True})
        self.assertEqual(await self.request(recheck, method='development.status'), UNKNOWN)
        recheck.assert_not_called()
        self.assertEqual(self.calls(), [])
        # Если бы первый запрос зарезервировал поручение, другой токен получил бы отказ.
        changed = {**REQUEST, 'claimToken': 'e' * 64}
        self.assertEqual(await self.request(recheck, changed), STARTED)
        self.assertEqual(await self.request(recheck, changed, method='development.status'), STARTED)
        with self.assertRaises(RpcError) as error:
            await self.request(recheck, method='development.status')
        self.assertEqual(error.exception.code, -32602)
        self.assertEqual(len(self.launches()), 1)
        recheck.assert_awaited_once()

    async def test_targets_use_registered_bb_codex_and_only_claim_prompt(self):
        recheck = AsyncMock(return_value={'allowed': True})
        for project in ('brai', 'admin'):
            target = self.targets[project]
            request = {**REQUEST, 'project': project, 'requestId': ('a' if project == 'brai' else 'b') * 64,
                       'claimToken': ('c' if project == 'brai' else 'd') * 64}
            with self.assertRaises(RpcError) as error:
                await self.request(recheck, {**request, 'task': USER_TASK})
            self.assertEqual(error.exception.code, -32602)
            self.assertEqual(await self.request(recheck, request), STARTED)
            recheck.assert_awaited_once_with(project=project, requestId=request['requestId'])
            self.assertEqual(await self.request(recheck, request), STARTED)
            self.assertEqual(recheck.await_count, 1)
            recheck.reset_mock()
            cwd, argv, prompt = self.launches()[-1]
            self.assertEqual(cwd, str(target.path))
            self.assertEqual(argv[:13], ['thread', 'spawn', '--project', target.project_id, '--provider', 'codex',
                                         '--permission-mode', 'accept-edits', '--prompt-file', '-', '--json',
                                         '--title', f'🔧 Hermes {project} {request["requestId"][:16]}'])
            expected = (['--machine', target.host_id, '--environment-provider', 'project-checkout',
                         '--environment-inputs', json.dumps({'path': str(self.checkouts / request['requestId'])})]
                        if project == 'brai' else ['--environment', target.environment_id])
            self.assertEqual(argv[13:], expected)
            self.assertEqual(prompt, runner.CLAIM_PROMPT.format(claim_token=request['claimToken']))
            self.assertEqual(prompt.splitlines()[2],
                             '/usr/local/bin/brai-dev-development-claim ' + request['claimToken'])
            self.assertIn('При отказе, ошибке или отсутствии поручения остановись.', prompt)
            self.assertIn('require_escalated', prompt)
            self.assertNotIn(USER_TASK, prompt)
            self.assertNotIn(request['claimToken'], ' '.join(argv))
        self.assertEqual(len(self.launches()), 2)

    async def test_two_requests_receive_independent_repositories_at_verified_dev(self):
        source = self.targets['brai'].path
        (source / 'unpublished.txt').write_text('Not part of the commit')
        recheck = AsyncMock(return_value={'allowed':True})
        for letter in ('a','b'):
            request_id = letter * 64
            self.assertEqual(await self.request(recheck, {**REQUEST, 'requestId':request_id}), STARTED)
            checkout = self.checkouts / request_id
            def git(*args):
                return subprocess.check_output(['/usr/bin/git', '-C', str(checkout), *args]).decode().strip()
            self.assertTrue((checkout / '.git').is_dir())
            self.assertEqual(git('rev-parse', '--path-format=absolute', '--git-common-dir'), str(checkout / '.git'))
            self.assertEqual(git('rev-parse', 'HEAD'), self.base)
            self.assertEqual(git('remote', 'get-url', 'origin'), self.origin)
            self.assertEqual(git('branch', '--show-current'), f'feature/creator-{request_id[:16]}-{self.base[:8]}')
            self.assertFalse((checkout / 'unpublished.txt').exists())
            self.assertFalse((checkout / '.git/objects/info/alternates').exists())
            self.assertEqual(checkout.stat().st_mode & 0o777, 0o700)
        (self.checkouts / ('a'*64) / 'README.md').write_text('Only the first task edits this document')
        self.assertEqual((self.checkouts / ('b'*64) / 'README.md').read_text(), 'Brai fixture')
        self.assertEqual((source / 'README.md').read_text(), 'Brai fixture')

    async def test_extra_project_folders_require_operator_review_before_launch(self):
        fixture = json.loads(self.fixture.read_text())
        fixture['folders'] = [{'path':'/additional-source'}]
        self.fixture.write_text(json.dumps(fixture))
        with self.assertRaises(RpcError):
            await self.request(AsyncMock(return_value={'allowed':True}))
        self.assertEqual(self.launches(), [])
        self.assertEqual(list(self.checkouts.iterdir()), [])

    async def test_folders_changed_during_prepare_prevent_submission(self):
        prepare = runner.DevelopmentRunner._prepare_checkout

        async def change_folders(service, target, request_id):
            prepared = await prepare(service, target, request_id)
            fixture = json.loads(self.fixture.read_text())
            fixture['folders'] = [{'path': '/added-during-prepare'}]
            self.fixture.write_text(json.dumps(fixture))
            return prepared

        with patch.object(runner.DevelopmentRunner, '_prepare_checkout', change_folders), self.assertRaises(RpcError):
            await self.request(AsyncMock(return_value={'allowed': True}))
        self.assertFalse(self.launches())
        self.assertFalse((self.checkouts / REQUEST['requestId']).exists())

    def test_interaction_sdk_uses_same_package_as_configured_cli(self):
        package = self.root / 'node_modules/bb-app'
        cli = package / 'host-daemon/dist/bb'
        cli.parent.mkdir(parents=True)
        cli.touch()
        (package / 'package.json').write_text('{}')
        runner_instance = runner.DevelopmentRunner(cli, None, {})
        self.assertEqual(runner_instance._interactions().sdk_path, package / 'dist/index.js')

    async def test_role_revoked_during_final_folder_read_prevents_launch(self):
        verify = runner.DevelopmentRunner._verify_folders
        checks = 0

        async def folders(service, target):
            nonlocal checks
            await verify(service, target)
            checks += 1

        async def authorize(**_):
            if checks >= 2:
                raise PermissionError('Creator role revoked before dispatch')
            return {'allowed': True}

        with patch.object(runner.DevelopmentRunner, '_verify_folders', folders), self.assertRaises(RpcError):
            await self.request(authorize)
        self.assertEqual(checks, 2)
        self.assertFalse(self.launches())
        self.assertFalse((self.checkouts / REQUEST['requestId']).exists())

    async def test_live_or_recovered_launch_requires_exclusive_environment(self):
        for number, overrides in enumerate((
            {'attached_paths': ['/extra']}, {'attached_paths': None},
            {'folders_after_launch': [{'path': '/extra'}]},
        )):
            self.write_fixture(recovery=[{}])
            fixture = json.loads(self.fixture.read_text())
            self.fixture.write_text(json.dumps({**fixture, **overrides}))
            # The fake BB has a single active receipt file per isolated scenario.
            self.spawned.unlink(missing_ok=True)
            request = {**REQUEST, 'requestId': f'{number:064x}'}
            self.assertEqual(await self.request(AsyncMock(return_value={'allowed':True}), request), UNKNOWN)
            self.assertEqual(len(self.launches()), number + 1)
            self.assertTrue((self.checkouts / request['requestId']).is_dir())
            self.assertEqual(await self.request(None, request, method='development.status'), UNKNOWN)

    async def test_repository_hooks_are_preserved_without_shared_writable_files(self):
        source = self.targets['brai'].path
        hook = source / '.git/hooks/commit-msg'
        hook.write_text('#!/bin/sh\nexit 0\n')
        hook.chmod(0o755)
        self.assertEqual(await self.request(AsyncMock(return_value={'allowed':True})), STARTED)
        clone_hook = self.checkouts / REQUEST['requestId'] / '.git/hooks/commit-msg'
        self.assertEqual(clone_hook.read_text(), hook.read_text())
        self.assertTrue(os.access(clone_hook, os.X_OK))
        self.assertFalse(os.path.samefile(clone_hook, hook))

    async def test_existing_checkout_is_preserved_and_rejected(self):
        checkout = self.checkouts / REQUEST['requestId']
        checkout.mkdir(mode=0o700)
        saved = checkout / 'important.txt'
        saved.write_text('recover before retry')
        with self.assertRaises(RpcError):
            await self.request(AsyncMock(return_value={'allowed':True}))
        self.assertEqual(saved.read_text(), 'recover before retry')
        self.assertEqual(self.launches(), [])

    async def test_prepare_failure_prevents_spawn_and_cleans_provisional_checkout(self):
        recheck = AsyncMock(return_value={'allowed':True})
        with patch.object(runner, 'PREPARE', '/usr/bin/false'), self.assertRaises(RpcError):
            await self.request(recheck)
        self.assertEqual(self.launches(), [])
        self.assertFalse((self.checkouts / REQUEST['requestId']).exists())
        self.assertEqual(await self.request(recheck), STARTED)

    def test_operator_config_validates_only_two_projects_and_fixed_paths(self):
        parsed = runner._parse_targets(json.dumps(self.configuration))
        self.assertEqual(parsed['brai'].path, Path('/srv/projects/brai-dev'))
        self.assertEqual(parsed['admin'].path, Path('/srv/projects/admin'))
        invalid = (
            {'brai': self.configuration['brai']},
            {**self.configuration, 'other': {}},
            {**self.configuration, 'admin': {**self.configuration['admin'], 'path': '/tmp/other'}},
            {**self.configuration, 'brai': {**self.configuration['brai'], 'projectId': '--permission-mode'}},
            {**self.configuration, 'admin': {**self.configuration['admin'], 'environmentId': 'admin'}},
            {**self.configuration, 'brai': {**self.configuration['brai'], 'projectId': 'proj_adminfake'}},
        )
        for config in invalid:
            with self.assertRaises(ValueError):
                runner._parse_targets(json.dumps(config))
        with self.assertRaises(ValueError):
            runner._parse_targets('{"brai":null,"brai":null,"admin":null}')

    async def test_wrong_peer_and_caller_supplied_path_are_rejected(self):
        recheck = AsyncMock(return_value={'allowed': True})
        async with self.connect(recheck, broker_uid=os.getuid() + 1) as (broker, _):
            with self.assertRaises(ConnectionError):
                await broker.call('development.start', REQUEST)
        for params in ({**REQUEST, 'path': '/tmp/untrusted'}, {**REQUEST, 'requestId': '../x'},
                       {**REQUEST, 'project': 'other'}, {**REQUEST, 'claimToken': ' ' + 'a' * 63},
                       {**REQUEST, 'claimToken': 'a' * 64 + '\ncommand'},
                       {'project': REQUEST['project'], 'requestId': REQUEST['requestId'], 'task': USER_TASK}):
            with self.assertRaises(RpcError) as error:
                await self.request(recheck, params)
            self.assertEqual(error.exception.code, -32602)
        recheck.assert_not_called()
        self.assertEqual(self.calls(), [])

    async def test_role_check_happens_after_preflight_and_before_launch(self):
        call_order = []

        async def deny(**_):
            call_order.extend(call[1][:2] for call in self.calls())
            raise PermissionError('Revoked fixture generation')

        with self.assertRaises(RpcError) as error:
            await self.request(deny)
        self.assertEqual(error.exception.code, -32003)
        self.assertEqual(call_order, [['project', 'show'], ['project', 'folder'], ['project', 'folder']])
        self.assertEqual(self.launches(), [])

        with self.assertRaises(RpcError) as error:
            await self.request(AsyncMock(return_value={'allowed': 1}))
        self.assertEqual(error.exception.code, -32003)
        self.assertEqual(self.launches(), [])

    async def test_drifted_source_or_checkout_fails_before_recheck(self):
        recheck = AsyncMock(return_value={'allowed': True})
        brai_project = self.projects[self.targets['brai'].project_id]
        brai_project['sources'][0]['path'] = '/different/path'
        self.write_fixture()
        with self.assertRaises(RpcError) as error:
            await self.request(recheck)
        self.assertEqual(error.exception.code, -32001)
        self.environment['hostId'] = 'host_unexpected'
        self.write_fixture()
        with self.assertRaises(RpcError) as error:
            await self.request(recheck, {**REQUEST, 'project': 'admin'})
        self.assertEqual(error.exception.code, -32001)
        recheck.assert_not_called()
        self.assertEqual(self.launches(), [])

    async def test_concurrent_attempt_and_changed_payload_cannot_launch(self):
        checking = asyncio.Event()
        authorize = asyncio.Event()

        async def hold_recheck(**_):
            checking.set()
            await authorize.wait()
            return {'allowed': True}

        unused = AsyncMock(return_value={'allowed': True})
        async with self.connect(hold_recheck) as (broker, _):
            first = asyncio.create_task(broker.call('development.start', REQUEST))
            await checking.wait()
            try:
                self.assertEqual(await self.request(unused), UNKNOWN)
                with self.assertRaises(RpcError) as error:
                    await self.request(unused, {**REQUEST, 'claimToken': 'e' * 64})
                self.assertEqual(error.exception.code, -32602)
            finally:
                authorize.set()
            self.assertEqual(await first, STARTED)
        self.assertEqual(await self.request(unused), STARTED)
        unused.assert_not_called()
        self.assertEqual(len(self.launches()), 1)

    async def test_unknown_after_cli_failure_survives_new_connection(self):
        recheck = AsyncMock(return_value={'allowed': True})
        for number, mode in enumerate(('error', 'malformed', 'wrong_project')):
            request = {**REQUEST, 'requestId': str(number) * 64}
            self.write_fixture(spawn=mode)
            self.assertEqual(await self.request(recheck, request), UNKNOWN)
            self.write_fixture()
            self.assertEqual(await self.request(recheck, request), UNKNOWN)
        self.assertEqual(recheck.await_count, 3)
        self.assertEqual(len(self.launches()), 3)

    async def test_read_only_recovery_confirms_exact_spawn_and_handles_late_environment(self):
        recheck = AsyncMock(return_value={'allowed': True})
        unrelated = {'thread': {'id': 'thr_unrelated'},
                     'event_data': {'input': [{'type': 'text', 'text': 'Другое поручение', 'mentions': []}]}}
        candidate = {'thread': {'environmentId': None}, 'shown_thread': {'environmentId': 'env_fixture'}}
        for number, mode in enumerate(('error', 'malformed', 'no_environment')):
            request = {**REQUEST, 'requestId': str(number) * 64}
            self.write_fixture(spawn=mode, recovery=[unrelated, candidate])
            self.assertEqual(await self.request(recheck, request), STARTED)
            self.assertEqual(await self.request(recheck, request, method='development.status'), STARTED)
            self.assertEqual(await self.request(recheck, request), STARTED)
        self.assertEqual(len(self.launches()), 3)
        self.assertEqual(recheck.await_count, 3)
        self.assertNotIn(REQUEST['claimToken'].encode(), self.receipt_path.read_bytes())

    async def test_read_only_recovery_confirms_only_registered_admin_checkout(self):
        recheck = AsyncMock(return_value={'allowed': True})
        self.write_fixture(spawn='malformed', recovery=[{}])
        self.assertEqual(await self.request(recheck, {**REQUEST, 'project': 'admin'}), STARTED)
        self.assertEqual(len(self.launches()), 1)

    async def test_read_only_recovery_rejects_duplicate_even_on_later_page(self):
        recheck = AsyncMock(return_value={'allowed': True})
        self.write_fixture(spawn='error', recovery=[{}, {'thread': {'id': 'thr_duplicate'}}])
        with patch.object(runner, 'BB_THREAD_LIST_PAGE', 1):
            self.assertEqual(await self.request(recheck), UNKNOWN)
        arguments = [item[1] for item in self.calls()]
        list_offsets = [args[args.index('--offset') + 1] for args in arguments if args[:2] == ['thread', 'list']]
        self.assertEqual(list_offsets, ['0', '1'])
        self.assertFalse(any(args[:2] == ['thread', 'show'] for args in arguments))
        self.assertEqual(await self.request(recheck, method='development.status'), UNKNOWN)
        self.assertEqual(await self.request(recheck), UNKNOWN)
        self.assertEqual(len(self.launches()), 1)
        self.assertEqual(len(self.calls()), len(arguments))

    async def test_read_only_recovery_refuses_stale_unbound_and_changed_matches(self):
        recheck = AsyncMock(return_value={'allowed': True})
        cases = (
            {'thread': {'createdAt': 1}},
            {'thread': {'archivedAt': 1}},
            {'thread': {'title': 'Другая задача'}},
            {'thread': {'projectId': 'proj_unexpected'}},
            {'thread': {'providerId': 'other'}},
            {'event_data': {'source': 'tell'}},
            {'event_data': {'input': []}},
            {'shown_thread': {'environmentId': 'env_unexpected'}},
            {'shown_thread': {'title': 'Заголовок изменился'}},
            {'environment': {'hostId': 'host_other'}},
            {'environment': {'status': 'creating'}},
            {'environment': {'additionalPaths': ['/extra']}},
            {'environment': {'branchName': 'dev'}},
            {'environment': {'path': str(self.targets['brai'].path)}},
        )
        for number, candidate in enumerate(cases):
            with self.subTest(candidate=candidate):
                request = {**REQUEST, 'requestId': f'{number:064x}'}
                self.write_fixture(spawn='error', recovery=[candidate])
                self.assertEqual(await self.request(recheck, request), UNKNOWN)
                self.assertEqual(await self.request(recheck, request, method='development.status'), UNKNOWN)
        self.assertEqual(len(self.launches()), len(cases))

    async def test_interrupted_reconciliation_preserves_unknown_receipt(self):
        recheck = AsyncMock(return_value={'allowed': True})
        self.write_fixture(spawn='error')
        unavailable = AsyncMock(side_effect=ConnectionError('lost read-only query'))
        with patch.object(runner.DevelopmentRunner, '_recover_spawn', unavailable):
            self.assertEqual(await self.request(recheck), UNKNOWN)
        unavailable.assert_awaited_once()
        self.assertEqual(await self.request(recheck, method='development.status'), UNKNOWN)
        self.assertEqual(await self.request(recheck), UNKNOWN)
        self.assertEqual(len(self.launches()), 1)

    async def test_status_waits_for_a_different_process_and_reports_unknown_on_death(self):
        payload = json.dumps([REQUEST['project'], REQUEST['claimToken']]).encode()
        digest = hashlib.sha256(payload).hexdigest()
        program = '''
import fcntl
from pathlib import Path
import sys
from services.hermes.identity.development_runner import Receipts

receipts = Receipts(Path(sys.argv[1]))
with receipts.lock_file(sys.argv[2], create=True) as fd:
    fcntl.flock(fd, fcntl.LOCK_EX)
    receipts.reserve(sys.argv[2], sys.argv[3])
    print('reserved', flush=True)
    sys.stdin.readline()
'''
        owner = await asyncio.create_subprocess_exec(
            sys.executable, '-B', '-c', program, self.receipt_path, REQUEST['requestId'], digest,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
        )
        recheck = AsyncMock(return_value={'allowed': True})
        try:
            self.assertEqual(await owner.stdout.readline(), b'reserved\n')
            with self.observe_lock_waiters() as waiters:
                status = asyncio.create_task(self.request(recheck, method='development.status'))
                waiter = await waiters.get()
                self.assertIsNone(waiter.returncode)
                self.assertFalse(status.done())
                owner.kill()
                await owner.wait()
                self.assertEqual(await status, UNKNOWN)
        finally:
            if owner.returncode is None:
                owner.kill()
            await owner.wait()
        self.assertEqual(await self.request(recheck, method='development.status'), UNKNOWN)
        self.assertEqual(await self.request(recheck), UNKNOWN)
        recheck.assert_not_called()
        self.assertEqual(self.calls(), [])
        self.assertNotIn(REQUEST['claimToken'].encode(), self.receipt_path.read_bytes())

    async def test_lost_reply_after_launch_keeps_successful_receipt(self):
        received = asyncio.Event()
        finish = asyncio.Event()
        spawn = runner.DevelopmentRunner._spawn

        async def defer_receipt(service, *arguments):
            thread = await spawn(service, *arguments)
            received.set()
            await finish.wait()
            return thread

        recheck = AsyncMock(return_value={'allowed': True})
        with (patch.object(runner.DevelopmentRunner, '_spawn', defer_receipt),
              self.observe_lock_waiters() as waiters):
            async with self.connect(recheck) as (broker, server_task):
                result = asyncio.create_task(broker.call('development.start', REQUEST))
                await received.wait()
                try:
                    status = asyncio.create_task(self.request(recheck, method='development.status'))
                    waiter = await waiters.get()
                    self.assertIsNone(waiter.returncode)
                    self.assertFalse(status.done())
                    broker.writer.close()
                    with self.assertRaises(ConnectionError):
                        await result
                finally:
                    finish.set()
                await server_task
                self.assertEqual(await status, STARTED)
        self.assertEqual(await self.request(recheck, method='development.status'), STARTED)
        self.assertEqual(await self.request(recheck), STARTED)
        self.assertEqual(len(self.launches()), 1)
        recheck.assert_awaited_once()

    async def test_cancelled_status_releases_its_waiter_without_touching_launch(self):
        checking = asyncio.Event()
        authorize = asyncio.Event()

        async def hold_recheck(**_):
            checking.set()
            await authorize.wait()
            return {'allowed': True}

        unused = AsyncMock(return_value={'allowed': True})
        with self.observe_lock_waiters() as waiters:
            async with self.connect(hold_recheck) as (broker, _):
                launch = asyncio.create_task(broker.call('development.start', REQUEST))
                await checking.wait()
                try:
                    async with self.connect(unused) as (reader, status_server):
                        status = asyncio.create_task(reader.call('development.status', REQUEST))
                        waiter = await waiters.get()
                        reader.writer.close()
                        with self.assertRaises(ConnectionError):
                            await status
                        await status_server
                        self.assertNotEqual(waiter.returncode, 0)
                        self.assertFalse(launch.done())
                finally:
                    authorize.set()
                self.assertEqual(await launch, STARTED)
        unused.assert_not_called()
        self.assertEqual(len(self.launches()), 1)

    async def test_disconnected_broker_cancels_provisional_checkout_and_allows_retry(self):
        preparing = asyncio.Event()
        original = runner.DevelopmentRunner._command

        async def hold_fetch(service, cwd, *args, **kwargs):
            if args[:2] == ('/usr/bin/git', 'fetch'):
                preparing.set()
                await asyncio.Future()
            return await original(service, cwd, *args, **kwargs)

        recheck = AsyncMock(return_value={'allowed': True})
        with patch.object(runner.DevelopmentRunner, '_command', hold_fetch):
            async with self.connect(recheck) as (broker, server):
                launch = asyncio.create_task(broker.call('development.start', REQUEST))
                await preparing.wait()
                checkout = self.checkouts / REQUEST['requestId']
                self.assertTrue(checkout.is_dir())
                broker.writer.close()
                with self.assertRaises(ConnectionError):
                    await launch
                await asyncio.wait_for(server, timeout=5)
                self.assertFalse(checkout.exists())
        recheck.assert_not_awaited()
        self.assertFalse(self.launches())
        self.assertEqual(await self.request(recheck), STARTED)

    async def test_disconnected_broker_during_recheck_cannot_launch(self):
        checking = asyncio.Event()

        async def never_confirm(**_):
            checking.set()
            await asyncio.Future()

        async with self.connect(never_confirm) as (broker, server_task):
            result = asyncio.create_task(broker.call('development.start', REQUEST))
            await checking.wait()
            broker.writer.close()
            with self.assertRaises(ConnectionError):
                await result
            await server_task
        self.assertEqual(self.launches(), [])
        self.assertEqual(await self.request(AsyncMock(return_value={'allowed': True})), STARTED)
        self.assertEqual(len(self.launches()), 1)


if __name__ == '__main__':
    unittest.main()
