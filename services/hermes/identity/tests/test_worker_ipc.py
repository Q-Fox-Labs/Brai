# ABOUTME: Проверяет двусторонние вызовы и маршруты IPC пользовательского Hermes.
# ABOUTME: Тесты не обращаются к настоящему Telegram и пользовательской памяти.
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity.ipc import Peer, RpcError
from identity.ingress import Bridge
from identity.worker import Worker


class IpcTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = str(Path(self.tmp.name) / 'rpc.sock')
        self.peers = []
        async def accept(reader, writer):
            peer = Peer(reader, writer, {'echo': echo, 'nested': nested})
            self.peers.append(peer)
            await peer.run()
        async def echo(value):
            return value
        async def nested():
            return await self.peers[0].call('echo', {'value': 'nested'})
        self.server = await asyncio.start_unix_server(accept, self.path)
        reader, writer = await asyncio.open_unix_connection(self.path)
        self.client = Peer(reader, writer, {'echo': echo})
        self.client_task = asyncio.create_task(self.client.run())

    async def asyncTearDown(self):
        self.client.writer.close()
        await self.client_task
        self.server.close()
        await self.server.wait_closed()
        self.tmp.cleanup()

    async def test_permission_denial_preserves_safe_code_over_real_duplex(self):
        await self.client.call('echo', {'value':'ready'})
        calls = []
        async def denied():
            calls.append(1)
            raise PermissionError('private-audio-and-token')
        self.peers[0].methods['denied'] = denied
        with self.assertRaises(RpcError) as raised:
            await self.client.call('denied', {})
        self.assertEqual(raised.exception.code, -32003)
        self.assertEqual(str(raised.exception), 'Forbidden')
        self.assertEqual(calls, [1])

    async def test_nested_bidirectional_call(self):
        self.assertEqual(await self.client.call('nested', {}), 'nested')

    async def test_unknown_method_is_error(self):
        with self.assertRaises(RpcError) as error:
            await self.client.call('missing', {})
        self.assertEqual(error.exception.code, -32601)

    async def test_batch_and_notification(self):
        reader, writer = await asyncio.open_unix_connection(self.path)
        writer.write((json.dumps([{'jsonrpc':'2.0','method':'echo','params':{'value':1}}, {'jsonrpc':'2.0','id':'a','method':'echo','params':{'value':2}}])+'\n').encode())
        await writer.drain()
        reply = json.loads(await reader.readline())
        self.assertEqual(reply, [{'jsonrpc':'2.0','id':'a','result':2}])
        writer.close()
        await writer.wait_closed()

    async def test_invalid_json(self):
        reader, writer = await asyncio.open_unix_connection(self.path)
        writer.write(b'{bad\n')
        await writer.drain()
        self.assertEqual(json.loads(await reader.readline())['error']['code'], -32700)
        writer.close()
        await writer.wait_closed()


