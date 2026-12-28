# ABOUTME: Проверяет конфигурацию личного worker и ограниченный MCP-клиент.
# ABOUTME: Учетные данные и настоящие сетевые службы не используются.
import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity import tool_client
from identity.worker import load_config


class WorkerConfigTest(unittest.TestCase):
    def test_exact_socket_and_environment(self):
        with tempfile.TemporaryDirectory() as root:
            path = Path(root) / 'worker.json'
            path.write_text(json.dumps({'socketPath':root + '/control/worker.sock'}))
            path.chmod(0o600)
            env = {'HERMES_HOME':root, 'BRAI_IDENTITY_INGRESS_UID':str(os.getuid() + 1),
                   'BRAI_IDENTITY_USER_ID':'u', 'BRAI_IDENTITY_TELEGRAM_ID':'123',
                   'BRAI_IDENTITY_EGRESS':'/run/brai-profile/egress.sock'}
            self.assertEqual(load_config(str(path), env)[0], root + '/control/worker.sock')
            path.write_text(json.dumps({'socketPath':'/tmp/other'}))
            with self.assertRaises(ValueError):
                load_config(str(path), env)

    def test_symlink_config_denied(self):
        with tempfile.TemporaryDirectory() as root:
            target = Path(root) / 'target'
            target.write_text('{}')
            link = Path(root) / 'link'
            link.symlink_to(target)
            with self.assertRaises(OSError):
                load_config(str(link), {})


