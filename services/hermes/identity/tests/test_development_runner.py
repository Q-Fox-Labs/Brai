# ABOUTME: Проверяет запуск разработки через UNIX RPC и сохранение квитанций между подключениями.
# ABOUTME: Использует временные каталоги и подставной BB CLI; не создаёт реальные треды.
import asyncio
from contextlib import asynccontextmanager
from dataclasses import replace
import hashlib
import json
import os
from pathlib import Path
import socket
import sys
import tempfile
import unittest
from unittest.mock import AsyncMock, patch

from services.hermes.identity import development_runner as runner
from services.hermes.identity.ipc import MAX_FRAME, Peer, RpcError


REQUEST = {'project': 'brai', 'task': '/full\nПроверить `$(uname)` и --permission-mode auto', 'requestId': 'a' * 64}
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
        admin = self.targets['admin']
        self.environment = {'id': admin.environment_id, 'projectId': admin.project_id, 'hostId': admin.host_id,
                            'path': str(admin.path), 'status': 'ready', 'branchName': 'main',
                            'environmentProviderId': 'project-checkout'}
        self.write_fixture()
        self.cli.write_text(f'''#!{sys.executable}
import json
import os
from pathlib import Path
import sys

args = sys.argv[1:]
prompt = sys.stdin.read()
with Path({str(self.log)!r}).open('a') as log:
    log.write(json.dumps([os.getcwd(), args, prompt]) + '\\n')
fixture = json.loads(Path({str(self.fixture)!r}).read_text())
if args[:2] == ['project', 'show']:
    print(json.dumps(fixture['projects'][args[2]]))
elif args[:2] == ['environment', 'show']:
    print(json.dumps(fixture['environment']))
elif args[:2] == ['thread', 'spawn']:
    if fixture['spawn'] == 'error':
        sys.exit(1)
    if fixture['spawn'] == 'malformed':
        print('invalid JSON')
    else:
        project = args[args.index('--project') + 1]
        if fixture['spawn'] == 'wrong_project':
            project = 'proj_unexpected'
        environment = args[args.index('--environment') + 1] if '--environment' in args else 'env_fixture'
        print(json.dumps({{'id': {THREAD!r}, 'projectId': project, 'environmentId': environment}}))
else:
    sys.exit(2)
''')
        self.cli.chmod(0o700)

    def write_fixture(self, *, spawn='success'):
        self.fixture.write_text(json.dumps({'projects': self.projects, 'environment': self.environment,
                                            'spawn': spawn}))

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

    async def request(self, recheck, params=REQUEST):
        async with self.connect(recheck) as (broker, _):
            return await broker.call('development.start', params)

    async def test_targets_use_registered_bb_codex_and_user_review(self):
        recheck = AsyncMock(return_value={'allowed': True})
        for project in ('brai', 'admin'):
            target = self.targets[project]
            request = {**REQUEST, 'project': project, 'requestId': ('a' if project == 'brai' else 'b') * 64}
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
            expected = (['--machine', target.host_id, '--new-environment', 'worktree', '--base-branch', 'origin/dev']
                        if project == 'brai' else ['--environment', target.environment_id])
            self.assertEqual(argv[13:], expected)
            self.assertEqual(prompt, runner.PROMPT_HEADER + request['task'])
        self.assertEqual(len(self.launches()), 2)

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
                       {**REQUEST, 'project': 'other'}, {**REQUEST, 'task': '   '}):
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
        self.assertEqual(call_order, [['project', 'show']])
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
                    await self.request(unused, {**REQUEST, 'task': 'Изменённый текст'})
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

    async def test_interrupted_reservation_remains_unknown_across_restart(self):
        receipts = runner.Receipts(self.receipt_path)
        payload = json.dumps([REQUEST['project'], REQUEST['task']], ensure_ascii=False).encode()
        self.assertIsNone(receipts.reserve(REQUEST['requestId'], hashlib.sha256(payload).hexdigest()))
        receipts.db.close()

        recheck = AsyncMock(return_value={'allowed': True})
        self.assertEqual(await self.request(recheck), UNKNOWN)
        recheck.assert_not_called()
        self.assertEqual(self.calls(), [])
        self.assertNotIn(REQUEST['task'].encode(), self.receipt_path.read_bytes())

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
        with patch.object(runner.DevelopmentRunner, '_spawn', defer_receipt):
            async with self.connect(recheck) as (broker, server_task):
                result = asyncio.create_task(broker.call('development.start', REQUEST))
                await received.wait()
                try:
                    broker.writer.close()
                    with self.assertRaises(ConnectionError):
                        await result
                finally:
                    finish.set()
                await server_task
        self.assertEqual(await self.request(recheck), STARTED)
        self.assertEqual(len(self.launches()), 1)
        recheck.assert_awaited_once()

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
