# ABOUTME: Проверяет расписание профилей, единственный обход и восстановление после передачи.
# ABOUTME: Синтетические данные не требуют Telegram, подписки или пользовательских записей.
import json
import tempfile
import unittest
from pathlib import Path

from services.watcher.context import build_context, INSTRUCTIONS
from services.watcher.observe import observe, reference
from services.watcher.schedule import slot_start, wake_reasons
from services.watcher.store import Store


class Ports:
    reserve = 8
    def __init__(self):
        self.calls = []
        self.batches = {}
        self.answers = []
    def sources(self):
        return [{"id": source} for source in self.batches]
    def read(self, source, pos):
        self.calls.append((source["id"], pos))
        result = self.batches[source["id"]]
        if isinstance(result, Exception):
            raise result
        return result if pos is None else {"position": pos, "entries": []}
    count = staticmethod(lambda msgs: sum(len(m["content"]) for m in msgs))
    summarize = staticmethod(lambda msgs: "Сводка")
    state_fits = staticmethod(lambda text: True)
    def analyze(self, messages):
        self.answers.append(messages)
        find = []
        for m in messages[1:]:
            if m["content"].startswith('{"data"'):
                datum = json.loads(m["content"])
                find.append({"text":"Изменился срок", "refs":[datum["key"]], "related":None})
        return json.dumps({"state":"Жду решения", "findings":find, "next_check":None})


class WatcherTest(unittest.TestCase):
    def test_profile_slots(self):
        self.assertEqual([slot_start(1501, i, 10) for i in range(3)], [1500,1650,1800])
        self.assertEqual(slot_start(27, 24, 25), 1440)
        self.assertNotIn("active", wake_reasons(10800,0,None,"w","UTC",False,False))

    def test_checkpoint_ingest_and_outbox(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Store(tmp)
            ports = Ports()
            ports.batches["dialogues"] = {"position":"one","entries":[{"ref":"T1","version":"v1","text":"дата"}]}
            result = observe(state, ports, 3600, 3600, "UTC", 3520)
            self.assertEqual(result["findings"], 1)
            self.assertEqual(len(ports.calls), 1)
            self.assertEqual(state.checkpoint(), "Жду решения")
            finding, = state.ready()
            self.assertTrue(state.begin_delivery(finding["id"]))
            self.assertFalse(state.begin_delivery(finding["id"]))
            state.db.close()
            Path(tmp, "WATCHER_STATE.md").write_text("старый файл")
            restored = Store(tmp)
            self.assertEqual(restored.checkpoint(), "Жду решения")
            self.assertEqual(restored.ready(), [])
            self.assertEqual(observe(restored, ports, 3660, 3600, "UTC", 3520)["status"], "waiting")
            restored.receipt(finding["id"], {"accepted": True})
            self.assertEqual(restored.ready(), [])

    def test_context_does_not_change_prefix(self):
        count = lambda msg: sum(len(m["content"]) for m in msg)
        messages, history, used = build_context(["д"*200000], ["x"*150000], "актуальный файл",
                                                count, 8, lambda msg: "Сводка")
        self.assertEqual(messages[0]["content"], INSTRUCTIONS)
        self.assertEqual(messages[-1]["content"], "Текущий рабочий файл:\nактуальный файл")
        self.assertEqual(history[0], "Сводка")
        self.assertEqual(used, 1)
        self.assertLess(count(messages), 300000)

    def test_source_failure_keeps_other_cursor(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Store(tmp)
            ports = Ports()
            ports.batches = {"timeline":ConnectionError(), "dialogues":{"position":"d","entries":[]}}
            result = observe(state, ports, 0, 0, "UTC", None)
            self.assertFalse(result["complete"])
            self.assertIsNone(state.position("timeline"))
            self.assertEqual(state.position("dialogues"), "d")
            self.assertIsNone(state.state()["window"])