class ToolClientTest(unittest.TestCase):
    def test_telegram_hook_arguments_are_local_to_the_mcp_client(self):
        schema = {'type': 'object', 'additionalProperties': False, 'properties': {}}
        tools = [{'name': name, 'inputSchema': schema} for name in tool_client.TIMELINE_NAMES]
        for role in ('user', 'admin', 'creator'):
            with patch.object(tool_client, 'broker_call', return_value={'role': role, 'tools': tools}):
                catalog = tool_client.handle('tools/list', {})['tools']
            for item in catalog:
                fields = item['inputSchema']['properties']
                self.assertEqual('_timelineSession' in fields, item['name'].startswith('timeline_'))
        self.assertFalse(schema['properties'])
        scope = {'thread': 'personal', 'turn': 'first'}
        sent = []
        def call(method, params):
            if method == 'timeline.scope':
                return scope
            self.assertEqual(method, 'timeline.call')
            self.assertNotIn('_timelineSession', params['args'])
            sent.append(params)
            return {'structuredContent': {'mode': 'snapshot', 'version': len(sent),
                                          'delivery_id': str(len(sent))}}
        def invoke(session, name='timeline_turn'):
            tool_client.handle('tools/call', {'name': name, 'arguments': {'_timelineSession': session}})
            return sent[-1]
        with patch.object(tool_client, 'broker_call', side_effect=call), (
                patch.dict(tool_client.TIMELINE_RECEIPTS, clear=True)), (
                patch.dict(tool_client.TIMELINE_PENDING, clear=True)):
            first = invoke('old')
            self.assertEqual(invoke('old', 'timeline_record')['instance'], first['instance'])
            scope['turn'] = 'second'
            self.assertEqual(invoke('old')['args']['receipt'], '1')
            self.assertNotIn('receipt', invoke('new')['args'])
            scope['thread'] = 'other'
            self.assertNotIn('receipt', invoke('old')['args'])

    def test_native_sdk_null_params_are_supported(self):
        with patch.object(tool_client, 'broker_call', return_value={'role': 'user', 'tools': []}):
            result = tool_client.handle('tools/list', None)
        self.assertTrue(any(item['name'] == 'brai_login' for item in result['tools']))
        self.assertEqual(tool_client.handle('ping', None), {})
        for bad in ([], 'bad', 1, False):
            with self.assertRaises(ValueError):
                tool_client.handle('tools/list', bad)

    def test_manager_directory_catalog_and_readable_questionnaire(self):
        for role in ('guest','user','admin','creator'):
            with patch.object(tool_client, 'broker_call', return_value={'role':role,'tools':[]}):
                names = {tool['name'] for tool in tool_client.handle('tools/list', {})['tools']}
            self.assertEqual('brai_telegram_access' in names, role in ('admin','creator'))
        record = {'applications':[{'name':'Аня','username':'anya_demo','status':'pending',
                  'profile':'tg://user?id=723981','occupation':'Редактор','purpose':'Проверять тексты'}]}
        with patch.object(tool_client, 'broker_call', return_value=record):
            result = tool_client.handle('tools/call', {'name':'brai_telegram_access','arguments':{'action':'applications'}})
        message = result['content'][0]['text']
        for part in ('Аня @anya_demo', 'ожидает решения', 'Редактор', 'Проверять тексты'):
            self.assertIn(part, message)
        self.assertNotIn('723981', message)

    def test_login_catalog_requires_explicit_request_in_private_telegram(self):
        with patch.object(tool_client, 'broker_call', return_value={'role': 'user', 'tools': []}):
            result = tool_client.handle('tools/list', {})
        login = next(item for item in result['tools'] if item['name'] == 'brai_login')
        self.assertIn('явной просьбе', login['description'])
        self.assertIn('личном чате Telegram', login['description'])
        self.assertFalse(login['inputSchema']['properties'])
        self.assertFalse(login['inputSchema']['additionalProperties'])

    def test_account_roster_tool_never_accepts_an_account_or_owner_argument(self):
        with patch.object(tool_client, 'broker_call', return_value={'role': 'user', 'tools': []}):
            catalog = tool_client.handle('tools/list', {})['tools']
        roster = next(tool for tool in catalog if tool['name'] == 'brai_telegram_accounts')
        self.assertFalse(roster['inputSchema']['additionalProperties'])
        params = {'name': 'brai_telegram_accounts', 'arguments': {}}
        result = {'accounts': [], 'maxAccounts': 2}
        with patch.object(tool_client, 'broker_call', return_value=result) as broker:
            self.assertEqual(tool_client.handle('tools/call', params)['structuredContent'], result)
            broker.assert_called_once_with('telegram.accounts', {})
            with self.assertRaises(ValueError):
                tool_client.handle('tools/call', {**params, 'arguments': {'telegramId': '42'}})

    def test_account_tools_accept_only_full_text_confirmation_without_model_selected_owner(self):
        with patch.object(tool_client, "broker_call", return_value={"role": "user", "tools": []}):
            catalog = tool_client.handle("tools/list", {})["tools"]
        link = next(t for t in catalog if t["name"] == "brai_telegram_link_account")
        unlink = next(t for t in catalog if t["name"] == "brai_telegram_unlink_account")
        self.assertIn("полный доступ", link["description"])
        self.assertEqual(set(link["inputSchema"]["properties"]), {"message", "confirmation"})
        self.assertFalse(link["inputSchema"].get("required"))
        self.assertEqual(set(unlink["inputSchema"]["properties"]), {"target", "confirmation"})
        self.assertEqual(unlink["inputSchema"]["properties"]["target"]["enum"], ["current", "other"])
        self.assertEqual(unlink["inputSchema"]["required"], ["target"])
        for tool in [link, unlink]:
            self.assertFalse(tool["inputSchema"]["additionalProperties"])
            self.assertEqual(tool["inputSchema"]["properties"]["confirmation"],
                             {"type": "string", "minLength": 1, "maxLength": 8192})
            self.assertIn("точн", tool["description"])
            self.assertIn("цитата", tool["description"])
            self.assertIn("условие", tool["description"])
            self.assertIn("вопрос", tool["description"])
            base = {} if tool is link else {"target": "other"}
            for extra in [{"confirmed": True}, {"uid": 0}, {"telegramId": "123"},
                          {"confirmation": True}, {"confirmation": ""}, {"confirmation": "x" * 8193}]:
                with self.subTest(tool=tool["name"], extra_type=next(iter(extra))), self.assertRaises(ValueError):
                    tool_client.handle("tools/call", {"name": tool["name"], "arguments": {**base, **extra}})

        answer = " Да, разрешаю подключить мой второй аккаунт.\n"
        for tool, operation, args in [
            (link, "telegram.link", {"message": "Откройте второй аккаунт.", "confirmation": answer}),
            (unlink, "telegram.unlink", {"target": "other", "confirmation": answer}),
        ]:
            with patch.object(tool_client, "broker_call", return_value={
                    "status": "sent", "phase": "command", "suppressFinal": True, "code": "private-secret"}) as call:
                result = tool_client.handle("tools/call", {"name": tool["name"], "arguments": args})
            call.assert_called_once_with(operation, args)
            self.assertNotIn("private-secret", json.dumps(result))

    def test_unlink_offer_hides_id_and_requests_agent_authored_question_without_magic_phrase(self):
        args = {"target": "other"}
        with patch.object(tool_client, "broker_call", return_value={
                "status": "needs_consent", "phase": "offer", "suppressFinal": False,
                "targetTelegramId": "123456789", "profileId": "internal-profile",
                "account": {"name": "Synthetic", "username": "synthetic"}, "lastChannel": False}) as call:
            result = tool_client.handle("tools/call", {"name": "brai_telegram_unlink_account", "arguments": args})
        call.assert_called_once_with("telegram.unlink", args)
        value = result["content"][0]["text"]
        self.assertIn("needs_consent", value)
        self.assertIn("ясного согласия", value)
        self.assertNotIn("123456789", value)
        self.assertNotIn("internal-profile", value)

    def test_account_tool_reports_provenance_denial_without_inventing_confirmation(self):
        for reason, expected in [("confirmation-unavailable", "Нет нового ответа"),
                                 ("confirmation-mismatch", "не совпал")]:
            with patch.object(tool_client, "broker_call", return_value={"status": "denied", "reason": reason}):
                result = tool_client.handle("tools/call", {"name": "brai_telegram_link_account",
                    "arguments": {"confirmation": "Согласен", "message": "Вступление"}})
            self.assertTrue(result["isError"])
            self.assertIn(expected, result["content"][0]["text"])

    def test_login_never_exposes_broker_payload(self):
        with patch.object(tool_client, 'broker_call', return_value={'status':'sent', 'suppressFinal':True, 'code':'secret'}):
            result = tool_client.handle('tools/call', {'name':'brai_login', 'arguments':{}})
        self.assertNotIn('secret', json.dumps(result))
        self.assertIn('Код отправлен', result['content'][0]['text'])

    def test_login_requires_confirmed_suppression(self):
        with patch.object(tool_client, 'broker_call', return_value={'status':'sent'}):
            result = tool_client.handle('tools/call', {'name':'brai_login'})
        self.assertTrue(result['isError'])

    def test_login_explains_role_restriction(self):
        with patch.object(tool_client, 'broker_call', return_value={'status':'denied', 'reason':'web-role-unavailable'}):
            result = tool_client.handle('tools/call', {'name':'brai_login'})
        self.assertIn('для вашего типа учётной записи сейчас недоступен', result['content'][0]['text'])

    def test_tools_call_cannot_set_owner(self):
        with patch.object(tool_client, 'broker_call', return_value={'ok':True}) as call:
            tool_client.handle('tools/call', {'name':'test', 'arguments':{'value':1}, 'uid':0})
        call.assert_called_once_with('tools.call', {'name':'test', 'args':{'value':1}})

    def test_dialogues_input_and_poll_ignore_model_context_and_pass_delivery_receipt(self):
        legacy = {'consumer_id': 'from-old-prompt', 'context_instance_id': 'session', 'reset': True}
        receipt = '12eb61a5-7feb-4136-b687-4112f46ad197'
        upstream = {'content': [], 'structuredContent': {'context': 'T1 "Тема"'}, '_meta': {
            'brai_dialogues_delivery': receipt}}
        with patch.dict(tool_client.DIALOGUES_RECEIPTS, clear=True), \
                patch.object(tool_client, 'broker_call', return_value=upstream) as broker:
            for action, payload, expected in (
                ('input', {'dialogue': {'id': 'chat-1', 'channel': 'telegram'},
                           'messages': [{'id': 'entry-1', 'text': 'Вход'}]}, 'start'),
                ('poll', {'dialogue_id': 'chat-1'}, receipt),
                ('input', {'dialogue': {'id': 'chat-2', 'channel': 'telegram'},
                           'messages': [{'id': 'entry-2', 'text': 'Второй тред'}]}, 'start'),
            ):
                with self.subTest(action=action, expected=expected):
                    args = {'action': action, 'arguments': payload, 'context': legacy,
                            '_brai_context_receipt': 'model-value'}
                    result = tool_client.handle('tools/call', {'name': 'dialogues_exchange', 'arguments': args})
                    broker.assert_called_with('tools.call', {'name': 'dialogues_exchange', 'args': {
                        'action': action, 'arguments': payload, '_brai_context_receipt': expected}})
                    self.assertEqual(args['context'], legacy)
                    self.assertEqual(result['structuredContent'], upstream['structuredContent'])
                    self.assertNotIn('_meta', result)

    def test_dialogues_archive_and_turn_operations_omit_context(self):
        payload = {'dialogue_id': 'chat-1'}
        context = {'consumer_id': 'from-old-prompt', 'context_instance_id': 'session'}
        for action in ('read', 'history', 'snapshot', 'update', 'finish', 'import', 'summary', 'repair'):
            with self.subTest(action=action), patch.object(tool_client, 'broker_call', return_value={}) as broker:
                args = {'action': action, 'arguments': payload, 'context': context}
                expected = args if action in ('import', 'summary', 'repair') else {
                    'action': action, 'arguments': payload}
                tool_client.handle('tools/call', {'name': 'dialogues_exchange', 'arguments': args})
                broker.assert_called_once_with('tools.call', {'name': 'dialogues_exchange', 'args': expected})

