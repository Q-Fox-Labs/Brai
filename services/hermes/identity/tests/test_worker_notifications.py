# ABOUTME: Проверяет автоматические темы, повторы и изоляцию личных Telegram-профилей.
# ABOUTME: Использует настоящие SQLite, Bridge и Resolver с управляемым Telegram-портом.
import asyncio
import os
from pathlib import Path
import sys
import tempfile
from types import ModuleType, SimpleNamespace as NS
import unittest
from unittest.mock import AsyncMock, patch

sys.path.append(str(Path(__file__).resolve().parents[2]))
from identity.notifications import NotificationTopics
from identity.routes import RouteLedger
from identity.scope import request_scope, delivery_scope
from identity import telegram_runtime as runtime
from identity.ingress import Bridge
from identity.adapter import make_adapter
from native_engine import native_module


class BadRequest(Exception):
    pass


class Forbidden(Exception):
    pass


class RetryAfter(Exception):
    pass


def profile(chat='123', owner='owner'):
    return {'uid': 101 if owner == 'owner' else 102, 'userId': owner, 'profileId': owner,
            'telegramId': chat, 'authorTelegramId': '123', 'workerSocket': '/unused'}


class NotificationsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        errors = ModuleType('telegram.error')
        errors.BadRequest, errors.Forbidden, errors.RetryAfter = BadRequest, Forbidden, RetryAfter
        self.errors = patch.dict(sys.modules, {'telegram.error': errors})
        self.errors.start()
        self.addCleanup(self.errors.stop)
        self.ledger = RouteLedger()
        self.addCleanup(self.ledger.close)
        self.bot = NS(create_forum_topic=AsyncMock(side_effect=[NS(message_thread_id=n) for n in range(7, 40)]),
                      edit_forum_topic=AsyncMock(return_value=True))
        self.topics = NotificationTopics(self.ledger, lambda: self.bot)

    async def test_watcher_requires_supported_instance_and_explicit_switch(self):
        for instance, flag, enabled in (('dev', '1', True), ('release', '1', True),
                                        ('release', '0', False), ('prod', '1', False), ('', '1', False)):
            with self.subTest(instance=instance, flag=flag), patch.dict(os.environ, {
                    'BRAI_IDENTITY_INSTANCE': instance, 'BRAI_WATCHER_ENABLED': flag}):
                resolver = runtime.Resolver(NS(_bot=self.bot), ledger=self.ledger)
                self.assertEqual(resolver.watcher is not None, enabled)
                if enabled:
                    self.assertEqual({s[0] for s in self.ledger.db.execute(
                        'SELECT id FROM sys_watcher_sources WHERE mandatory=1')}, {'timeline', 'dialogues'})

    async def test_watcher_names_and_reuses_its_own_topic(self):
        watcher = NotificationTopics(self.ledger, lambda: self.bot, watcher=True)
        thread = await watcher.ensure(profile(), '123', validate=True)
        self.assertEqual(self.bot.create_forum_topic.await_args.kwargs['name'], '💛 Брай')

        self.assertEqual(await watcher.ensure(profile(), '123', validate=True), thread)
        self.bot.create_forum_topic.assert_awaited_once()
        self.bot.edit_forum_topic.assert_awaited_once()
        edit = self.bot.edit_forum_topic.await_args.kwargs
        self.assertEqual(edit['message_thread_id'], int(thread))
        self.assertEqual(edit['name'], '💛 Брай')

        self.assertNotEqual(await self.topics.ensure(profile(), '123'), thread)
        self.assertEqual(self.bot.create_forum_topic.await_args.kwargs['name'], 'Уведомления')

    async def test_parallel_first_deliveries_create_one_topic_and_send_once_each(self):
        sent = []
        async def send(route, metadata):
            sent.append(route)
            return {'success': True, 'message_id': str(100 + len(sent))}
        results = await asyncio.gather(*(self.topics.deliver(profile(), '123', send, text=True)
                                        for _ in range(20)))
        self.assertTrue(all(r['success'] for r in results))
        self.assertEqual(sent, [('123', '7')] * 20)
        self.bot.create_forum_topic.assert_awaited_once()
        self.assertEqual(self.ledger.metadata(profile(), ('123', '7')), self.topics.metadata('7'))

    async def test_parallel_deleted_topic_recovery_uses_one_replacement(self):
        await self.topics.ensure(profile(), '123')
        arrived, release = 0, asyncio.Event()
        async def send(route, metadata):
            nonlocal arrived
            if route[1] == '7':
                arrived += 1
                if arrived == 2:
                    release.set()
                await release.wait()
                return {'success': False, 'error': 'Message thread not found'}
            return {'success': True, 'message_id': '200'}
        results = await asyncio.gather(*(self.topics.deliver(profile(), '123', send, text=True)
                                        for _ in range(2)))
        self.assertTrue(all(r['success'] for r in results))
        self.assertEqual(self.bot.create_forum_topic.await_count, 2)

    async def test_restart_reuses_topic_and_keeps_accounts_and_profiles_separate(self):
        with tempfile.TemporaryDirectory() as directory:
            os.chmod(directory, 0o700)
            path = Path(directory) / 'routes.sqlite'
            first = RouteLedger(path)
            topics = NotificationTopics(first, lambda: self.bot)
            self.assertEqual(await topics.ensure(profile(), '123'), '7')
            first.close()
            second = RouteLedger(path)
            self.addCleanup(second.close)
            topics = NotificationTopics(second, lambda: self.bot)
            self.assertEqual(await topics.ensure(profile(), '123'), '7')
            self.assertEqual(await topics.ensure(profile('456'), '456'), '8')
            self.assertEqual(await topics.ensure(profile(owner='another'), '123'), '9')
            self.assertEqual(self.bot.create_forum_topic.await_count, 3)
            self.assertIsNone(second.metadata(profile('456'), ('456', '7')))

    async def test_unknown_create_survives_restart_without_duplicate(self):
        with tempfile.TemporaryDirectory() as directory:
            os.chmod(directory, 0o700)
            path = Path(directory) / 'routes.sqlite'
            first = RouteLedger(path)
            self.bot.create_forum_topic.side_effect = TimeoutError
            with self.assertRaises(TimeoutError):
                await NotificationTopics(first, lambda: self.bot).ensure(profile(), '123')
            first.close()
            second = RouteLedger(path)
            self.addCleanup(second.close)
            with self.assertRaisesRegex(RuntimeError, 'unknown'):
                await NotificationTopics(second, lambda: self.bot).ensure(profile(), '123')
            self.bot.create_forum_topic.assert_awaited_once()

    async def test_cancel_and_invalid_receipt_never_allow_second_creation(self):
        for error in (asyncio.CancelledError(), None):
            ledger = RouteLedger()
            self.addCleanup(ledger.close)
            bot = NS(create_forum_topic=AsyncMock(side_effect=error) if error else
                     AsyncMock(return_value=NS(message_thread_id=None)))
            topics = NotificationTopics(ledger, lambda: bot)
            with self.assertRaises(asyncio.CancelledError if error else ValueError):
                await topics.ensure(profile(), '123')
            with self.assertRaisesRegex(RuntimeError, 'unknown'):
                await topics.ensure(profile(), '123')
            bot.create_forum_topic.assert_awaited_once()

    async def test_disconnected_bot_and_revocation_while_waiting_do_not_reserve_creation(self):
        topics = NotificationTopics(self.ledger, lambda: None)
        with self.assertRaisesRegex(RuntimeError, 'unavailable'):
            await topics.ensure(profile(), '123')
        authorize = AsyncMock(side_effect=PermissionError('revoked'))
        topics = NotificationTopics(self.ledger, lambda: self.bot, authorize)
        with self.assertRaises(PermissionError):
            await topics.ensure(profile(), '123')
        self.bot.create_forum_topic.assert_not_awaited()
        self.assertEqual(await self.topics.ensure(profile(), '123'), '7')

    async def test_two_ingresses_share_atomic_reservation(self):
        entered, release = asyncio.Event(), asyncio.Event()
        async def create(**kwargs):
            entered.set()
            await release.wait()
            return NS(message_thread_id=7)
        with tempfile.TemporaryDirectory() as directory:
            os.chmod(directory, 0o700)
            first, second = RouteLedger(Path(directory) / 'state'), RouteLedger(Path(directory) / 'state')
            self.addCleanup(first.close)
            self.addCleanup(second.close)
            self.bot.create_forum_topic.side_effect = create
            one = asyncio.create_task(NotificationTopics(first, lambda: self.bot).ensure(profile(), '123'))
            await entered.wait()
            with self.assertRaisesRegex(RuntimeError, 'unknown'):
                await NotificationTopics(second, lambda: self.bot).ensure(profile(), '123')
            release.set()
            self.assertEqual(await one, '7')
            self.assertEqual(await NotificationTopics(second, lambda: self.bot).ensure(profile(), '123'), '7')
            self.bot.create_forum_topic.assert_awaited_once()

    async def test_explicit_creation_refusal_can_be_retried_after_fix(self):
        self.bot.create_forum_topic.side_effect = [BadRequest('topics disabled'), NS(message_thread_id=7)]
        with self.assertRaises(BadRequest):
            await self.topics.ensure(profile(), '123')
        self.assertEqual(await self.topics.ensure(profile(), '123'), '7')

    async def test_delivery_timeout_partial_result_and_other_errors_do_not_resend(self):
        cases = [
            TimeoutError(),
            {'success': False, 'error': 'Forbidden'},
            {'success': False, 'error': 'Message thread not found', 'message_id': '101'},
            {'success': False, 'error': 'Message thread not found', 'continuation_message_ids': ['101']},
            {'success': False, 'error': 'Message thread not found',
             'raw_response': {'partial_overflow': True, 'delivered_chunks': 1}},
        ]
        for value in cases:
            send = AsyncMock(side_effect=value) if isinstance(value, Exception) else AsyncMock(return_value=value)
            if isinstance(value, Exception):
                with self.assertRaises(TimeoutError):
                    await self.topics.deliver(profile(), '123', send, text=True)
            else:
                self.assertEqual(await self.topics.deliver(profile(), '123', send, text=True), value)
            send.assert_awaited_once()
        self.bot.create_forum_topic.assert_awaited_once()

    async def test_file_checks_deleted_topic_before_any_message_and_sends_set_once(self):
        await self.topics.ensure(profile(), '123')
        self.bot.edit_forum_topic.side_effect = BadRequest('TOPIC_ID_INVALID')
        send = AsyncMock(return_value={'success': True, 'message_id': '200'})
        result = await self.topics.deliver(profile(), '123', send, text=False)
        self.assertTrue(result['success'])
        send.assert_awaited_once_with(('123', '8'), self.topics.metadata('8'))
        self.assertEqual(self.bot.create_forum_topic.await_count, 2)

    async def test_file_preflight_timeout_does_not_send_or_create_extra_topic(self):
        await self.topics.ensure(profile(), '123')
        self.bot.edit_forum_topic.side_effect = TimeoutError
        send = AsyncMock()
        with self.assertRaises(TimeoutError):
            await self.topics.deliver(profile(), '123', send, text=False)
        send.assert_not_awaited()
        self.bot.create_forum_topic.assert_awaited_once()

    async def test_unconfirmed_topic_probe_does_not_send_files(self):
        await self.topics.ensure(profile(), '123')
        self.bot.edit_forum_topic.return_value = False
        send = AsyncMock()
        with self.assertRaises(ValueError):
            await self.topics.deliver(profile(), '123', send, text=False)
        send.assert_not_awaited()
        self.bot.create_forum_topic.assert_awaited_once()

    async def test_file_partial_failure_does_not_repeat_captions_or_batch(self):
        send = AsyncMock(side_effect=BadRequest('Message thread not found'))
        with self.assertRaises(BadRequest):
            await self.topics.deliver(profile(), '123', send, text=False)
        send.assert_awaited_once()
        self.bot.create_forum_topic.assert_awaited_once()

    async def test_topic_not_modified_is_valid_file_preflight(self):
        await self.topics.ensure(profile(), '123')
        self.bot.edit_forum_topic.side_effect = BadRequest('TOPIC_NOT_MODIFIED')
        send = AsyncMock(return_value={'success': True})
        self.assertTrue((await self.topics.deliver(profile(), '123', send, text=False))['success'])

    async def test_root_revalidates_alias_and_routes_receipt_to_new_topic(self):
        adapter = NS(_bot=self.bot, send=AsyncMock(return_value={'success': True, 'message_id': '42'}))
        resolver = runtime.Resolver(adapter, ledger=self.ledger)
        account = profile('456')
        async def broker(method, params, **kwargs):
            self.assertEqual((method, params), ('identity.resolve', {'telegramId': '456'}))
            return account
        token = request_scope.set(None)
        try:
            with patch.object(runtime, 'broker_call', broker):
                result = await resolver.deliver(profile(), 'owner', 'send',
                    {'chat_id': '456', 'content': 'done', 'metadata': {'_brai_notifications': True}})
            self.assertTrue(result['success'])
            self.bot.create_forum_topic.assert_awaited_once()
            self.assertEqual(self.bot.create_forum_topic.await_args.kwargs['chat_id'], 456)
            adapter.send.assert_awaited_once_with(chat_id='456', content='done',
                                                  metadata=self.topics.metadata('7'))
            self.assertTrue(self.ledger.owns(account, ('456', '7'), '42', outgoing=True))
            self.assertFalse(self.ledger.owns(account, ('123', '7'), '42', outgoing=True))
        finally:
            request_scope.reset(token)

    async def test_revocation_during_creation_prevents_sending(self):
        adapter = NS(_bot=self.bot, send=AsyncMock())
        resolver = runtime.Resolver(adapter, ledger=self.ledger)
        token = request_scope.set(None)
        try:
            with patch.object(runtime, 'broker_call', AsyncMock(side_effect=[profile(), profile(), PermissionError('revoked')])):
                with self.assertRaises(PermissionError):
                    await resolver.deliver(profile(), 'owner', 'send',
                        {'chat_id': '123', 'content': 'done', 'metadata': {'_brai_notifications': True}})
            adapter.send.assert_not_awaited()
        finally:
            request_scope.reset(token)

    async def test_foreign_owner_and_revoked_account_cannot_create_topic(self):
        resolver = runtime.Resolver(NS(_bot=self.bot), ledger=self.ledger)
        token = request_scope.set(None)
        try:
            for returned in (profile(owner='foreign'), PermissionError('revoked')):
                broker = AsyncMock(side_effect=returned) if isinstance(returned, Exception) else AsyncMock(return_value=returned)
                with patch.object(runtime, 'broker_call', broker), self.assertRaises(PermissionError):
                    await resolver.deliver(profile(), 'owner', 'send',
                        {'chat_id': '123', 'content': 'no', 'metadata': {'_brai_notifications': True}})
            self.bot.create_forum_topic.assert_not_awaited()
        finally:
            request_scope.reset(token)

    async def test_native_turn_cannot_use_internal_notification_marker(self):
        adapter = NS(_bot=self.bot, send=AsyncMock())
        resolver = runtime.Resolver(adapter, ledger=self.ledger)
        resolver.turns[101] = {'id': 'turn', 'route': ('123', '')}
        token = request_scope.set('turn')
        try:
            with patch.object(runtime, 'broker_call', AsyncMock(return_value={})), self.assertRaises(PermissionError):
                await resolver.deliver(profile(), 'owner', 'send',
                    {'chat_id': '123', 'content': 'no', 'metadata': {'_brai_notifications': True}})
            self.bot.create_forum_topic.assert_not_awaited()
            adapter.send.assert_not_awaited()
        finally:
            request_scope.reset(token)

    async def test_shutdown_scope_routes_live_group_warning_to_original_author(self):
        from identity.worker import Worker

        class Base:
            def __init__(self, config):
                self.config = config
        module, platform = ModuleType('plugins.platforms.telegram.adapter'), ModuleType('gateway.platforms.base')
        module.TelegramAdapter, platform.SendResult = Base, NS
        active = {**profile(), 'role': 'user', 'generation': 1}
        native = NS(_bot=self.bot, send=AsyncMock(return_value={'success': True, 'message_id': '42'}))
        resolver = runtime.Resolver(native, ledger=self.ledger)
        route = ('-100123', '7')
        self.ledger.admit(active, route, {'thread_id': '7'}, '55')
        resolver.turns[101] = {'id': 'turn', 'route': route, 'metadata': {'thread_id': '7'},
                               'actor': '123', 'auth': ('user', 1), 'replyTo': '55'}
        bridge = Bridge('owner', '123', 101, '/unused',
            lambda owner, action, payload: resolver.deliver(active, owner, action, payload), None)
        bridge.configure_delivery(require_scope=True, authorize_delivery=
            lambda action, payload: resolver.authorize_delivery(active, action, payload))
        class Peer:
            async def call(self, method, params):
                return await bridge.send(**params)
        with patch.dict(sys.modules, {'plugins.platforms.telegram.adapter': module, 'gateway.platforms.base': platform}):
            adapter = make_adapter(NS(), 'telegram', Peer(), None)
        worker = Worker(os.getuid() + 1, 'owner', '123', None)
        task = NS(done=lambda: False)
        worker.active['worker-turn'] = ('session', task, {})
        worker.turn_scopes['worker-turn'] = 'turn'
        async def broker(method, params, **kwargs):
            if method == 'ingress.status':
                return {}
            self.assertEqual((method, params), ('identity.resolve', {'telegramId': '123'}))
            return active
        with patch.object(runtime, 'broker_call', broker):
            with worker.shutdown_notice_scope('session') as allowed:
                self.assertTrue(allowed)
                result = await adapter.send(route[0], 'warning', metadata={'thread_id': '7', '_interim_send': True})
        self.assertTrue(result.success)
        native.send.assert_awaited_once_with(chat_id=route[0], content='warning', reply_to='55',
            metadata={'thread_id': '7', '_interim_send': True})
        self.bot.create_forum_topic.assert_not_awaited()
        task.done = lambda: True
        with worker.shutdown_notice_scope('session') as allowed:
            self.assertFalse(allowed)
        self.assertIsNone(delivery_scope.get())

    async def test_worker_marks_only_background_root_deliveries_through_bridge(self):
        # Исполняется настоящий IpcAdapter/Bridge/Resolver, без отдельного Bot у worker.
        class Base:
            def __init__(self, config):
                self.config = config
        module, platform = ModuleType('plugins.platforms.telegram.adapter'), ModuleType('gateway.platforms.base')
        module.TelegramAdapter, platform.SendResult = Base, NS
        native = NS(_bot=self.bot, send=AsyncMock(return_value={'success': True, 'message_id': '42'}))
        resolver = runtime.Resolver(native, ledger=self.ledger)
        bridge = Bridge('owner', '123', 101, '/unused',
            lambda owner, action, payload: resolver.deliver(profile(), owner, action, payload), None)
        bridge.configure_delivery(require_scope=True, authorize_delivery=
            lambda action, payload: resolver.authorize_delivery(profile(), action, payload))
        class Peer:
            async def call(self, method, params):
                return await bridge.send(**params)
        with patch.dict(sys.modules, {'plugins.platforms.telegram.adapter': module, 'gateway.platforms.base': platform}):
            adapter = make_adapter(NS(), 'telegram', Peer(), None)
        self.assertIsNone(await adapter.create_handoff_thread('123', 'cron job'))
        self.bot.create_forum_topic.assert_not_awaited()
        token = delivery_scope.set(None)
        try:
            with patch.object(runtime, 'broker_call', AsyncMock(return_value=profile())):
                self.assertTrue((await adapter.send('123', 'cron done')).success)
            self.assertTrue(self.ledger.owns(profile(), ('123', '7'), '42', outgoing=True))
        finally:
            delivery_scope.reset(token)


