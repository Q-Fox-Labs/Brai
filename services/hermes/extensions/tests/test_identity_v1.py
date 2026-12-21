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