class BoundaryTest(unittest.IsolatedAsyncioTestCase):
    async def test_operational_start_requires_personal_dialogues_tools_and_instruction(self):
        from unittest.mock import Mock, patch
        import types
        config = types.ModuleType('hermes_cli.config')
        prompt = {'agent': {'system_prompt': 'incomplete'}}
        config.load_config_readonly = lambda: prompt
        registry = types.ModuleType('tools.registry')
        registry.registry = SimpleNamespace(get_entry=Mock(return_value=object()))
        worker = Worker(os.getuid() + 1, 'owner', '123', None)
        with patch.dict(sys.modules, {'hermes_cli.config': config, 'tools.registry': registry}), patch.dict(
                os.environ, {'BRAI_DIALOGUES_REQUIRED': '1', 'BRAI_IDENTITY_MODE': ''}):
            with self.assertRaisesRegex(RpcError, 'instruction unavailable'):
                await worker._operational_ready(None)
            self.assertFalse(worker.operational.is_set())
            prompt['agent']['system_prompt'] = (
                'mcp__brai__dialogues_exchange mcp__brai__dialogues_context_ack context_request_id finish')
            registry.registry.get_entry.side_effect = lambda name: None if name.endswith('context_ack') else object()
            with self.assertRaisesRegex(RpcError, 'Dialogues tool unavailable'):
                await worker._operational_ready(None)
            self.assertFalse(worker.operational.is_set())
            registry.registry.get_entry.side_effect = None
            await worker._operational_ready(None)
            self.assertTrue(worker.operational.is_set())

    async def test_send_rejects_foreign_destination_and_edit(self):
        delivered = []
        async def deliver(owner, action, payload):
            delivered.append(action)
            return {'success': True, 'message_id': 'sent'}
        bridge = Bridge('owner', '123', 999, '/unused', deliver, None)
        bridge.routes.add(('chat', 'thread'))
        with self.assertRaises(RpcError):
            await bridge.send('send', {'chat_id':'other', 'metadata':{'thread_id':'thread'}})
        with self.assertRaises(RpcError):
            await bridge.send('edit_message', {'chat_id':'chat', 'message_id':'foreign', 'metadata':{'thread_id':'thread'}})
        self.assertEqual(delivered, [])
        await bridge.send('send', {'chat_id':'chat', 'metadata':{'thread_id':'thread'}})
        await bridge.send('edit_message', {'chat_id':'chat', 'message_id':'sent', 'metadata':{'thread_id':'thread'}})
        self.assertEqual(delivered, ['send', 'edit_message'])

    async def test_file_requires_artifact(self):
        bridge = Bridge('owner', '123', 999, '/unused', None, None)
        bridge.routes.add(('chat', ''))
        with self.assertRaises(RpcError):
            await bridge.send('send_document', {'chat_id':'chat', 'file_path':'/etc/passwd'})

    async def test_reject_same_uid(self):
        import os
        with self.assertRaises(ValueError):
            Worker(os.getuid(), 'owner', '123', None)