class NativeNotificationTest(unittest.IsolatedAsyncioTestCase):
    async def test_first_contact_never_sends_sethome_but_other_platforms_still_can(self):
        run = native_module('gateway.run')
        platform = native_module('gateway.config').Platform
        note = native_module('gateway.run_turn_prepare').GatewayTurnPrepareMixin._hmwa_first_contact_notes
        runner = NS(_deliver_platform_notice=AsyncMock(), config=NS(get_home_channel=lambda p: None),
                    async_session_store=NS(has_any_sessions=AsyncMock(return_value=True)))
        with (
            patch.object(run, '_home_target_env_var', return_value=None),
            patch('gateway.slash_access.policy_for_runner_source', return_value=NS(can_run=lambda *_: True)),
        ):
            for route in (platform.TELEGRAM, platform.DISCORD):
                await note(runner, NS(platform=route, chat_type='dm', user_id='42'), [], [])
        runner._deliver_platform_notice.assert_awaited_once()
        self.assertIs(runner._deliver_platform_notice.await_args.args[0].platform, platform.DISCORD)

    async def test_group_reply_keeps_its_topic_and_anchor_on_telegram_rejection(self):
        cls = native_module('plugins.platforms.telegram.adapter').TelegramAdapter
        from telegram.error import BadRequest
        for error in ('Message thread not found', 'Message to be replied not found'):
            send = AsyncMock(side_effect=BadRequest(error))
            adapter = object.__new__(cls)
            adapter._reply_to_mode = 'off'
            adapter._thread_kwargs_for_send = lambda *args, **kwargs: {'message_thread_id': 77}
            adapter._link_preview_kwargs = lambda: {}
            adapter._notification_kwargs = lambda _: {}
            adapter._send_chunk_markdown_or_plain = send
            with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'telegram'}):
                result = await adapter._send_chunk_with_retries('-10012', 'Ответ', 0, '70', {'thread_id': '77'},
                                          '77', False, (Exception, BadRequest, TimeoutError))
            self.assertFalse(result.success)
            self.assertFalse(result.retryable)
            send.assert_awaited_once_with('Ответ', {'chat_id': -10012, 'reply_to_message_id': 70,
                                                     'message_thread_id': 77})

    async def test_native_chunk_rejection_preserves_topic_and_never_duplicates_head(self):
        cls = native_module('plugins.platforms.telegram.adapter').TelegramAdapter
        from telegram.error import BadRequest
        ledger = RouteLedger()
        self.addCleanup(ledger.close)
        bot = NS(create_forum_topic=AsyncMock(side_effect=[NS(message_thread_id=7), NS(message_thread_id=8)]))
        topics = NotificationTopics(ledger, lambda: bot)
        calls = []
        partial_mode = False
        async def send(text, kwargs):
            calls.append((text, kwargs.get('message_thread_id')))
            if kwargs.get('message_thread_id') == 7 and (not partial_mode or text == 'tail'):
                raise BadRequest('Message thread not found')
            return NS(message_id=100 + len(calls), chat=NS(id=kwargs['chat_id']),
                      message_thread_id=kwargs['message_thread_id'])

        adapter = object.__new__(cls)
        adapter._reply_to_mode = 'off'
        adapter._chunk_reply_routing = lambda *a: (True, True, None)
        adapter._thread_kwargs_for_send = lambda chat, thread, metadata, **kw: {'message_thread_id': int(thread)}
        adapter._link_preview_kwargs = lambda: {}
        adapter._notification_kwargs = lambda _: {}
        adapter._metadata_thread_id = lambda metadata: metadata['thread_id']
        adapter._record_sent_text = AsyncMock()
        adapter._retrigger_typing = AsyncMock()
        adapter._send_chunk_markdown_or_plain = send

        async def operation(route, metadata):
            with patch.dict(os.environ, BRAI_IDENTITY_MODE='telegram'):
                result = await adapter._send_chunks(route[0], ['head', 'tail'] if partial_mode else ['body'],
                    [], None, metadata, (Exception, BadRequest, TimeoutError))
            return runtime._receipt(result)
        result = await topics.deliver(profile(), '123', operation, text=True)
        self.assertTrue(result['success'])
        self.assertEqual(calls, [('body', 7), ('body', 8)])
        self.assertEqual(bot.create_forum_topic.await_count, 2)
        # Новый профиль: первая часть дошла, вторая получила отказ. Весь текст не повторяется.
        calls.clear()
        partial_mode = True
        other = profile(owner='another')
        bot.create_forum_topic.side_effect = None
        bot.create_forum_topic.return_value = NS(message_thread_id=7)
        result = await topics.deliver(other, '123', operation, text=True)
        self.assertFalse(result['success'])
        self.assertTrue(result['raw_response']['partial_overflow'])
        self.assertEqual(calls, [('head', 7), ('tail', 7)])
        self.assertEqual(bot.create_forum_topic.await_count, 3)

    def test_stream_final_does_not_reclassify_unconfirmed_delivery_as_rejected(self):
        module = native_module('gateway.stream_consumer_fallback')
        ambiguous = module.StreamFallbackMixin._send_failure_may_have_delivered
        for kind in ('delivery_unknown', 'delivery_pending'):
            self.assertTrue(ambiguous(NS(error_kind=kind, retryable=False)))
        self.assertFalse(ambiguous(NS(error_kind='topic_unavailable', retryable=False)))

    async def test_native_silence_only_skips_output_while_waiting_for_incoming_files(self):
        import time

        module = native_module('gateway.run_turn_persistence')
        turn = native_module('gateway.run_turn')
        run = native_module('gateway.run')
        filters = native_module('gateway.response_filters')
        warning = 'Не удалось получить ответ'
        shape = module.GatewayTurnPersistenceMixin._hmwa_shape_agent_response
        runner = NS(_is_intentional_silence=module.GatewayTurnPersistenceMixin._is_intentional_silence,
                    _silence_allowed_for_source=lambda source, kind, expected, result:
                        filters.silence_allowed(kind, expected, agent_result=result))
        source = NS(chat_id='123', thread_id='77', chat_type='dm', platform='telegram')
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        frames = [
            ('Заполни таблицу по двум протоколам', None, 'Жду файлы', False),
            ('Таблица', 'table.xlsx', 'Таблица получена', False),
            ('Это таблица, жди', None, '[SILENT]', True),
            ('Сейчас будут два протокола', None, '[SILENT]', True),
            ('Первый протокол', 'first.docx', 'Жду второй протокол', False),
            ('Второй протокол', 'second.docx', 'Готово MEDIA:result.xlsx', False),
            ('Проверь итог', None, '[SILENT]', False),
        ]
        reports, files = [], []
        with (
            patch.object(run, '_is_gateway_hidden_reasoning_incomplete_turn', return_value=False),
            patch.object(run, '_normalize_empty_agent_response', side_effect=lambda result, response, **kw: response or warning),
            patch.object(run, '_sanitize_gateway_final_response', side_effect=lambda platform, response: response),
            patch.object(run, '_should_clear_resume_pending_after_turn', return_value=False),
            patch.object(turn, '_unexpected_silence_reply', return_value=warning),
            patch.object(runtime, 'broker_call', new_callable=AsyncMock) as broker,
        ):
            broker.side_effect = lambda method, data, **options: {'paths': data.get('paths', [])}
            for index, (text, file, result, waiting) in enumerate(frames, start=150):
                path = '/ingress/' + file if file else None
                event = NS(source=source, text=text, message_id=str(index), reply_expected=True,
                           message_type='document' if path else 'text', media_urls=[path] if path else [],
                           _brai_identity_inputs=[{'path': path, 'itemId': str(index)}] if path else [])
                prepared = await resolver.prepare(profile(), event)
                display, silent, _ = await shape(runner, {'final_response': result}, source, [],
                    NS(session_id='session'), 'same-topic', None, 1, 'session', 'telegram', time.time(),
                    persist_user_display_kind='human', reply_expected=prepared['reply_expected'])
                self.assertIs(silent, waiting)
                if not silent:
                    reports.append(display)
                files.extend(Path(media).name for media in prepared.get('media_urls', []))
        self.assertEqual(files, ['table.xlsx', 'first.docx', 'second.docx'])
        self.assertEqual(reports, ['Жду файлы', 'Таблица получена', 'Жду второй протокол',
                                   'Готово MEDIA:result.xlsx', warning])

    def test_native_home_and_cron_ignore_stale_thread_without_network(self):
        module = native_module('gateway.config')
        delivery = native_module('cron.scheduler_delivery')
        platform = module.Platform.TELEGRAM
        config = module.GatewayConfig()
        with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'worker', 'BRAI_IDENTITY_TELEGRAM_ID': '123'}):
            self.assertEqual(config.get_home_channel(platform).chat_id, '123')
            config.platforms[platform] = module.PlatformConfig(
                home_channel=module.HomeChannel(platform=platform, chat_id='456', name='Fixture', thread_id='deleted'))
            self.assertEqual(config.get_home_channel(platform).chat_id, '456')
            self.assertIsNone(config.get_home_channel(platform).thread_id)
            with (
                patch.object(delivery, '_get_config_home_channel', return_value=config.get_home_channel(platform)),
                patch.object(delivery, '_env_home_target_chat_id', return_value='foreign'),
                patch.object(delivery, '_home_env_lookup', return_value='stale'),
            ):
                self.assertEqual(delivery._get_home_target_chat_id('telegram'), '456')
                self.assertIsNone(delivery._get_home_target_thread_id('telegram'))
        with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'ordinary'}):
            self.assertEqual(config.get_home_channel(platform).thread_id, 'deleted')


if __name__ == '__main__':
    unittest.main()
