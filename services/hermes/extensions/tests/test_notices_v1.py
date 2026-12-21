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