class NativeFactoryTest(unittest.IsolatedAsyncioTestCase):
    async def test_register_factory_wires_and_unloads(self):
        from types import SimpleNamespace, ModuleType
        from unittest.mock import AsyncMock
        from identity import native_ingress
        class Context:
            def register_telegram_handler(self, callback):
                self.factory = callback
            def on_unload(self, callback):
                self.close = callback
        class App:
            def add_handler(self, handler, group):
                self.handler = handler
            def remove_handler(self, handler, group):
                self.handler = None
        class Handler:
            def __init__(self, kind, callback):
                self.callback = callback
        ctx, app = Context(), App()
        app.bot = type('Bot', (), {'get_updates': lambda self: None})()
        app.update_queue = asyncio.Queue()
        async def admit(event):
            return None
        async def original(event):
            return None
        async def admit_update(update, adapter):
            return True
        original_disconnect = AsyncMock()
        adapter = SimpleNamespace(gateway_runner=SimpleNamespace(_hm_admit_event=admit, _is_user_authorized_for_source=lambda source, **kw: False), handle_message=original, _drop_pending_on_cold_boot=True, disconnect=original_disconnect)
        telegram, ext = ModuleType('telegram'), ModuleType('telegram.ext')
        telegram.Update = type('Update', (), {})
        ext.TypeHandler, ext.ApplicationHandlerStop = Handler, type('ApplicationHandlerStop', (Exception,), {})
        closing=asyncio.Event()
        class Resolver:
            def __call__(self,source): return None
            async def close(self): await closing.wait()
        with patch.dict(sys.modules, {'telegram':telegram, 'telegram.ext':ext}):
            native_ingress.register(ctx, build_resolver=lambda adapter, runner: Resolver(), admit_update=admit_update)
            ctx.factory(app, adapter)
            self.assertTrue(adapter._brai_identity_ingress_ready)
            self.assertFalse(adapter._drop_pending_on_cold_boot)
            self.assertTrue(callable(adapter._brai_identity_dispatch))
            self.assertIs(adapter.handle_message, original)
            current=adapter._brai_identity_dispatch
            with self.assertRaisesRegex(RuntimeError,'Previous ingress resolver still active'):
                ctx.factory(app, adapter)
            self.assertIs(adapter._brai_identity_dispatch,current)
            # Failed connect is disposed by native without unloading the plugin.
            first_disconnect = adapter.disconnect
            shutdown = asyncio.create_task(first_disconnect())
            await asyncio.sleep(0)
            self.assertFalse(adapter._brai_identity_ingress_ready)
            with self.assertRaisesRegex(RuntimeError,'Previous ingress resolver still active'):
                ctx.factory(app,adapter)
            closing.set()
            await shutdown
            original_disconnect.assert_awaited_once()
            self.assertIs(adapter.disconnect,original_disconnect)
            ctx.factory(app,adapter)
            replacement = adapter._brai_identity_dispatch
            await first_disconnect()
            self.assertTrue(adapter._brai_identity_ingress_ready)
            self.assertIs(adapter._brai_identity_dispatch,replacement)
            closing.clear()
            ctx.close()
            self.assertFalse(adapter._brai_identity_ingress_ready)
            self.assertIsNone(adapter._brai_identity_dispatch)
            with self.assertRaisesRegex(RuntimeError,'Previous ingress resolver still active'):
                ctx.factory(app,adapter)
            closing.set()
            for _ in range(4): await asyncio.sleep(0)
            ctx.factory(app,adapter)
            ctx.close()
            for _ in range(4): await asyncio.sleep(0)

    async def test_root_bootstrap_pair_holds_first_poll_until_explicit_resume(self):
        import hashlib
        from pathlib import Path
        from types import SimpleNamespace, ModuleType
        from identity import native_ingress
        class Context:
            def register_telegram_handler(self, callback): self.factory = callback
            def on_unload(self, callback): self.close = callback
        class Bot:
            calls = 0
            async def get_updates(self):
                self.calls += 1
                return ['update']
        class App:
            def __init__(self): self.bot, self.update_queue = Bot(), asyncio.Queue()
            def add_handler(self, *args, **kwargs): pass
            def remove_handler(self, *args, **kwargs): pass
        class Resolver:
            def __call__(self, source): pass
            async def release_resume(self, operationId): return True
        ctx, app, resolver = Context(), App(), Resolver()
        adapter = SimpleNamespace(gateway_runner=SimpleNamespace(_hm_admit_event=lambda event: None))
        def forward(event): pass
        forward._brai_restore_authorize = lambda: None
        telegram, ext = ModuleType('telegram'), ModuleType('telegram.ext')
        telegram.Update = type('Update', (), {})
        ext.TypeHandler = lambda *a: object()
        ext.ApplicationHandlerStop = type('ApplicationHandlerStop', (Exception,), {})
        operation = '6115e95f-dd1d-4501-a9f2-31bc4c747818'
        source = b'accepted ingress'
        env = {'BRAI_IDENTITY_RELEASE_HOLD_OPERATION': operation,
               'BRAI_IDENTITY_RELEASE_HOLD_SOURCE_SHA256': hashlib.sha256(source).hexdigest()}
        with patch.dict(sys.modules, {'telegram': telegram, 'telegram.ext': ext}), \
                patch.object(native_ingress, 'install', return_value=forward), \
                patch.object(native_ingress, '__file__', '/opt/brai-profile/runtime/services/hermes/identity/native_ingress.py'), \
                patch.object(Path, 'read_bytes', return_value=source), patch.dict(os.environ, env):
            native_ingress.register(ctx, build_resolver=lambda *a: resolver)
            ctx.factory(app, adapter)
            self.assertEqual(resolver.release_gate.operation, operation)
            poll = asyncio.create_task(app.bot.get_updates())
            await resolver.release_gate.held.wait()
            self.assertEqual(app.bot.calls, 0)
            self.assertFalse(poll.done())
            self.assertEqual((await resolver.release_gate.resume(operation))['state'], 'resumed')
            self.assertEqual(await poll, ['update'])
            ctx.close()

    async def test_root_bootstrap_half_pair_and_wrong_source_fail_before_poll_install(self):
        from types import SimpleNamespace
        from identity import native_ingress
        class Context:
            def register_telegram_handler(self, callback): self.factory = callback
            def on_unload(self, callback): pass
        adapter = SimpleNamespace(gateway_runner=SimpleNamespace(_hm_admit_event=lambda event: None))
        for env in ({'BRAI_IDENTITY_RELEASE_HOLD_OPERATION': '6115e95f-dd1d-4501-a9f2-31bc4c747818'},
                    {'BRAI_IDENTITY_RELEASE_HOLD_OPERATION': 'invalid', 'BRAI_IDENTITY_RELEASE_HOLD_SOURCE_SHA256': 'a'*64},
                    {'BRAI_IDENTITY_RELEASE_HOLD_OPERATION': '6115e95f-dd1d-4501-a9f2-31bc4c747818', 'BRAI_IDENTITY_RELEASE_HOLD_SOURCE_SHA256': 'a'*64}):
            with self.subTest(env=env), patch.dict(os.environ, env, clear=True), \
                    patch.object(native_ingress.ReleaseGate, 'install') as install:
                ctx = Context()
                native_ingress.register(ctx, build_resolver=lambda *a: lambda source: None)
                with self.assertRaises((RuntimeError, ValueError)):
                    ctx.factory(SimpleNamespace(), adapter)
                install.assert_not_called()

    def test_factory_fails_closed_without_runner(self):
        from types import SimpleNamespace
        from identity import native_ingress
        class Context:
            def register_telegram_handler(self, callback):
                self.factory = callback
            def on_unload(self, callback):
                pass
        ctx = Context()
        native_ingress.register(ctx, build_resolver=lambda adapter, runner: lambda source: None, admit_update=lambda u, a: None)
        with self.assertRaises(RuntimeError):
            ctx.factory(None, SimpleNamespace())


