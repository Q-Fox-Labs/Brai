# ABOUTME: Проверяет штатный MCP и UID-bound RPC личных проектов, приложений и публикации.
# ABOUTME: Подменяет системные сервисы и Auth, сохраняя реальные маршрутизацию и проверки брокера.
import asyncio
import errno
from contextlib import ExitStack, redirect_stderr
import io
import json
from pathlib import Path
import unittest
from unittest.mock import AsyncMock, patch

from services.hermes.identity import broker as identity_broker, project_ports, tool_client


DEV = '/etc/brai-dev/identity/registry.json'
PROD = '/etc/brai/identity/registry.json'
FIRST_UID, OTHER_UID, INGRESS_UID = 10001, 10002, 11001
NAMES = ('personal_project', 'project_application', 'project_publication')
MANAGER_ACTIONS = ('compose.images', 'compose.remove_image', 'compose.load_image', 'compose.start', 'compose.status', 'compose.logs', 'compose.stop', 'compose.remove')
REQUEST_ID = '4a718340-22ef-4ab6-b849-94dac2c25f58'


class ProjectPortsTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.config = {'registryPath': DEV, 'ingressUid': INGRESS_UID, 'stagingRoot': '/unused/fixtures'}
        self.profiles = {
            FIRST_UID: {'userId': 'owner-a', 'profileId': 'profile-a', 'status': 'active'},
            OTHER_UID: {'userId': 'owner-b', 'profileId': 'profile-b', 'status': 'active'},
        }
        self.auth = {
            uid: {'userId': row['userId'], 'profileId': row['profileId'], 'role': 'user', 'generation': 3}
            for uid, row in self.profiles.items()
        }
        self.control = AsyncMock()
        self.control.call.side_effect = self.control_call
        self.broker = identity_broker.Broker(self.config, self.control)
        self.broker.profiles = lambda: self.profiles
        self.services = {}
        self.installed = set(NAMES)
        patches = ExitStack()
        self.addCleanup(patches.close)
        for name in NAMES:
            service = project_ports.backend(name)
            patches.enter_context(patch.object(service, 'enabled', lambda _config, name=name: name in self.installed))
            self.services[name] = patches.enter_context(
                patch.object(service, 'request', AsyncMock(return_value={'state': 'ready'})))

    async def control_call(self, method, params, **_options):
        authority = self.auth[params['uid']]
        if method == 'authorize':
            return dict(authority)
        if method in ('tools.list', 'permissions.bootstrap'):
            state = {key: authority[key] for key in ('role', 'generation') if key in authority}
            return {**state, 'tools': []} if method == 'tools.list' else state
        raise AssertionError(f'Unexpected Control method: {method}')

    async def rpc(self, method, params, *, uid=FIRST_UID):
        frame = {'jsonrpc': '2.0', 'id': 'fixture', 'method': method, 'params': params}
        with redirect_stderr(io.StringIO()):
            return await identity_broker.rpc_request(self.broker, uid, frame)

    async def mcp(self, method, params, *, uid=FIRST_UID):
        # MCP stdio uses a blocking broker client. Keep both actual request handlers
        # and replace only the transport between them in the fixture.
        loop = asyncio.get_running_loop()

        def broker_call(name, arguments, **_options):
            reply = asyncio.run_coroutine_threadsafe(self.rpc(name, arguments, uid=uid), loop).result()
            if 'error' in reply:
                error = ConnectionError('Server rejected the test request')
                error.diagnostic = reply['error'].get('data')
                raise error
            return reply['result']

        request = {'jsonrpc': '2.0', 'id': 'mcp-fixture', 'method': method, 'params': params}
        with patch.object(tool_client, 'broker_call', broker_call):
            return await asyncio.to_thread(tool_client._one, request)

    async def test_old_or_replaced_turn_cannot_use_fresh_authority(self):
        self.profiles[FIRST_UID].update(generation=3, role='user', telegramId='41')
        self.auth[FIRST_UID].update(generation=4, appliedGeneration=3)
        self.broker.turns[FIRST_UID] = {'telegramId':'42', 'storageBinding':('owner-a','profile-a','user',3,3)}
        params = {'action':'create','project':'demo'}
        service = self.services['personal_project']
        self.assertIn('error', await self.rpc('projects.execute',params))
        service.assert_not_awaited()
        turn = {'telegramId':'41','storageBinding':('owner-a','profile-a','user',4,3)}
        self.broker.turns[FIRST_UID] = turn
        self.assertIn('result', await self.rpc('projects.execute',params))
        async def replace(*args):
            self.broker.turns[FIRST_UID] = dict(turn)
            return {'state':'ready'}
        service.side_effect = replace
        self.assertIn('error', await self.rpc('projects.execute',params))

    async def test_catalog_agrees_with_native_permissions_and_role_specific_schema(self):
        for instance, role, installed in (
                (DEV, 'guest', NAMES), (DEV, 'user', NAMES), (DEV, 'admin', NAMES),
                (DEV, 'creator', NAMES), (DEV, 'user', ('personal_project',)), (PROD, 'creator', NAMES)):
            with self.subTest(instance=instance, role=role, installed=installed):
                self.config['registryPath'] = instance
                self.auth[FIRST_UID]['role'] = role
                self.installed = set(installed)
                expected = self.installed if instance == DEV and role != 'guest' else set()
                reply = await self.mcp('tools/list', None)
                tools = {tool['name']: tool['inputSchema'] for tool in reply['result']['tools']
                         if tool['name'] in NAMES}
                self.assertEqual(set(tools), expected)
                for name in NAMES:
                    for method in ('native.catalog', 'native.authorize'):
                        native = await self.rpc(method, {'name': 'mcp__brai__' + name})
                        self.assertIs(native['result']['allowed'], name in expected)
                if 'project_application' in tools:
                    properties = tools['project_application']['properties']
                    actions = properties['action']['enum']
                    self.assertIn('app.start', actions)
                    if role == 'user':
                        self.assertTrue(set(MANAGER_ACTIONS).isdisjoint(actions))
                        self.assertTrue({'manifest', 'webService', 'deleteVolumes', 'archive', 'image'}.isdisjoint(properties))
                    else:
                        self.assertTrue(set(MANAGER_ACTIONS) <= set(actions))

    async def test_mcp_dispatches_each_project_port_for_the_authenticated_owner(self):
        for role, uid, tool, arguments in (
                ('user', FIRST_UID, 'personal_project', {'action': 'list'}),
                ('user', FIRST_UID, 'personal_project', {'action': 'create', 'project': 'demo'}),
                ('user', OTHER_UID, 'personal_project',
                 {'action': 'run', 'project': 'demo', 'requestId': REQUEST_ID, 'argv': ['printf', 'fixture']}),
                ('admin', FIRST_UID, 'project_application', {'action': 'compose.status', 'project': 'demo'}),
                ('creator', OTHER_UID, 'project_application', {'action': 'compose.stop', 'project': 'demo'}),
                ('user', FIRST_UID, 'project_application', {'action': 'app.logs', 'project': 'demo', 'cursor': '7'}),
                ('user', OTHER_UID, 'project_publication',
                 {'action': 'publish_static', 'project': 'demo', 'source': 'dist'}),
                ('user', FIRST_UID, 'project_publication', {'action': 'publish_app', 'project': 'demo'})):
            with self.subTest(tool=tool, action=arguments['action'], role=role, uid=uid):
                self.auth[uid]['role'] = role
                result = {'state': 'ready', 'action': arguments['action']}
                service = self.services[tool]
                service.return_value = result
                reply = await self.mcp('tools/call', {'name': tool, 'arguments': arguments}, uid=uid)
                profile = {**self.profiles[uid], 'role': role, 'generation': 3}
                service.assert_awaited_with(self.broker, uid, profile, arguments)
                self.assertEqual(reply['result']['structuredContent'], result)
                self.assertEqual(json.loads(reply['result']['content'][0]['text']), result)

    async def test_mcp_keeps_the_request_id_when_execution_outcome_is_unknown(self):
        arguments = {'action': 'run', 'project': 'demo', 'requestId': REQUEST_ID, 'argv': ['printf', 'fixture']}
        execute = self.services['personal_project']
        execute.return_value = {'state': 'outcome_unknown', 'requestId': REQUEST_ID}
        reply = await self.mcp('tools/call', {'name': 'personal_project', 'arguments': arguments})
        self.assertEqual(reply['result']['structuredContent'], execute.return_value)
        self.assertEqual(execute.await_args.args[-1]['requestId'], REQUEST_ID)
        execute.assert_awaited_once()

    async def test_direct_calls_do_not_gain_missing_catalog_permissions(self):
        cases = [
            (DEV, 'guest', True, FIRST_UID, tool, {'action': action, 'project': 'demo'})
            for tool, action in zip(NAMES, ('create', 'app.status', 'status'))
        ]
        cases += [(DEV, 'user', True, FIRST_UID, 'project_application', {'action': action, 'project': 'demo'})
                  for action in MANAGER_ACTIONS]
        cases += [
            (DEV, 'user', False, FIRST_UID, 'personal_project', {'action': 'list'}),
            (PROD, 'creator', True, FIRST_UID, 'project_publication', {'action': 'status', 'project': 'demo'}),
            (DEV, 'creator', True, INGRESS_UID, 'personal_project', {'action': 'list'}),
            (DEV, 'creator', True, 0, 'personal_project', {'action': 'list'}),
        ]
        for instance, role, installed, uid, tool, arguments in cases:
            with self.subTest(instance=instance, role=role, tool=tool, action=arguments['action'], uid=uid):
                self.config['registryPath'] = instance
                self.auth[FIRST_UID]['role'] = role
                self.installed = set(NAMES) if installed else set()
                reply = await self.rpc(project_ports.PORTS[tool], arguments, uid=uid)
                self.assertEqual(reply['error']['data']['reason'], 'FORBIDDEN')
        for service in self.services.values():
            service.assert_not_awaited()

    async def test_disk_exhaustion_distinguishes_the_owner_quota_and_server_disk(self):
        service = self.services['personal_project']
        arguments = {'action': 'create', 'project': 'demo'}
        for number, reason in ((errno.EDQUOT, 'OWNER_QUOTA_EXCEEDED'), (errno.ENOSPC, 'STORAGE_FULL')):
            with self.subTest(reason=reason):
                service.side_effect = OSError(number, 'private path must stay out of RPC')
                reply = await self.rpc('projects.execute', arguments)
                self.assertEqual(reply['error']['data']['reason'], reason)
                reply = await self.mcp('tools/call', {'name': 'personal_project', 'arguments': arguments})
                self.assertNotIn('private path', json.dumps(reply))
                if number == errno.ENOSPC:
                    self.assertIn('диске сервера', reply['error']['message'])
                else:
                    detail = json.loads(reply['result']['content'][0]['text'])
                    self.assertEqual(detail['code'], reason)

    async def test_external_operator_lock_reports_temporary_contention(self):
        self.services['project_application'].side_effect = BlockingIOError('private lock name')
        arguments = {'action': 'app.status', 'project': 'demo'}
        self.assertEqual((await self.rpc('projects.application', arguments))['error']['data']['reason'], 'BUSY')
        reply = await self.mcp('tools/call', {'name': 'project_application', 'arguments': arguments})
        self.assertIn('Другая операция с проектом', reply['error']['message'])
        self.assertNotIn('private lock name', str(reply))

    async def test_app_change_wakes_route_restore_even_if_the_result_is_unknown(self):
        wake = self.broker.project_wake
        service = self.services['project_application']

        async def changed(*_args):
            self.assertFalse(wake.is_set())
            raise TimeoutError()

        service.side_effect = changed
        await self.rpc('projects.application', {'action': 'app.start', 'project': 'demo',
                                                'requestId': REQUEST_ID, 'command': ['serve']})
        self.assertTrue(wake.is_set())
        wake.clear()
        await self.rpc('projects.application', {'action': 'app.status', 'project':'demo'})
        self.assertFalse(wake.is_set())

    async def test_rpc_rejects_an_explicit_owner_or_destination(self):
        for tool, action, field in (
                ('personal_project', 'list', 'owner'),
                ('personal_project', 'create', 'uid'),
                ('project_application', 'app.status', 'upstream'),
                ('project_publication', 'status', 'domain')):
            with self.subTest(tool=tool, field=field):
                args = {'action': action, 'project': 'demo', field: 'fixture'}
                reply = await self.rpc(project_ports.PORTS[tool], args)
                self.assertEqual(reply['error']['code'], -32602)
        for service in self.services.values():
            service.assert_not_awaited()

    async def test_static_only_installation_reconciles_routes_and_excludes_dynamic_publication(self):
        self.installed.discard('project_application')
        listed = await self.mcp('tools/list', {})
        publication = next(t for t in listed['result']['tools'] if t['name'] == 'project_publication')
        self.assertNotIn('publish_app', publication['inputSchema']['properties']['action']['enum'])
        reply = await self.rpc('projects.publication', {'action': 'publish_app', 'project': 'demo'})
        self.assertEqual(reply['error']['data']['reason'], 'FORBIDDEN')
        self.installed.discard('project_publication')
        closed = asyncio.Event()

        async def check_routes(_broker):
            closed.set()
            return {'state': 'ready'}

        with patch.object(project_ports.backend('project_publication'), 'reconcile', check_routes):
            task = asyncio.create_task(project_ports.maintain(self.broker, asyncio.Event(), 2))
            try:
                await asyncio.wait_for(closed.wait(), 2)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_reconciliation_restores_applications_before_restoring_publications(self):
        restored = []
        published = asyncio.Event()

        async def applications(broker):
            self.assertIs(broker, self.broker)
            restored.append('applications')
            return {'state': 'ready'}

        async def publication(broker):
            self.assertIs(broker, self.broker)
            restored.append('publications')
            published.set()
            return {'state': 'ready'}

        wake = asyncio.Event()
        with (patch.object(project_ports.backend('project_application'), 'reconcile', applications),
              patch.object(project_ports.backend('project_publication'), 'reconcile', publication)):
            task = asyncio.create_task(project_ports.maintain(self.broker, wake, retry_interval=2))
            try:
                await published.wait()
                self.assertEqual(restored, ['applications', 'publications'])
                published.clear()
                wake.set()
                await published.wait()
                self.assertEqual(restored, ['applications', 'publications'] * 2)
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_supervision_restores_a_restarted_app_without_republishing_healthy_routes(self):
        ready = asyncio.Event()
        calls = []
        states = iter([{'state':'ready', 'watchRunning':True}, {'state':'ready', 'watchRunning':True},
                       {'state':'ready', 'changed':True}])

        async def application(_broker):
            calls.append('app')
            return next(states)

        async def publication(_broker):
            calls.append('route')
            if calls.count('route') == 2:
                ready.set()
            return {'state':'ready'}

        with (patch.object(project_ports.backend('project_application'), 'reconcile', application),
              patch.object(project_ports.backend('project_publication'), 'reconcile', publication)):
            task = asyncio.create_task(project_ports.maintain(self.broker, asyncio.Event(), .001))
            try:
                await asyncio.wait_for(ready.wait(), 2)
                self.assertEqual(calls, ['app', 'route', 'app', 'app', 'route'])
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_fresh_session_keeps_installed_project_access(self):
        self.profiles[FIRST_UID].update(generation=0, role='user')
        self.auth[FIRST_UID].update(appliedGeneration=0)
        for session in (1, 2):
            self.auth[FIRST_UID]['generation'] = session
            reply = await self.rpc('projects.execute', {'action':'list'})
            self.assertNotIn('error', reply)
            bound = self.services['personal_project'].await_args.args[2]
            self.assertEqual((bound['generation'], bound['appliedGeneration']), (session, 0))
        for invalid in (1, -1, True, None):
            self.auth[FIRST_UID]['appliedGeneration'] = invalid
            reply = await self.rpc('projects.execute', {'action':'list'})
            self.assertIn('error', reply)

    async def test_current_generation_is_required_to_run_and_to_return_project_results(self):
        del self.auth[FIRST_UID]['generation']
        arguments = {'action': 'list'}
        reply = await self.rpc('projects.execute', arguments)
        self.assertEqual(reply['error']['data']['reason'], 'FORBIDDEN')
        service = self.services['personal_project']
        service.assert_not_awaited()
        self.auth[FIRST_UID]['generation'] = 3

        async def generation_changes(*_args):
            self.auth[FIRST_UID]['generation'] = 4
            return {'projects': ['private-fixture']}

        service.side_effect = generation_changes
        reply = await self.mcp('tools/call', {'name': 'personal_project', 'arguments': arguments})
        self.assertIn('error', reply)
        self.assertNotIn('private-fixture', json.dumps(reply))
        service.assert_awaited_once()

    def test_openrpc_and_mcp_define_the_same_project_method_and_fields(self):
        contract_path = Path(identity_broker.__file__).with_name('broker.openrpc.json')
        methods = {item['name']: item for item in json.loads(contract_path.read_text())['methods']}
        for tool, method in project_ports.PORTS.items():
            with self.subTest(tool=tool):
                spec = tool_client.TOOL_POLICY['projectTools'][tool]
                self.assertEqual(spec['rpc'], method)
                schema = spec['inputSchema']
                required, optional = identity_broker.PARAMETERS[method]
                self.assertEqual(set(schema['required']), required)
                self.assertEqual(set(schema['properties']), required | optional)
                self.assertFalse(schema['additionalProperties'])
                self.assertEqual({item['name'] for item in methods[method]['params']}, required | optional)