class WorkerLifecycleTest(unittest.IsolatedAsyncioTestCase):
    async def test_dispatch_steer_cancel_and_receipt(self):
        import os
        import types
        from unittest.mock import patch
        from enum import Enum

        class Platform(Enum):
            TELEGRAM = 'telegram'
        class MessageType(Enum):
            TEXT = 'text'
            COMMAND = 'command'
        class Source:
            def __init__(self, user_id):
                self.user_id, self.platform, self.is_bot = user_id, Platform.TELEGRAM, False
                self.chat_id, self.chat_name, self.chat_type = 'x', None, 'dm'
                self.thread_id = None
            @classmethod
            def from_dict(cls, value):
                source = cls(value['user_id'])
                source.chat_id = value['chat_id']
                return source
            def to_dict(self):
                return {'user_id':self.user_id, 'platform':'telegram', 'chat_id':'x'}
        class Event:
            def __init__(self, source, message_type, **kw):
                self.source, self.message_type = source, message_type
                self.__dict__.update(kw)
                self._gateway_accepted = False
        received_actors, received_events = [], []
        class Base:
            def __init__(self, config, platform):
                self.config = config
                self._session_tasks = {}
            async def handle_message(self, event):
                received_actors.append(event.source._brai_actor_id)
                received_events.append(event)
                event._gateway_accepted = True
                if event.text == '/stop':
                    self._session_tasks['key'].cancel()
                elif 'key' not in self._session_tasks:
                    self._session_tasks['key'] = asyncio.create_task(asyncio.Event().wait())
            def _event_session_key(self, event):
                return 'key'
        class Runner:
            def __init__(self):
                self.config = SimpleNamespace(multiplex_profiles=False)
                self.adapters = {}
                self.delivery_router = SimpleNamespace(adapters={})
                self.shutdown = asyncio.Event()
                self.exit_code = None
            async def stop(self):
                self.shutdown.set()
                for adapter in self.adapters.values():
                    tasks = list(adapter._session_tasks.values())
                    for task in tasks:
                        task.cancel()
                    await asyncio.gather(*tasks, return_exceptions=True)
            def _wire_adapter_handlers(self, adapter, **kwargs):
                self.wired = True
            def _publish_primary_adapter(self, platform, adapter):
                self.adapters[platform] = adapter
        async def publish(path):
            return {'artifact_id': 'a'}
        class Rpc:
            closed = False
            async def call(self, method, params):
                return {'success':True, 'message_id':'42'}
        modules = {
            'gateway': types.ModuleType('gateway'),
            'gateway.run': types.ModuleType('gateway.run'),
            'gateway.config': types.ModuleType('gateway.config'),
            'gateway.platforms': types.ModuleType('gateway.platforms'),
            'gateway.platforms.base': types.ModuleType('gateway.platforms.base'),
            'gateway.platforms.event': types.ModuleType('gateway.platforms.event'),
            'gateway.session': types.ModuleType('gateway.session'),
            'plugins.platforms.telegram.adapter': types.ModuleType('plugins.platforms.telegram.adapter'),
        }
        from unittest.mock import AsyncMock, Mock
        discovery = AsyncMock()
        modules['hermes_cli'] = types.ModuleType('hermes_cli')
        modules['hermes_cli.config'] = types.ModuleType('hermes_cli.config')
        modules['hermes_cli.config'].load_config_readonly = lambda: json.loads((Path(os.environ['HERMES_HOME']) / 'config.yaml').read_text())
        modules['gateway.run']._discover_gateway_mcp_tools = discovery
        async def start_gateway(config=None, *, runner_factory, startup_gate, operational_ready):
            runner = runner_factory(config)
            await startup_gate(runner)
            try:
                await discovery(runner.config)
                adapter = runner._instantiate_adapter(Platform.TELEGRAM, None)
                runner._wire_adapter_handlers(adapter)
                await adapter.connect()
                runner._publish_primary_adapter(Platform.TELEGRAM, adapter)
                await operational_ready(runner)
                await runner.shutdown.wait()
                return True
            finally:
                await runner.stop()
        modules['gateway.run'].start_gateway = start_gateway
        async def active_gate(worker, runner):
            await worker.activation.wait()
        modules['tools.approval_conversation'] = types.SimpleNamespace(gateway_input_prepared=AsyncMock(return_value=None), pending_delivery=lambda *_:None)
        modules['tools.registry'] = types.ModuleType('tools.registry')
        entry = Mock(return_value=object())
        modules['tools.registry'].registry = SimpleNamespace(get_entry=entry)
        modules['gateway.run'].GatewayRunner = Runner
        modules['gateway.config'].Platform = Platform
        modules['gateway.config'].PlatformConfig = type('Config', (), {})
        class TelegramAdapter(Base):
            def __init__(self, config):
                super().__init__(config, Platform.TELEGRAM)
            def _mark_connected(self):
                self._running = True
            def _mark_disconnected(self):
                self._running = False
        modules['plugins.platforms.telegram.adapter'].TelegramAdapter = TelegramAdapter
        modules['gateway.platforms.base'].BasePlatformAdapter = Base
        modules['gateway.platforms.base'].SendResult = lambda **kwargs: SimpleNamespace(**kwargs)
        modules['gateway.platforms.event'].MessageEvent = Event
        modules['gateway.platforms.event'].MessageType = MessageType
        modules['gateway.session'].SessionSource = Source
        artifact = '11111111-1111-4111-8111-111111111111'
        modules['brai_files'] = SimpleNamespace(replied_artifacts=lambda event, message_id: [artifact],
                                               reply_mode_for_event=lambda event: None)
        with patch.dict(sys.modules, modules), patch.object(Worker, '_startup_gate', active_gate), patch.dict(
                os.environ, {'BRAI_IDENTITY_MODE': ''}):
            worker = Worker(os.getuid() + 1, 'owner', '123', publish)
            entry.return_value = None
            await worker.start(Rpc())
            self.assertTrue((await worker.health())['ready'])
            discovery.assert_not_awaited()
            with self.assertRaisesRegex(RpcError, 'startup unavailable'):
                await worker.health(require_tools=True)
            self.assertIn('login tool unavailable', str(worker.lifecycle_error))
            source = {'user_id':'123', 'platform':'telegram', 'chat_id':'x', 'brai_actor_id':'456'}
            with self.assertRaisesRegex(RpcError, 'startup unavailable'):
                await worker.dispatch({'source':source, 'text':'hello', 'message_id':'0'}, 'owner')
            self.assertEqual(worker.adapter._session_tasks, {})
            await worker.stop_runtime()
            entry.return_value = object()
            worker = Worker(os.getuid() + 1, 'owner', '123', publish)
            await worker.start(Rpc())
            self.assertTrue((await worker.health(require_tools=True))['operational'])
            self.assertEqual(discovery.await_count, 2)
            entry.assert_called_with('mcp__brai__brai_login')
            started = await worker.dispatch({'source':source, 'text':'hello', 'message_id':'1'}, 'owner')
            self.assertTrue(started['accepted'])
            self.assertEqual(received_actors[-1], '456')
            self.assertTrue((await worker.dispatch({'source':source, 'text':'steer', 'message_id':'2'}, 'owner'))['accepted'])
            reply_source = {**source, 'brai_reply_refs': [artifact]}
            reply = {'source': reply_source, 'text': 'Вопрос', 'message_id': 'reply',
                     'reply_to_message_id': '17', 'reply_to_text': 'Выбранная цитата'}
            self.assertTrue((await worker.dispatch(reply, 'owner'))['accepted'])
            self.assertIn('Выбранная цитата', received_events[-1].reply_to_text)
            self.assertEqual(received_events[-1].reply_to_text.count(artifact), 1)
            self.assertEqual(received_events[-1].source._brai_replied_artifacts, ('reply', (artifact,)))
            external = {'source': {**reply_source, 'brai_reply_external': True, 'brai_reply_has_media': True},
                        'text': 'Вопрос', 'message_id': '19',
                        'reply_to_message_id': '17', 'reply_to_text': 'Выбранная внешняя цитата'}
            self.assertTrue((await worker.dispatch(external, 'owner'))['accepted'])
            self.assertIn('Выбранная внешняя цитата', received_events[-1].reply_to_text)
            self.assertNotIn(artifact, received_events[-1].reply_to_text)
            self.assertEqual(received_events[-1].source._brai_replied_artifacts, ('19', ()))
            later = {'target': '71', 'text': 'Вторая цитата', 'refs': [], 'media': False, 'external': False, 'message': '22', 'input': 'А это?'}
            batched = {'source': {**source, 'brai_batched_reply_contexts': [later]},
                       'text': 'Первое сообщение\nА это?', 'message_id': '21'}
            self.assertTrue((await worker.dispatch(batched, 'owner'))['accepted'])
            self.assertEqual(received_events[-1].reply_to_message_id, '71')
            self.assertIn('Вторая цитата', received_events[-1].reply_to_text)
            self.assertIn('А это?', received_events[-1].reply_to_text)
            self.assertIn(artifact, received_events[-1].reply_to_text)
            self.assertIsNone(received_events[-1].source._brai_replied_artifacts)
            task = worker.adapter._session_tasks['key']
            for text in ['/stop', '/new@bot/anything', '@file:/tmp/x\n/new']:
                ignored = await worker.dispatch({'source': source, 'text': text, 'message_id': 'user-command'}, 'owner')
                self.assertTrue(ignored['accepted'])
                self.assertIsNone(ignored['turn_id'])
                self.assertIs(worker.adapter._session_tasks['key'], task)
                self.assertFalse(task.done())
            avatar = {'source': {**source, 'chat_id': '456', 'brai_reply_has_media': True,
                                 'brai_dialogues_original': 'Давай сделай аватарку для кругляшки из снимка'},
                      'text': 'Сделать аватар из реплая', 'message_id': '24', 'reply_to_message_id': '17'}
            with patch.dict(os.environ, {'BRAI_VOICE_REPLY_EXPERIMENT': '1', 'HERMES_HOME': '/fixture-profile'}):
                before_avatar = len(received_events)
                deferred = await worker.dispatch(avatar, 'owner')
                self.assertEqual(deferred, {'accepted': False, 'turn_id': None})
                self.assertEqual(len(received_events), before_avatar)
                self.assertEqual((await worker.cancel('2', 'owner'))['state'], 'not_running')
                self.assertEqual((await worker.cancel(started['turn_id'], 'owner'))['state'], 'stopped')
                del worker.adapter._session_tasks['key']
                self.assertTrue((await worker.dispatch(avatar, 'owner'))['accepted'])
                self.assertEqual(received_events[-1].source._brai_avatar_action, ('preview', None))
                self.assertIs(received_events[-1]._brai_consent_prepared, True)
                self.assertEqual(received_events[-1].source._brai_replied_artifacts, ('24', (artifact,)))
                stop_video = {'source': {**source, 'chat_id': '456', 'brai_dialogues_original': 'Без кружочков'},
                              'message_id': '25', 'text': 'Без кружочков'}
                self.assertFalse((await worker.dispatch(stop_video, 'owner'))['accepted'])
                forwarded = {**avatar, 'message_id': '25',
                             'source': {**avatar['source'], 'brai_telegram_forwarded': True}}
                self.assertTrue((await worker.dispatch(forwarded, 'owner'))['accepted'])
                self.assertIsNone(received_events[-1].source._brai_avatar_action)
                async def complete_turn():
                    running = worker.adapter._session_tasks.pop('key')
                    running.cancel()
                    await asyncio.gather(running, return_exceptions=True)

                for ident, (request, forwarded, off) in enumerate((
                        ('Робот, не делай кружки такие!', False, True),
                        ('Убирай кружочки и тем более с моей фотографией', False, True),
                        ('Не делай больше таких кружочков с моим фото', False, True),
                        ('Не отвечай мне больше кружочками', False, True),
                        ('Убери кружки со стола', False, False),
                        ('Пример, отключи кружочки', False, False),
                        ('Например, не присылай кружочки', False, False),
                        ('Робот, убирай кружочки с моей фотографией!', False, True),
                        ('Не делай кружки такие! Убирай кружочки!', False, True),
                        ('Брай, выключи кружочки, пожалуйста!', False, True),
                        ('Не присылай мне больше кружочков', False, True),
                        ('Теперь отвечай только текстом', False, True),
                        ('Давай без кружочков', False, True),
                        ('Отключи кружочки и отвечай только текстом', False, True),
                        ('Выключи кружочки. Только текст.', False, True),
                        ('Отключи кружочки и перейди на текст', False, True),
                        ('Отключи кружочки', True, False),
                        ('Он сказал «выключи кружочки»', False, False),
                        ('Как отключить кружочки?', False, False),
                        ('Отключи кружочки?', False, False),
                        ('Пиши текст', False, False),
                        ('Отключи, пожалуйста, кружочки', False, True),
                        ('Не отключай кружочки', False, False)), start=26):
                    await complete_turn()
                    incoming = {'source': {**source, 'chat_id': '456', 'brai_dialogues_original': request,
                                           'brai_telegram_forwarded': forwarded},
                                'message_id': str(ident), 'text': 'Текст с контекстом'}
                    self.assertTrue((await worker.dispatch(incoming, 'owner'))['accepted'])
                    self.assertEqual(received_events[-1].source._brai_reply_choice,
                                     (str(ident), 'off') if off else None, request)
                for ident, (request, quoted, mode) in enumerate((
                        ('Только текст', True, None), ('Включи кружочки', False, 'video_note'),
                        ('Отвечай голосом', False, 'voice'),
                        ('Ответь только текстом один раз', False, 'off_once'),
                        ('В этот раз только текст', False, 'off_once'),
                        ('В этот раз без кружочков', False, 'off_once'),
                        ('Сейчас, не присылай кружочки', False, 'off_once'),
                        ('Отключи кружочки на один раз', False, 'off_once'),
                        ('Ответь голосом', False, 'voice_once'),
                        ('Пришли один кружочек', False, 'video_note_once'),
                        ('Ответь текстом', False, 'off_once')), start=60):
                    await complete_turn()
                    incoming = {'source': {**source, 'chat_id': '456', 'brai_dialogues_original': request,
                                           'brai_quoted_text': quoted}, 'message_id': str(ident), 'text': request}
                    self.assertTrue((await worker.dispatch(incoming, 'owner'))['accepted'])
                    self.assertEqual(received_events[-1].source._brai_reply_choice,
                                     (str(ident), mode) if mode else None)
            receipt = await worker.adapter.send('x', 'text')
            self.assertTrue(receipt.success)
            self.assertEqual(discovery.await_count, 2)
            with self.assertRaises(RpcError):
                await worker.dispatch({'source':dict(source, user_id='999'), 'text':'bad', 'message_id':'3'}, 'owner')
            await worker.stop_runtime()

