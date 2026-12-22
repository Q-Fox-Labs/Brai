# ABOUTME: Проверяет изменённые точки Hermes v1.0.8 на синтетическом локальном профиле.
# ABOUTME: Подменяет Telegram, авторизацию и модель локальными объектами теста.
import asyncio
from concurrent.futures import Future
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock, patch
import sqlite3
import tempfile
import unittest


@unittest.skipUnless(os.environ.get('BRAI_UPGRADE_ENGINE'), 'Нужна полная сборка Hermes v1')
class NativeIdentityTests(unittest.IsolatedAsyncioTestCase):

    async def test_worker_keeps_process_stop_handlers_after_gateway_start(self):
        import signal
        from gateway.run_bootstrap import _start_gateway_install_signal_handlers
        for mode in ('worker', 'telegram', ''):
            with self.subTest(mode=mode), patch.dict(os.environ, BRAI_IDENTITY_MODE=mode):
                loop = Mock()
                stop, restart = Mock(), Mock()
                _start_gateway_install_signal_handlers(loop, stop, restart)
                installed = {call.args[0]: call.args[1] for call in loop.add_signal_handler.call_args_list}
                for sig in (signal.SIGTERM, signal.SIGINT):
                    if mode == 'worker':
                        self.assertNotIn(sig, installed)
                    else:
                        self.assertIs(installed[sig], stop)
                if hasattr(signal, 'SIGUSR1'):
                    self.assertIs(installed[signal.SIGUSR1], restart)

    async def test_long_shared_ingress_reply_uses_one_rich_send(self):
        from plugins.platforms.telegram.adapter import TelegramAdapter
        adapter = object.__new__(TelegramAdapter)
        adapter._reply_to_mode = 'first'
        receipt = {'message_id': 2621, 'chat': {'id': 42}, 'message_thread_id': 7}
        adapter._bot = SimpleNamespace(do_api_request=AsyncMock(return_value=receipt))
        adapter._send_flood_cooldown_remaining = lambda _chat: None
        adapter._chat_outbound_slot_remaining = lambda _chat: 0
        adapter._hold_chat_outbound_slot = lambda _chat: None
        adapter._record_sent_text = AsyncMock()
        thread = {'thread_id': '7', 'direct_messages_topic_id': '7', 'telegram_dm_topic_reply_fallback': True}
        with patch.dict(os.environ, BRAI_IDENTITY_MODE='telegram'):
            result = await adapter._send_text_locked('42', 'Я' * 5536, None, thread)
        self.assertTrue(result.success)
        self.assertEqual(result.message_id, '2621')
        adapter._bot.do_api_request.assert_awaited_once()
        args = adapter._bot.do_api_request.await_args
        self.assertEqual(args.args[0], 'sendRichMessage')
        self.assertEqual(args.kwargs['api_kwargs']['message_thread_id'], 7)
        adapter._bot.do_api_request.reset_mock()
        receipt['message_thread_id'] = 8
        with patch.dict(os.environ, BRAI_IDENTITY_MODE='telegram'):
            result = await adapter._send_text_locked('42', 'Я' * 5536, None, thread)
        self.assertFalse(result.success)
        adapter._bot.do_api_request.assert_awaited_once()

    async def test_album_lanes_and_update_ownership_are_preserved(self):
        from gateway.config import Platform
        from gateway.platforms.event import MessageEvent
        from gateway.session import SessionSource
        from plugins.platforms.telegram.adapter import TelegramAdapter
        adapter = object.__new__(TelegramAdapter)
        adapter._brai_identity_merge_batch = Mock()
        def event(sender):
            src = SessionSource(platform=Platform.TELEGRAM, chat_id='-1', chat_type='group',
                                user_id=sender, thread_id='7')
            return MessageEvent(text='Caption', source=src)
        first, sibling, other = event('11'), event('11'), event('22')
        pending = {}
        first._brai_identity_inputs = [{'itemId': 'first'}]
        sibling._brai_identity_inputs = [{'itemId': 'second'}]
        other._brai_identity_inputs = [{'itemId': 'other'}]
        from files import transport
        self.enterContext(patch.dict('sys.modules', brai_files=transport))
        with patch.dict(os.environ, BRAI_IDENTITY_MODE='telegram'):
            first_key = adapter._merge_into_pending(pending, 'same-album', first)
            self.assertEqual(first_key, adapter._merge_into_pending(pending, 'same-album', sibling))
            self.assertNotEqual(first_key, adapter._merge_into_pending(pending, 'same-album', other))
        adapter._brai_identity_merge_batch.assert_called_once_with(first, sibling)
        self.assertEqual(list(pending.values()), [first, other])
        self.assertEqual(first._brai_identity_inputs, [{'itemId': 'first'}, {'itemId': 'second'}])

    async def test_queued_failure_cannot_overwrite_the_delivered_partial(self):
        from gateway.config import Platform
        from gateway.run import GatewayRunner
        runner = object.__new__(GatewayRunner)
        runner._record_room_silence_decision = AsyncMock()
        runner._pop_post_delivery_callback = Mock(return_value=None)
        runner._send_queued_final_text = AsyncMock(return_value=SimpleNamespace(success=True))
        runner._is_intentional_silence = lambda *_: False
        runner._run_agent_stream_confirmed_final_delivery = lambda *_a, **_kw: False
        stream = SimpleNamespace(message_id='221', has_durably_delivered_text=lambda text: text == 'Уже показано')
        adapter = SimpleNamespace(edit_message=AsyncMock(), extract_media=lambda text: ([], text))
        ctx = SimpleNamespace(mute_notification_reply=False, session_key='s', stream_consumer_holder=[stream],
            source=SimpleNamespace(platform=Platform.TELEGRAM, chat_id='42'), _status_thread_metadata={},
            event_message_id='12', inbound_message_id='12', run_generation=1,
            persist_user_display_kind='human', reply_expected=True)
        result = dict(failed=True, failure_reason='timeout', brai_delivered_partial='Уже показано')
        await runner._run_agent_deliver_first_response(ctx, adapter, result, result, None)
        self.assertTrue(result['_brai_failure_notice_delivered'])
        adapter.edit_message.assert_not_awaited()
        runner._send_queued_final_text.assert_awaited_once()
        text = runner._send_queued_final_text.await_args.args[2]
        self.assertIn('вовремя', text)
        self.assertNotIn('Уже показано', text)

    async def test_album_keeps_names_before_merge(self):
        from files import transport
        from gateway.config import Platform
        from gateway.platforms.event import MessageEvent
        from gateway.session import SessionSource
        from plugins.platforms.telegram import adapter as plugin
        adapter = object.__new__(plugin.TelegramAdapter)
        pending = {}
        async def enqueue(instance, key, event):
            instance._merge_into_pending(pending, key, event)
        with (patch.dict(os.environ, BRAI_IDENTITY_MODE='telegram'), patch.dict('sys.modules', brai_files=transport),
              patch.object(plugin, 'queue_media_group_event', enqueue)):
            for number in (101, 102):
                source = SessionSource(platform=Platform.TELEGRAM, chat_id='-1', chat_type='group',
                                       user_id='11', thread_id='7')
                raw = SimpleNamespace(media_group_id='album', document=SimpleNamespace(file_name=f'Имя {number}.png'))
                event = MessageEvent(text='Фото', source=source, message_id=str(number), raw_message=raw,
                                     media_urls=[f'/tmp/{number}.png'], media_types=['image/png'])
                await adapter._queue_media_group_event('album', event)
        combined, = pending.values()
        self.assertEqual([item['filename'] for item in combined._brai_identity_inputs], ['Имя 101.png', 'Имя 102.png'])

    async def test_photo_burst_uses_one_file_set_per_sender(self):
        from files import transport
        from gateway.config import Platform
        from gateway.platforms.event import MessageEvent
        from gateway.session import SessionSource
        from plugins.platforms.telegram.adapter import TelegramAdapter
        adapter = object.__new__(TelegramAdapter)
        pending = adapter._pending_photo_batches = {}
        raw = SimpleNamespace(media_group_id=None)
        with patch.dict(os.environ, BRAI_IDENTITY_MODE='telegram'), patch.dict('sys.modules', brai_files=transport):
            for number, sender in ((101, '11'), (102, '11'), (103, '22')):
                source = SessionSource(platform=Platform.TELEGRAM, chat_id='-1', chat_type='group',
                                       user_id=sender, thread_id='7')
                event = MessageEvent(text='Фото', source=source, message_id=str(number),
                                     media_urls=[f'/tmp/{number}.jpg'], media_types=['image/jpeg'])
                key = transport.prepare_photo_batch(adapter, event, raw)
                self.assertFalse(await transport.capture(adapter, event))
                self.assertEqual(adapter._merge_into_pending(pending, key, event), key)
        groups = [[item['groupId'] for item in ev._brai_identity_inputs] for ev in pending.values()]
        self.assertEqual(groups, [['101', '101'], ['103']])

    async def test_shared_ingress_keeps_ownership_of_text_before_photo(self):
        from gateway.platforms.event import MessageType
        from plugins.platforms.telegram.telegram_text_photo_pairing import claim_pending_text, absorb_claimed_text
        for generation in (1, 2):
            with self.subTest(generation=generation), patch.dict(os.environ, BRAI_IDENTITY_MODE='telegram'):
                message = SimpleNamespace(photo=True, from_user=SimpleNamespace(id=7))
                pending = SimpleNamespace(sender_id=lambda: '7', message_type=MessageType.TEXT, media_urls=[],
                                          text='Вопрос', _brai_release_updates=[11], _brai_release_binding=(7, 1))
                image = SimpleNamespace(text='Подпись', _brai_release_updates=[12],
                                        _brai_release_binding=(7, generation))
                task = Mock()
                adapter = SimpleNamespace(_text_batch_key=lambda _: 'chat', _pending_text_batches={'chat': pending},
                                          _pending_text_batch_tasks={'chat': task})
                claim_pending_text(adapter, message, image)
                absorb_claimed_text(adapter, message, image)
                self.assertIs(adapter._pending_text_batches['chat'], pending)
                self.assertFalse(hasattr(pending, '_photo_claim'))
                self.assertEqual((image.text, image._brai_release_updates), ('Подпись', [12]))
                task.cancel.assert_not_called()

    async def test_native_recovery_respects_the_worker_fence(self):
        from contextlib import nullcontext
        from gateway.run_runtime import recover_profile_native_sessions
        allowed = SimpleNamespace(chat_id='1')
        paused = SimpleNamespace(chat_id='2')
        runner = SimpleNamespace(_brai_identity_recovery_allowed=lambda source: source is allowed)
        authority = SimpleNamespace(profile_id='test', recover_native_sessions=AsyncMock(return_value={'ok': 'scheduled'}))
        live = [('ok', allowed, None)]
        blocked = [('blocked', paused, None)]
        with (
            patch.dict(os.environ, BRAI_IDENTITY_MODE='worker'),
            patch('gateway.session_authorities.owner_scope', side_effect=lambda _: nullcontext()),
            patch('gateway.run_runtime._native_recovery_bindings', return_value=({'ok', 'blocked'}, live + blocked)),
            patch('gateway.session_detached.recover_detached_sessions') as detached,
        ):
            self.assertEqual(await recover_profile_native_sessions(runner, authority), {'ok': 'scheduled'})
        authority.recover_native_sessions.assert_awaited_once_with(live)
        detached.assert_not_called()

    async def test_public_start_facade_forwards_identity_callbacks(self):
        from gateway.run import start_gateway
        factory, startup, ready = Mock(), AsyncMock(), AsyncMock()
        with patch('gateway.run_bootstrap.start_gateway', new_callable=AsyncMock, return_value=True) as boot:
            self.assertTrue(await start_gateway(runner_factory=factory, startup_gate=startup, operational_ready=ready))
        boot.assert_awaited_once_with(None, False, 0, False, False, False, runner_factory=factory,
                                    startup_gate=startup, operational_ready=ready)

    async def test_disabled_ingress_cron_is_an_empty_source(self):
        from gateway.run_bootstrap import _start_gateway_start_cron_and_housekeeping
        runner = SimpleNamespace()
        with patch.dict(os.environ, BRAI_IDENTITY_MODE='telegram'):
            stop, provider, cron, housekeeping = _start_gateway_start_cron_and_housekeeping(runner)
        try:
            self.assertTrue(runner._brai_release_cron_supported)
            self.assertEqual(type(provider).__name__, '_DisabledCron')
        finally:
            stop.set()
            cron.join()
            housekeeping.join()

    async def test_quota_finalization_and_abandoned_recovery_do_not_wake_parent(self):
        from agent.subagents import background
        from persistence_assembly import profile_scope, store_location
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, HERMES_HOME=home), patch('hermes_constants.is_brai_managed_worker', return_value=True):
            first = {'delegation_id': 'quota', 'role': 'cron_run', 'session_key': 'origin', 'dispatched_at': 1,
                     'status': 'running'}
            last = {'delegation_id': 'lost', 'role': 'cron_run', 'session_key': 'origin', 'dispatched_at': 1}
            with patch.object(background, '_records', {'quota': first}):
                background._persist_dispatch(first)
                background._persist_dispatch(last)
                with patch.object(background, '_push_completion_event') as wake:
                    background._finalize('quota', {'status': 'completed', '_brai_quota_no_wake': True}, 'completed')
                wake.assert_not_called()
                with patch.object(background, '_owner_liveness', return_value=lambda *_: False):
                    self.assertEqual(background.recover_abandoned_delegations(), 1)
            store = str(store_location(profile_scope()))
            with sqlite3.connect('file:' + store + '?mode=ro', uri=True) as conn:
                self.assertEqual(conn.execute(
                    'SELECT delegation_id,state,delivery_state,event_json FROM async_delegations ORDER BY delegation_id'
                ).fetchall(), [('lost', 'unknown', 'dropped', None), ('quota', 'completed', 'dropped', None)])


if __name__ == '__main__':
    unittest.main(verbosity=2)
