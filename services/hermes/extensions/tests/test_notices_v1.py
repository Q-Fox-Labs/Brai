# ABOUTME: Проверяет перенос через фактические точки входа Hermes 1.0.8.
# ABOUTME: Использует локальную доску с вымышленной задачей и заглушку доставки.
import asyncio
from pathlib import Path
from types import SimpleNamespace

import os
import tempfile
import unittest

if not os.environ.get('BRAI_UPGRADE_ENGINE'):
    raise unittest.SkipTest('Нужна полная сборка Hermes v1')

from agent.turn_failure_copy import untyped_failed_turn_display_kind
from agent.turn_recovery_autorecover import ladder_notice
from gateway.platforms.base import BasePlatformAdapter
from gateway.run_turn_persistence import GatewayTurnPersistenceMixin
from gateway.russian_failure_notice import prepare_turn_result
from hermes_cli import kanban_db, kanban_db_connect
from hermes_cli.kanban import run_slash

class Runner(GatewayTurnPersistenceMixin):
    delivered_voice = None

    def _delivery_adapter_for(self, source):
        return None

    def _voice_realtime_controller_for_event(self, event):
        return None

    def _should_send_voice_reply(self, *args, **kwargs):
        return True

    async def _send_voice_reply(self, event, response):
        self.delivered_voice = response

async def check_delivery():
    runner = Runner()
    event, source, entry = SimpleNamespace(internal=False), SimpleNamespace(platform="telegram"), SimpleNamespace(session_id="test")
    result = {
        "failed": True, "failure_reason": "timeout", "already_sent": True, "error": "RAW",
        "brai_delivered_partial": "начало ответа", "messages": [{"role":"tool"}],
    }
    ending = await runner._hmwa_deliver_turn_response(event, source, entry, "route", 1, result, [], "RAW", "", False)
    assert ending == runner.delivered_voice
    assert ending.count("начало ответа") == 1 and "вовремя" in ending and "действия" in ending and "RAW" not in ending
    result["brai_partial_already_delivered"] = True
    ending = await runner._hmwa_deliver_turn_response(event, source, entry, "route", 1, result, [], "RAW", "", False)
    assert "начало ответа" not in ending and "вовремя" in ending
    result["_brai_failure_notice_delivered"] = True
    assert await runner._hmwa_deliver_turn_response(event, source, entry, "route", 1, result, [], "RAW", "", False) is None


class NoticeTests(unittest.TestCase):
    def test_partial_voice_failure(self):
        asyncio.run(check_delivery())

    def test_user_messages_and_worker_context(self):
        path = Path(self.enterContext(tempfile.TemporaryDirectory())) / 'board.db'
        turn = prepare_turn_result({"interrupted": True, "final_response": "Operation interrupted: handling API error (test)"}, None)
        assert turn["brai_interruption_notice"] is True and "прервалась" in turn["final_response"]
        assert "через 30 сек." in ladder_notice(object(), wait_s=30, cycle=2, total=3)
        assert untyped_failed_turn_display_kind("assistant", "This turn did not complete. Some actions may already have run; verify their effects before resending.") == "failed_turn"
        assert "Название задачи" in run_slash("create -h")
        assert "Неизвестные параметры" in run_slash("list --bad-arg")
        assert BasePlatformAdapter.strip_media_directives_for_display("Начало\n\nBRAI_FILES: report\nMEDIA:artifact:report.csv\n[Таблица](artifact:report.csv)").strip() == "Начало\n\nТаблица"
        kanban_db_connect.init_db(path)
        with kanban_db_connect.connect_closing(path) as db:
            task_id = kanban_db.create_task(db, title="Проверка", body="Текст примера", workspace_kind="scratch")
            human = kanban_db.build_worker_context(db, task_id, human_ru=True)
            worker = kanban_db.build_worker_context(db, task_id)
            assert "Текст примера" in human and "Текст примера" in worker
            assert "Задача" in human and "Kanban task" in worker