class IngressInstallTest(unittest.IsolatedAsyncioTestCase):
    async def test_native_admission_precedes_bridge_and_internal_denied(self):
        from identity.ingress import install
        calls = []
        source = SimpleNamespace(platform=SimpleNamespace(value='telegram'), user_id='123', is_bot=False)
        event = SimpleNamespace(source=source, internal=False, _gateway_accepted=False)
        class Runner:
            def _is_user_authorized_for_source(self, source, **kwargs):
                return False
            async def _hm_admit_event(self, incoming):
                calls.append('admit')
                assert self._is_user_authorized_for_source(incoming.source)
                return incoming, incoming.source, False
        class StubBridge(Bridge):
            async def dispatch(self, incoming):
                calls.append('dispatch')
                return {'accepted':True}
        bridge = StubBridge('owner', '123', 44, '/none', None, None)
        async def resolve(actual):
            calls.append('resolve')
            return bridge
        adapter = SimpleNamespace(handle_message=None)
        install(Runner(), adapter, resolve)
        await adapter._brai_identity_dispatch(event)
        self.assertEqual(calls, ['resolve', 'admit', 'dispatch'])
        self.assertTrue(event._gateway_accepted)
        event.internal = True
        with self.assertRaises(PermissionError):
            await adapter._brai_identity_dispatch(event)