class WorkerSocketTest(unittest.IsolatedAsyncioTestCase):
    async def test_stalled_health_reader_cannot_hold_stopped_worker(self):
        import socket
        from identity.worker import MAX_FRAME, Worker, serve
        stop = asyncio.Event()
        worker = Worker(os.getuid() + 1, 'test', '123', None)
        worker.ingress_uid = os.getuid()
        writers = []
        handle = worker.serve_connection

        async def capture(reader, writer):
            writer.get_extra_info('socket').setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 8192)
            writers.append(writer)
            await handle(reader, writer)

        worker.serve_connection = capture
        with tempfile.TemporaryDirectory() as root:
            path = root + '/worker.sock'
            task = asyncio.create_task(serve(path, worker, stop))
            client = None
            try:
                async with asyncio.timeout(3):
                    while not Path(path).exists():
                        await asyncio.sleep(.01)
                    _, client = await asyncio.open_unix_connection(path)
                    client.transport.pause_reading()
                    request = {'jsonrpc': '2.0', 'method': 'health', 'id': 'x' * (MAX_FRAME // 2)}
                    client.write(json.dumps(request).encode() + b'\n')
                    await client.drain()
                    while not writers or not writers[0].transport.get_write_buffer_size():
                        await asyncio.sleep(.01)
                    stop.set()
                    await asyncio.shield(task)
                    self.assertTrue(worker.runtime_stopped)
                    self.assertFalse(Path(path).exists())
            finally:
                if client:
                    client.transport.abort()
                stop.set()
                await asyncio.gather(task, return_exceptions=True)

    async def test_shutdown_drains_worker_before_closing_idle_peer(self):
        await self._stop_with_client(cancel=False)

    async def test_cancel_closes_idle_peer_without_stop_event(self):
        await self._stop_with_client(cancel=True)

    async def _stop_with_client(self, *, cancel):
        from identity.worker import serve
        connected, stop = asyncio.Event(), asyncio.Event()
        events = []
        class Worker:
            async def serve_connection(self, reader, writer):
                connected.set()
                try:
                    await reader.read()
                finally:
                    events.append('closed')
                    writer.close()
            async def stop_runtime(self):
                events.append('drain')
                await asyncio.sleep(0)
                events.append('drained')
        with tempfile.TemporaryDirectory() as root:
            path = root + '/worker.sock'
            task = asyncio.create_task(serve(path, Worker(), None if cancel else stop))
            try:
                async with asyncio.timeout(3):
                    while not Path(path).exists():
                        await asyncio.sleep(.01)
                    reader, writer = await asyncio.open_unix_connection(path)
                    try:
                        await connected.wait()
                        if cancel:
                            task.cancel()
                            with self.assertRaises(asyncio.CancelledError):
                                await asyncio.shield(task)
                            self.assertEqual(events, ['closed'])
                        else:
                            stop.set()
                            await asyncio.shield(task)
                            self.assertEqual(events, ['drain', 'drained', 'closed'])
                        self.assertEqual(await reader.read(), b'')
                        self.assertFalse(Path(path).exists())
                    finally:
                        writer.close()
                        await writer.wait_closed()
            finally:
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_socket_permissions_and_graceful_cleanup(self):
        import asyncio
        import stat
        from identity.worker import serve
        class Worker:
            async def serve_connection(self, reader, writer):
                writer.close()
                await writer.wait_closed()
        with tempfile.TemporaryDirectory() as root:
            path = root + '/worker.sock'
            stop = asyncio.Event()
            task = asyncio.create_task(serve(path, Worker(), stop))
            for _ in range(100):
                if Path(path).exists():
                    break
                await asyncio.sleep(.01)
            self.assertEqual(stat.S_IMODE(os.stat(path).st_mode), 0o666)
            stop.set()
            await task
            self.assertFalse(Path(path).exists())

class GuardTest(unittest.IsolatedAsyncioTestCase):
    async def test_guard_auth_and_failure_close(self):
        from types import SimpleNamespace, ModuleType
        from identity import native_ingress
        class Context:
            def register_telegram_handler(self, cb):
                self.factory = cb
            def on_unload(self, cb):
                self.close = cb
        class App:
            def add_handler(self, handler, group):
                self.guard = handler.callback
            def remove_handler(self, handler, group):
                pass
        class Handler:
            def __init__(self, kind, callback):
                self.callback = callback
        class Stop(Exception):
            pass
        async def admit(update, adapter):
            if getattr(update, 'fail', False):
                raise RuntimeError('failed')
            return True
        async def native_admit(event):
            return None
        ctx, app = Context(), App()
        app.bot = type('Bot', (), {'get_updates': lambda self: None})()
        app.update_queue = asyncio.Queue()
        adapter = SimpleNamespace(gateway_runner=SimpleNamespace(_hm_admit_event=native_admit, _is_user_authorized_for_source=lambda s, **k: False), handle_message=None)
        telegram, ext = ModuleType('telegram'), ModuleType('telegram.ext')
        telegram.Update, ext.TypeHandler, ext.ApplicationHandlerStop = object, Handler, Stop
        with patch.dict(sys.modules, {'telegram':telegram, 'telegram.ext':ext}):
            native_ingress.register(ctx, build_resolver=lambda a, r: lambda source: None, admit_update=admit)
            ctx.factory(app, adapter)
            message = SimpleNamespace(from_user=SimpleNamespace(id=1, is_bot=False), chat=SimpleNamespace(id=2), message_id=3)
            await app.guard(SimpleNamespace(effective_message=message), None)
            self.assertTrue(native_ingress.message_admitted(message))
            with self.assertRaises(Stop):
                await app.guard(SimpleNamespace(effective_message=message, fail=True), None)
            self.assertFalse(native_ingress.message_admitted(message))
            ctx.close()

class FileToolTest(unittest.TestCase):
    def test_publish_and_fetch_use_owner_bound_broker(self):
        receipt = {'artifactId':'id', 'markdown':'[file](https://example.test/file)'}
        with patch.object(tool_client, 'broker_call', return_value=receipt) as call:
            result = tool_client.handle('tools/call', {'name':'publish_file', 'arguments':{'path':'/user/x', 'requestId':'r'}})
            call.assert_called_once_with('files.publish', {'path':'/user/x', 'requestId':'r'})
        self.assertEqual(result['content'][0]['text'], receipt['markdown'])
        with patch.object(tool_client, 'broker_call', return_value=receipt) as call:
            tool_client.handle('tools/call', {'name':'fetch_file', 'arguments':{'artifactId':'id'}})
            call.assert_called_once_with('files.fetch', {'artifactId':'id'})

class HealthTest(unittest.IsolatedAsyncioTestCase):
    async def test_health_requires_started_runner(self):
        from identity.worker import Worker
        from identity.ipc import RpcError
        worker = Worker(os.getuid() + 1, 'owner', '123', None)
        with self.assertRaises(RpcError):
            await worker.health()
        worker.runner = object()
        worker.adapter = object()
        self.assertEqual(await worker.health(), {'role':None, 'rolePolicyVersion':1, 'ready':True, 'operational':False, 'policyReady':False, 'userId':'owner', 'telegramId':'123'})