class AdmissionNoticeTests(unittest.IsolatedAsyncioTestCase):
    def assert_user_notice(self, message):
        """Служебные ответы не раскрывают технические имена и коды."""
        self.assertRegex(message, '[А-Яа-яЁё]')
        self.assertNotRegex(message, '[A-Za-z_/]')

    async def test_refusal_before_commit(self):
        from unittest.mock import AsyncMock
        from gateway.session_ingress import AuthorityRefusal, admit_message, ADMITTED_REQUEST_CONFLICT
        for reason, field in [('invalid_params', 'metadata'), ('invalid_params', 'text'),
                              ('runtime_draining', None), ('queue_full', None),
                              ('admission_conflict', ADMITTED_REQUEST_CONFLICT['field'])]:
            with self.subTest(reason=reason, field=field):
                authority = SimpleNamespace(runner=SimpleNamespace(_draining=True),
                    admit_native=AsyncMock(side_effect=AuthorityRefusal(reason, field=field)))
                notice = await admit_message(authority, SimpleNamespace(message_id='1'))
                self.assert_user_notice(notice)
                if reason == 'invalid_params':
                    self.assertIn('Не удалось принять', notice)

    async def test_failure_after_commit(self):
        import threading
        from unittest.mock import patch
        from gateway.session_authority import SessionAuthority
        authority = SimpleNamespace(executing={'topic': True})
        live = SimpleNamespace(review=None, event_stream=SimpleNamespace(lock=threading.Lock()))
        with patch('gateway.session_open.settled', side_effect=ValueError('gateway.log')), self.assertLogs('gateway.session_authority', 'ERROR'):
            reply, status = await SessionAuthority._execute_claimed(authority, SimpleNamespace(session_id='topic'),
                                                                   live, {'admission_id': 'synthetic'})
        self.assertEqual(status, 'failed')
        self.assertFalse(authority.executing)
        self.assert_user_notice(reply)
        self.assertIn('проверьте результат', reply)

    async def test_pause_retains_message_and_hides_reason(self):
        from gateway.session_ingress import pause_notice
        for reason in ['runtime_draining', 'session_busy', 'unknown_execution', 'permission_denied']:
            with self.subTest(reason=reason):
                live = SimpleNamespace(pause_notified=False)
                reply = pause_notice(SimpleNamespace(sessions={'topic': live}), SimpleNamespace(session_id='topic'), reason)
                self.assert_user_notice(reply)
                self.assertIn('сохранено', reply.lower())

    async def test_telegram_resolution_hides_raw_failure(self):
        from gateway.config import Platform
        from gateway.run_turn_runner import _resolution_failure_reply
        from persistence.core.errors import AuthorityRefusal
        for error in [AuthorityRefusal('invalid_params', field='metadata'),
                      AuthorityRefusal('launch_credentials_unavailable', field='secret')]:
            reply, reason, retryable = _resolution_failure_reply(error, Platform.TELEGRAM)
            self.assert_user_notice(reply)
            self.assertTrue(reason)
            self.assertFalse(retryable)
            self.assertIn('администратору', reply)

    async def test_telegram_media_notice_keeps_filename_without_reason(self):
        from unittest.mock import Mock, patch
        from gateway.run_inbound_native_media import _notify_skipped
        turn = Mock()
        adapter = turn._runner._delivery_adapter_for.return_value
        with patch('gateway.bot_peer_notices.automatic_notices_allowed', return_value=True):
            _notify_skipped(turn, [('/tmp/запись', 'internal diagnostic')])
        reply = adapter.send.call_args.args[1]
        self.assertIn('запись', reply)
        self.assert_user_notice(reply)

    async def test_reference_refusal_keeps_telegram_topic_and_anchor(self):
        from unittest.mock import AsyncMock, Mock, patch
        from gateway.config import Platform
        from gateway.run_inbound import GatewayInboundMixin
        from gateway.session_context_refs import authored_reference_context
        runner = Mock()
        runner._expand_inbound_context_references = GatewayInboundMixin._expand_inbound_context_references.__get__(runner)
        adapter = runner._delivery_adapter_for.return_value
        adapter.send = AsyncMock()
        source = SimpleNamespace(platform=Platform.TELEGRAM, chat_id='42', thread_id='7', chat_type='dm')
        event = SimpleNamespace(message_id='71', text='@file:пример')
        with patch('gateway.session_context_refs.inbound_references', return_value=('', 'raw refusal')), \
                patch('gateway.bot_peer_notices.automatic_notices_allowed', return_value=True):
            self.assertIsNone(await authored_reference_context(runner, event, source, 'session', event.text))
        adapter.send.assert_awaited_once()
        self.assert_user_notice(adapter.send.call_args.args[1])
        self.assertEqual(adapter.send.call_args.kwargs['reply_to'], '71')
        self.assertEqual(adapter.send.call_args.kwargs['metadata']['thread_id'], '7')

    async def test_picker_and_download_errors_hide_exceptions(self):
        from contextlib import nullcontext
        from unittest.mock import AsyncMock, Mock, patch
        from plugins.platforms.telegram import adapter as telegram
        adapter = object.__new__(telegram.TelegramAdapter)
        callback = AsyncMock(side_effect=TimeoutError('gateway.log'))
        adapter._choice_picker_state = {'42': {'choices': [{'value': 'value'}], 'on_choice_selected': callback}}
        adapter._model_picker_state = {}
        adapter._edit_result_text = AsyncMock()
        query = Mock()
        with patch.object(telegram, 'answer_callback', AsyncMock()), self.assertLogs(telegram.logger, 'ERROR'):
            await adapter._handle_choice_picker_callback(query, 'cp:0', '42')
            await adapter._picker_switch(query, '42', 'model', 'provider', callback)
        self.assertEqual(adapter._edit_result_text.await_count, 2)
        for call in adapter._edit_result_text.await_args_list:
            self.assert_user_notice(call.args[1])
        adapter._media_delivery_scope = lambda source: nullcontext()
        adapter.warning_text = lambda text: text
        adapter._accept_update = Mock()
        message = AsyncMock()
        event = SimpleNamespace(source=None, text='')
        await adapter._surface_media_cache_failure(message, event, 'photo', TimeoutError('gateway.log'))
        self.assert_user_notice(message.reply_text.call_args.args[0])

    async def test_mail_callback_does_not_reveal_missing_script_or_verb(self):
        from unittest.mock import AsyncMock, Mock, patch
        from plugins.platforms.telegram import adapter as telegram
        adapter = object.__new__(telegram.TelegramAdapter)
        adapter.platform = telegram.Platform.TELEGRAM
        adapter._callback_authorized = AsyncMock(return_value=True)
        with patch.object(telegram, 'answer_callback', AsyncMock()) as answer, \
                patch('hermes_constants.get_hermes_home', return_value=Path(self.enterContext(tempfile.TemporaryDirectory()))), \
                self.assertLogs(telegram.logger, 'ERROR'):
            for verb in ('vip', 'unknown'):
                await adapter._handle_gmail_triage_callback(Mock(), f'gt:{verb}:test', {})
                self.assert_user_notice(answer.call_args.args[1])