class TelegramAccountsTest(unittest.IsolatedAsyncioTestCase):
    async def test_resolved_accounts_pass_native_guard_and_preserve_separate_routes(self):
        from unittest.mock import AsyncMock, patch
        from identity import telegram_runtime as runtime
        from identity.ingress import install
        accounts = {'123', '456'}
        payloads = []
        class Source:
            platform = SimpleNamespace(value='telegram')
            is_bot, thread_id, chat_type = False, None, 'dm'
            def __init__(self, account):
                self.user_id = self.chat_id = account
            def to_dict(self):
                return {'platform': 'telegram', 'user_id': self.user_id, 'chat_id': self.chat_id, 'chat_type': 'dm'}
        class Runner:
            def _is_user_authorized_for_source(self, source, **kwargs):
                return False
            async def _hm_admit_event(self, incoming):
                self.authorized = self._is_user_authorized_for_source(incoming.source)
                assert self.authorized
                return incoming, incoming.source, False
        class PeerStub:
            async def call(self, method, params):
                payloads.append(params['event']['source'])
                return {'accepted': True, 'turn_id': None}
        async def broker(method, params, **kwargs):
            if method == 'identity.resolve':
                if params['telegramId'] not in accounts:
                    raise PermissionError('Account detached')
                return {'uid': 99, 'userId': 'owner', 'profileId': 'profile', 'telegramId': params['telegramId'],
                        'authorTelegramId': '123', 'workerSocket': '/unused'}
            if method == 'ingress.prepare':
                return {'paths': []}
            if method == 'ingress.close':
                return {'closed': True}
            return {}
        adapter = SimpleNamespace()
        resolver = runtime.Resolver(adapter)
        forward = install(Runner(), adapter, resolver)
        with patch.object(runtime, 'broker_call', broker), patch.object(Bridge, 'connect', AsyncMock(return_value=PeerStub())):
            for index, account in enumerate(['123', '456']):
                event = SimpleNamespace(source=Source(account), text='hello', message_id=str(index + 1),
                                        message_type=SimpleNamespace(value='text'), timestamp=None)
                await forward(event)
                self.assertTrue(event._gateway_accepted)
            accounts.remove('123')
            await forward(SimpleNamespace(source=Source('456'), text='after detach', message_id='3',
                                          message_type=SimpleNamespace(value='text'), timestamp=None))
            with self.assertRaises(PermissionError):
                await forward(SimpleNamespace(source=Source('123'), message_id='4'))
        self.assertEqual(len(resolver.bridges), 1)
        self.assertEqual([p['user_id'] for p in payloads], ['123', '123', '123'])
        self.assertEqual([p['chat_id'] for p in payloads], ['123', '456', '456'])

    async def test_canonical_owner_and_original_account_routes_cross_ipc(self):
        calls = []
        async def prepare(event):
            return {'text': 'hello', 'message_id': event.message_id}
        class PeerStub:
            async def call(self, method, params):
                calls.append(params['event']['source'])
                return {'accepted': True, 'turn_id': None}
        class Source:
            platform = SimpleNamespace(value='telegram')
            is_bot, thread_id = False, None
            def __init__(self, account):
                self.user_id = self.chat_id = account
            def to_dict(self):
                return {'platform': 'telegram', 'user_id': self.user_id, 'chat_id': self.chat_id, 'chat_type': 'dm'}
        bridges = []
        for account in ['123', '456']:
            bridge = Bridge('owner', account, 99, '/unused', None, prepare, worker_telegram_id='123')
            async def connect():
                return PeerStub()
            bridge.connect = connect
            await bridge.dispatch(SimpleNamespace(source=Source(account), message_id='1',
                                                  raw_message=SimpleNamespace(text='Исходный текст '+account)))
            bridges.append(bridge)
        self.assertEqual([source['user_id'] for source in calls], ['123', '123'])
        self.assertEqual([source['brai_actor_id'] for source in calls], ['123', '456'])
        self.assertEqual([source['chat_id'] for source in calls], ['123', '456'])
        self.assertEqual([source['brai_dialogues_original'] for source in calls],
                         ['Исходный текст 123', 'Исходный текст 456'])
        self.assertNotIn('brai_telegram_forwarded', calls[-1])
        await bridges[1].dispatch(SimpleNamespace(
            source=Source('456'), message_id='2',
            raw_message=SimpleNamespace(caption='Поставь это фото на кружочек', forward_origin=object())))
        self.assertEqual(calls[-1]['brai_dialogues_original'], 'Поставь это фото на кружочек')
        self.assertIs(calls[-1]['brai_telegram_forwarded'], True)
        for kind in ('blockquote', 'expandable_blockquote', 'code', 'pre', 'bold'):
            await bridges[1].dispatch(SimpleNamespace(
                source=Source('456'), message_id='3',
                raw_message=SimpleNamespace(text='Только текст', entities=[SimpleNamespace(type=kind)])))
            self.assertEqual(calls[-1].get('brai_quoted_text', False), kind != 'bold')
        with self.assertRaises(RpcError):
            await bridges[0].send('send', {'chat_id': '456', 'content': 'wrong account'})


