# ABOUTME: Проверяет расписание профилей, единственный обход и восстановление после передачи.
# ABOUTME: Синтетические данные не требуют Telegram, подписки или пользовательских записей.
import json
import sqlite3
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from services.watcher.context import analysis_reserve, build_context, INSTRUCTIONS, REVIEW
from services.watcher.observe import model_decision, observe, reference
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
        if messages[0]["content"] == REVIEW:
            return "SEND"
        self.answers.append(messages)
        find = []
        for m in messages[1:]:
            if m["content"].startswith('{"data"'):
                datum = json.loads(m["content"])
                find.append({"text":"Я заметил, что срок перенесли на сегодня.", "kind":"urgent_change","why_now":"решить сейчас", "refs":[datum["key"]], "related":None})
        return json.dumps({"state":"Жду решения", "findings":find, "next_check":None})


class WatcherTest(unittest.TestCase):
    def test_missing_next_check_never_cancels_a_scheduled_wake(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(tmp)
            ports = Ports()
            ports.batches = {"timeline":{"position":"t","entries":[]}}
            ports.analyze = lambda messages: '{"state":"open","next_check":"1970-01-01T01:00:00+00:00","findings":[]}'
            observe(store, ports, 100, 100, "UTC", 100)
            ports.analyze = lambda messages: '{"state":"open","findings":[]}'
            with self.assertRaises(ValueError):
                observe(store, ports, 200, 200, "UTC", 200)
            self.assertEqual(store.state()["next_check"], 3600)

    def test_retry_at_context_limit_reuses_the_original_request(self):
        ports = Ports()
        prompt = [{"role":"system","content":INSTRUCTIONS},{"role":"user","content":"x" * 2000},
                  {"role":"user","content":"Текущий рабочий файл:\n"}]
        ports.limit = ports.count(prompt) + ports.reserve
        responses = iter(("invalid", '{"state":"ok","next_check":null,"findings":[]}'))
        calls = []
        def analyze(messages):
            self.assertLessEqual(ports.count(messages) + ports.reserve, ports.limit)
            calls.append(messages)
            return next(responses)
        ports.analyze = analyze
        self.assertEqual(model_decision(ports, prompt, lambda key:False, set(), 0), ([],("ok",None,[])))
        self.assertEqual(calls, [prompt,prompt])

    def test_malformed_model_answer_is_retried_before_committing(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(tmp)
            ports = Ports()
            ports.batches = {"timeline":{"position":"t","entries":[]}}
            decision = json.dumps({"state":"Актуально","next_check":None,"findings":[]})
            replies = iter(("проверка завершена", "```json\n" + decision + "\n```"))
            calls = []
            def answer(messages):
                calls.append(messages)
                return next(replies)
            ports.analyze = answer
            result = observe(store, ports, 100, 100, "UTC", None)
            self.assertEqual(result["status"], "analyzed")
            self.assertEqual(store.checkpoint(), "Актуально")
            self.assertEqual(calls[0][:-1], calls[1][:-2])
            self.assertEqual(calls[0][-1], calls[1][-1])
            self.assertEqual(json.loads(calls[0][1]["content"])["now"],"1970-01-01T00:01:40+00:00")

    def test_mixed_future_payment_never_triggers_a_notice_or_old_queue(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(tmp)
            ports = Ports()
            refs = []
            for source,entry in (("timeline",{"change":{"op":"upsert","layer":"season",
                    "event":{"date":"2027-01-14","title":"Платёж","ref":"1"}}}),("dialogues",{"summary":"сверить дату"})):
                item = dict(entry,source=source,ref="1",version="v1")
                ports.batches[source] = {"position":"one","entries":[item]}
                refs.append(reference(item))
            candidate = {"kind":"urgent_change","why_now":"сверка","refs":refs,
                         "text":"Я увидел, что платёж будет 14 января."}
            def answer(messages):
                self.assertNotEqual(messages[0]["content"], REVIEW)
                return json.dumps({"findings":[candidate],"state":"","next_check":None})
            ports.analyze = answer
            with store.db:
                store.db.execute("UPDATE state SET next_check=1")
            self.assertEqual(observe(store,ports,2,2,"UTC",1)["findings"],0)
            self.assertFalse(store.evidence({**candidate,"refs":refs[1:]}))
            for item in (candidate,{**candidate,"reviewed":True,"kind":"requested_reminder","text":"Я напомню о платеже."}):
                store.complete([],[],"",None,[item],"a",3)
                self.assertIsNone(store.reserve_candidate(store.ready()[0]["id"]))
                self.assertFalse(store.ready())
            store.db.close()

    def test_internal_language_is_blocked_even_if_reviewer_would_accept(self):
        from services.watcher.store import personal_text
        for text in ("Наблюдатель увидел", "Я увидел в TimeLine запись", "Я заметил в Таймлайне",
                     "Я увидел в **Time**line", "Я нашёл запись. Пока нельзя подтвердить сумму.",
                     "Я не знаю, устранена ли причина сбоя.", "Я нашёл запись.\\n\\nВнутренний отчёт.",
                     "Я сверил платёж с беседой. Сумма и дата не указаны.", "Я заметил, что произошёл сбой.",
                     "Я вижу запись в Диалогах. Уточни сумму.", "Я не нашёл дату и сумму платежа.",
                     "Я создал запись о платеже.", "Я проверил дату платежа.", "Я уточнил дату. Осталось заполнить поля.", "Я вижу, что данных не хватает.",
                     "Я узнал это от Watcher", "Я вижу результат проверки в MemOS"):
            self.assertFalse(personal_text(text.replace("\\n","\n")),text)
        self.assertTrue(personal_text("Напомню, встреча в 15:00."))

    def test_reverse_link_adds_calendar_to_mandatory_detail_reads(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Store(tmp)
            entry = {"source":"dialogues","ref":"D5","version":"1"}
            state.ingest("dialogues",None,{"position":1,"entries":[entry]})
            event = {"source":"timeline","ref":"e","version":"2",
                     "change":{"layer":"near","event":{"ref":"D5"}}}
            state.ingest("timeline",None,{"position":1,"entries":[event]})
            finding = {"kind":"urgent_change","why_now":"выезжать","text":"Я вижу, что встречу перенесли.",
                       "refs":[reference(entry)]}
            self.assertEqual(state.evidence(finding),[entry,event])
            self.assertEqual(state.evidence({**finding,"refs":[reference(entry),reference(event)]}),[entry,event])
            state.db.close()

    def test_independent_review_must_confirm_current_usefulness(self):
        from services.watcher.observe import confirmed
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(tmp)
            ports = Ports()
            item = {"source":"timeline","ref":"1","version":"v1","change":{"layer":"near","event":{"title":"Встреча"}}}
            store.ingest("timeline",None,{"position":"one","entries":[item]})
            candidate = {"kind":"urgent_change","why_now":"выезжать сейчас","refs":[reference(item)],
                         "text":"Я заметил, что встречу перенесли на 15:00."}
            for answer in ("SKIP", "", "SEND но...", "SEND"):
                ports.analyze = lambda msgs: answer
                self.assertEqual(confirmed(store,ports,candidate,3600,"UTC"),answer=="SEND")
            store.db.close()

    def test_old_receipt_prevents_rephrased_message(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Store(tmp)
            old = {"refs":["ref"],"text":"Заседание перенесено"}
            state.complete([],[],"",None,[old],"window",0)
            ident = state.ready()[0]["id"]
            self.assertTrue(state.begin_delivery(ident))
            for accepted in (False,True):
                if accepted:
                    state.receipt(ident,{"accepted":True})
                state.complete([],[],"",None,[{**old,"kind":"urgent_change","reviewed":True,
                    "text":"Я заметил, что заседание перенесли."}],"window",1)
                self.assertFalse(state.ready())
            state.db.close()

    def test_profile_slots(self):
        self.assertEqual([slot_start(1501, i, 10) for i in range(3)], [1500,1650,1800])
        self.assertEqual(slot_start(27, 24, 25), 1440)
        self.assertNotIn("active", wake_reasons(10800,0,None,"w","UTC",False))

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


class RecoveryTest(unittest.TestCase):
    def test_isolated_profile_entrypoint_without_pythonpath(self):
        runner = Path(__file__).resolve().parents[1] / "runner.py"
        with tempfile.TemporaryDirectory() as home:
            response = subprocess.run(
                [sys.executable, "-I", "-B", str(runner)], cwd=home,
                env={"HERMES_HOME":home}, text=True, capture_output=True, check=True,
                input=json.dumps({"operation":"receipt","id":"unseen","receipt":{"accepted":True}}),
            )
            self.assertEqual(json.loads(response.stdout), {"status":"recorded"})

    def test_checkpoint_cannot_exhaust_the_next_output_reserve(self):
        from services.watcher.model import Model
        model = Model("watcher-test", 1)
        model.encoding = None
        self.assertFalse(model.state_fits("a"*170000))
        self.assertFalse(model.state_fits("a"*149045))
        self.assertTrue(model.state_fits("a"*10000))
        state = "a"*149003
        key = json.dumps(["timeline","0"*36,"a"*64])
        messages, _, used = build_context([], [{"key": key,"data":"событие"*120}], state,
                    model.count,model.state_reserve(state),lambda msgs:"x")
        self.assertEqual(used,1)
        self.assertIn(key,json.loads(messages[-2]["content"])["key"])
        self.assertEqual(messages[-1]["content"],"Текущий рабочий файл:\n"+state)
        reserve = analysis_reserve(messages[-1], model.count, model.state_reserve(state), model.limit)
        self.assertLessEqual(model.count(messages)+reserve,model.limit)


    def test_sqlite_backup_recovers_checkpoint_position_and_transfer(self):
        with tempfile.TemporaryDirectory() as tmp:
            live = Store(Path(tmp) / "alice")
            other = Store(Path(tmp) / "bob")
            ports = Ports()
            ports.batches["dialogues"] = {"position":"page","entries":[{"ref":"M2","version":"v1","text":"срок"}]}
            observe(live, ports, 3600, 3600, "UTC", None)
            finding, = live.ready()
            self.assertTrue(live.begin_delivery(finding["id"]))
            target = Path(tmp) / "restored"
            target.mkdir()
            copy = sqlite3.connect(target / "watcher.sqlite")
            live.db.backup(copy)
            copy.close()
            live.db.close()
            restored = Store(target)
            self.assertEqual(restored.state()["history"], json.dumps(
                [m["content"] for m in ports.answers[0][1:-1]], ensure_ascii=False, separators=(",", ":")))
            self.assertEqual(restored.instance, live.instance)
            self.assertEqual(restored.position("dialogues"), "page")
            self.assertEqual(restored.checkpoint(), "Жду решения")
            self.assertNotEqual(restored.instance, other.instance)
            self.assertIsNone(other.position("dialogues"))
            self.assertEqual(other.checkpoint(), "")
            self.assertFalse(restored.ready())
            restored.receipt(finding["id"], {"accepted":True})
            self.assertFalse(restored.ready())
            restored.db.close()
            other.db.close()

    def test_baseline_and_disconnection(self):
        with tempfile.TemporaryDirectory() as tmp:
            st = Store(tmp)
            ports = Ports()
            ports.batches["mail"] = {"position":"first","entries":[{"ref":"letter","version":"1","baseline":True}]}
            self.assertEqual(observe(st, ports, 0, 0, "UTC", None)["findings"], 0)
            self.assertEqual(st.ready(), [])
            st.restrict_sources({"dialogues"})
            self.assertEqual(st.checkpoint(), "")
            self.assertIsNone(st.position("mail"))
            self.assertFalse(st.current_ref('["mail","letter","1"]'))
            st.db.close()

    def test_sleep_still_reviews_both_local_half_days(self):
        with tempfile.TemporaryDirectory() as tmp:
            st = Store(tmp)
            ports = Ports()
            ports.batches["timeline"] = {"position":{"timezone":"Europe/Moscow"},"entries":[]}
            for when,status in [(0,"analyzed"), (1500,"quiet"), (32400,"analyzed"), (33900,"quiet")]:
                self.assertEqual(observe(st, ports, when, when, "UTC", None)["status"], status)
            self.assertEqual(len(ports.answers), 2)
            st.db.close()
