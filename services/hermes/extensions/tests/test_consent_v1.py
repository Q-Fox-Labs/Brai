# ABOUTME: Проверяет передачу согласований между шлюзом, инструментом и хранилищем Hermes 1.
# ABOUTME: Профили создаются на время теста, модель, распознавание и сеть не используются.
import asyncio
import os
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch


@unittest.skipUnless(os.environ.get("BRAI_NATIVE_ENGINE") and
                     (Path(os.environ.get("BRAI_NATIVE_ENGINE", "")) / "approval/gate.py").is_file(),
                     "Нужна тестовая сборка Hermes 1")
class ConsentTests(unittest.TestCase):
    def setUp(self):
        from approval import gate
        from persistence_assembly import open_persistence, profile_scope
        from tools import approval_conversation as consent

        self.gate = gate
        self.consent = consent
        self.enterContext(patch.object(gate.approval_context, "_get_approval_config",
                                       return_value={"interaction": "conversation"}))
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.db = self.enterContext(open_persistence(profile_scope(home=self.root / "alice"), eager=True))
        self.source = SimpleNamespace(platform=SimpleNamespace(value="telegram"), profile="alice",
                                      chat_id="chat", thread_id="topic", user_id="owner")
        self.key = consent.conversation_key(self.source)

    def test_owner_only_and_no_ambient_fallback(self):
        from persistence_assembly import open_persistence, profile_scope
        other = self.enterContext(open_persistence(profile_scope(home=self.root / "bob"), eager=True))
        profiles = {"alice": self.db, "bob": other}
        store = SimpleNamespace(_persistence_for_key=profiles.get, _db_for_key=Mock(side_effect=AssertionError))
        resolve = self.consent.session_database
        first = self.consent.Store(resolve(store, "alice"))
        first.record_request(self.key, "owner", "input", "личная заявка")
        second = self.consent.Store(resolve(store, "bob"))
        self.assertEqual(second.requests(self.key, "owner"), [])
        self.assertIsNone(resolve(store, "missing"))
        self.assertEqual(first.requests(self.key, "owner")[0]["text"], "личная заявка")
        self.db.close()
        with self.assertRaises(RuntimeError):
            first.requests(self.key, "owner")

    def test_background_manual_and_incomplete_review_do_not_auto_approve(self):
        gate = self.gate
        with patch.object(self.consent, "gate", side_effect=AssertionError("Нельзя одобрить автоматически")):
            for pattern, fork in [("normal", "background"), (next(iter(gate.SMART_MANUAL_ONLY_DESCRIPTIONS)), ""),
                                  (gate._SCAN_INCOMPLETE_DESCRIPTION, "")]:
                with self.subTest(pattern=pattern), patch("agent.turn_facade.detached_fork_origin", return_value=fork):
                    result = gate._human_decision(
                        gate._COMMAND_GATE, command="fixture", description="fixture", pattern_key=pattern,
                        pattern_keys=[pattern], session_key="chat", approval_callback=None, is_cli=False,
                        is_gateway=True, is_ask=False, smart=True)
                    self.assertFalse(result["approved"])

    def test_voice_answer_is_bound_to_one_delivered_question(self):
        from gateway import run_inbound_transcription as voice
        from gateway.run_inbound import GatewayInboundMixin

        runner = object.__new__(GatewayInboundMixin)
        runner.session_store = SimpleNamespace(_persistence_for_key=lambda key: self.db)
        runner._session_key_for_source = lambda source: "session"
        runner._delivery_adapter_for = lambda source: None
        runner._should_echo_stt_transcripts = lambda: False
        runner._prepend_media_prefix = lambda note, text: note + text
        path = self.root / "synthetic.ogg"
        path.write_bytes(b"fixture")
        runner._pending_event_audio_paths = lambda event: [str(path)]
        runner._transcribe_one_clip = AsyncMock(return_value=("да", "ответ"))
        consent = self.consent
        store = consent.Store(self.db)
        review = dict(decision="needs_consent", effects_known=True, risk="destructive",
                      target="Файл", consequences="Удаление файла.", reason="Требуется согласие.")
        with consent.turn_scope(self.db, self.source, "session", "Проверь", "1"), \
                consent.tool_scope("terminal", {}, "tool"), patch.object(consent, "review_action", return_value=review):
            self.assertEqual(consent.gate("fixture")["status"], "needs_consent")
        question = store.query(self.key)
        store.delivered(question["id"], "2")
        event = SimpleNamespace(source=self.source, text="", message_id="3", reply_to_message_id="2")

        async def answer():
            self.assertIsNone(await consent.gateway_input_prepared(runner, event, event))
            replacement = SimpleNamespace(source=self.source, text="Служебное представление", message_id="3")
            self.assertIsNone(await consent.gateway_input_prepared(runner, replacement, event))
            runner._transcribe_one_clip.return_value = ("нет", "повтор")
            await runner._enrich_inbound_voice(replacement, self.source, replacement.text, [str(path)])

        with patch.object(voice, "stt_enabled_for_turn", return_value=True):
            asyncio.run(answer())
        runner._transcribe_one_clip.assert_awaited_once()
        row = store.query(self.key)
        self.assertEqual((row["id"], row["status"], row["answer_id"]), (question["id"], "authorized", "3"))
        self.assertEqual(store.requests(self.key, "owner")[-1]["text"], "да")

    def test_no_pending_question_when_the_background_channel_is_closed(self):
        from approval import notify_lease
        gate = self.gate
        with patch.object(self.consent, "gate", side_effect=AssertionError("Некому доставить вопрос")):
            result = notify_lease.run(notify_lease.acquire("session"), lambda: gate._human_decision(
                gate._COMMAND_GATE, command="fixture", description="fixture", pattern_key="test",
                pattern_keys=["test"], session_key="session", approval_callback=None, is_cli=False,
                is_gateway=True, is_ask=False, smart=True))
        self.assertEqual(result["outcome"], "notify_failed")
        self.assertFalse(result["approved"])

    def test_question_replaced_during_plain_gateway_send(self):
        from gateway.platforms.base import BasePlatformAdapter
        store = self.consent.Store(self.db)
        event = SimpleNamespace(source=self.source, reply_anchor_override="input",
                                _brai_consent_delivery=(self.db, self.key, "owner"))
        with self.consent.turn_scope(self.db, self.source, "session", "Проверь", "1") as scope:
            old = store.prepare(scope, {"path": "first"}, {}, "Разрешаете?")

            async def send(*args, **kwargs):
                store.invalidate(old["id"])
                store.prepare(scope, {"path": "second"}, {}, "Разрешаете?")
                return SimpleNamespace(success=True, message_id="answer"), None

            adapter = SimpleNamespace(send_final_ledgered=send)
            asyncio.run(BasePlatformAdapter._send_final_text(
                adapter, event, "session", old["question"], {}, False, 0, Mock()))
        row = store.query(self.key)
        self.assertNotEqual(old["id"], row["id"])
        self.assertIsNone(row["delivered_at"])

    def test_terminal_guard_uses_selected_mount(self):
        from tools import terminal_tool as terminal
        import brai_files
        self.enterContext(patch.object(brai_files, 'before_tool', side_effect=lambda _name, args, **_: args))
        host = "/home/fixture"
        first = SimpleNamespace(host_cwd=host, host_cwd_mount="/first")
        selected = SimpleNamespace(host_cwd=host, host_cwd_mount="/second")
        plan = SimpleNamespace(env_type="docker", cwd=host, effective_task_id="fixture",
                               effective_timeout=1, config={}, host_cwd=host)
        with patch.dict(terminal._active_environments, {"a": first, "b": selected}, clear=True), \
                patch.object(terminal, "_plan_execution", return_value=plan), \
                patch.object(terminal, "_acquire_env", return_value=selected), \
                patch.object(terminal, "_pre_exec_block", return_value=None), \
                patch.object(terminal, "_run_approval_guards", side_effect=terminal._Rejected("blocked")), \
                patch.object(self.consent, "execution_context") as context:
            result = terminal.terminal_tool("fixture", task_id="fixture", workdir=host + "/reports")
        self.assertEqual(result, "blocked")
        context.assert_called_once_with("/second/reports", "docker")