class EndTurnTest(unittest.IsolatedAsyncioTestCase):
    async def test_early_completion_waits_for_known_turn(self):
        done = []
        async def ended(turn_id):
            done.append(turn_id)
        bridge = Bridge('owner', '123', 999, '/unused', None, None, on_turn_end=ended)
        await bridge.turn_ended('owner', 'turn')
        self.assertEqual(done, [])
        bridge.known_turns.add('turn')
        await bridge._close_turn('turn')
        self.assertEqual(done, ['turn'])
        with self.assertRaises(RpcError):
            await bridge.turn_ended('other', 'turn')

class IdleTurnTest(unittest.IsolatedAsyncioTestCase):
    async def test_idle_closes_and_steer_keeps_active(self):
        ended = []
        async def on_end(turn_id):
            ended.append(turn_id)
        async def prepare(event):
            return {'text':'/status', 'message_id':'1'}
        bridge = Bridge('owner','123',99,'/unused',None,prepare,on_turn_end=on_end)
        class PeerStub:
            async def call(self, method, params):
                return {'accepted':True, 'turn_id':None}
        async def connect():
            return PeerStub()
        bridge.connect = connect
        class Source:
            platform = SimpleNamespace(value='telegram')
            user_id, is_bot, chat_id, thread_id = '123', False, 'chat', None
            def to_dict(self):
                return {'platform':'telegram', 'user_id':'123', 'chat_id':'chat'}
        event = SimpleNamespace(source=Source(), message_id='1')
        await bridge.dispatch(event)
        self.assertEqual(ended, [None])
        bridge.known_turns.add('running')
        await bridge.dispatch(event)
        self.assertEqual(ended, [None])
