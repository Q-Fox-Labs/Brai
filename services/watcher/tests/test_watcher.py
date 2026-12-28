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
        self.originals = {"M1":"Напомни о сроке", "M2":"Напомни о сроке"}
    def sources(self):
        return [{"id": source} for source in self.batches]
    def read(self, source, pos):
        self.calls.append((source["id"], pos))
        result = self.batches[source["id"]]
        if isinstance(result, Exception):
            raise result
        return result if pos is None else {"position": pos, "entries": []}
    count = staticmethod(lambda msgs: sum(len(m["content"]) for m in msgs))
    def detail(self, source, ref):
        return {"messages":[{"message_id":ref,"text":self.originals[ref]}]}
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
    def test_answered_questions_never_authorize_contact_even_if_both_models_agree(self):
        from services.watcher.observe import confirmed
        with tempfile.TemporaryDirectory() as tmp:
            state, ports = Store(tmp), Ports()
            ports.batches["dialogues"] = {}
            ports.originals = {"M1":"Где найти мастеров?", "M2":"Ты тут?", "M3":"Напомни мне завтра"}
            items = [dict(ref=ref,version="1",source="dialogues",
                          summary=ref+(" Агент " if ref=="M3" else " Пользователь ")+text)
                     for ref,text in ports.originals.items()]
            state.ingest("dialogues",None,{"position":"one","entries":items})
            for kind in ("urgent_change","requested_reminder"):
                candidate = dict(kind=kind,why_now="пропущен ответ",text="Я нашёл ещё мастеров.",
                                 refs=[reference(i) for i in items[:2]])
                self.assertFalse(confirmed(state,ports,candidate,3600,"UTC",set(candidate["refs"])))
                candidate["refs"].append(reference(items[2]))
                self.assertFalse(confirmed(state,ports,candidate,3600,"UTC",set(candidate["refs"])))
            state.db.close()

    def test_old_event_cannot_turn_a_new_greeting_into_urgent_news(self):
        from services.watcher.observe import confirmed
        with tempfile.TemporaryDirectory() as tmp:
            state, ports = Store(tmp), Ports()
            self.addCleanup(state.db.close)
            ports.batches["dialogues"] = {}
            ports.originals["M1"] = "Ты здесь?"
            request = dict(source="dialogues",ref="M1",version="a",summary="M1 Пользователь Ты здесь?")
            event = dict(source="timeline",ref="e",version="b",change={"layer":"near","event":{"title":"Встреча"}})
            for item in (event,request):
                state.ingest(item["source"],None,{"position":1,"entries":[item]})
            candidate = dict(kind="urgent_change",why_now="выезжать",text="Я заметил перенос встречи.",
                             refs=[reference(request),reference(event)])
            for text in ("Ты здесь?", "Не сообщи ему", "Сообщи мне адрес мастера", "Я написал «напомни мне»"):
                ports.originals["M1"] = text
                self.assertFalse(confirmed(state,ports,candidate,3600,"UTC",{reference(request)}))
            self.assertTrue(confirmed(state,ports,candidate,3600,"UTC",{reference(event)}))

    def test_explicit_request_requires_complete_original_in_order(self):
        from services.watcher.observe import original_request
        ports = Ports()
        ports.batches["dialogues"] = {}
        item = {"ref":"M1","summary":"M1 Пользователь [свёртка] срок"}
        first = dict(message_id="M1",text="Напомни ",offset=0,next_offset=8)
        last = dict(message_id="M1",text="завтра",offset=8,next_offset=None)
        for pages,expected in (([first,last],"Напомни завтра"),([first],None),([last,first],None)):
            ports.detail = lambda *args: {"pages":[{"messages":[part]} for part in pages]}
            self.assertEqual(original_request(ports,item),expected)

    def test_cancellation_is_not_lost_when_earlier_message_is_summarized(self):
        from services.watcher.observe import requests_notification
        self.assertTrue(requests_notification("Напомни завтра отменить подписку"))
        self.assertTrue(requests_notification("Уведоми меня, если встречу отменят"))
        self.assertFalse(requests_notification("Отмени напоминание «Напомни мне завтра»"))
        with tempfile.TemporaryDirectory() as tmp:
            state = Store(tmp)
            self.addCleanup(state.db.close)
            old = dict(ref="M1",version="a",summary="M1 Пользователь [оригинал по запросу]")
            cancel = dict(ref="M2",version="b",summary="M2 Пользователь Не напоминай, уже оплатил")
            new = dict(old,version="c",summary="M1 Пользователь [свёртка] Напомни об оплате")
            state.ingest("dialogues",None,{"position":1,"entries":[old,cancel]})
            state.ingest("dialogues",1,{"position":2,"entries":[new]})
            self.assertIn(cancel["summary"],list(state.following([new])))

    def test_refresh_before_delivery_catches_cancellation_while_model_was_running(self):
        from services.watcher.observe import reserve_current
        with tempfile.TemporaryDirectory() as tmp:
            state, ports = Store(tmp), Ports()
            self.addCleanup(state.db.close)
            ports.batches["dialogues"] = {"position":"one","entries":[
                dict(ref="M1",version="v1",summary="M1 Пользователь Напомни о сроке")]}
            observe(state,ports,3600,3600,"UTC",3520)
            ident = state.ready()[0]["id"]
            def refresh(source,pos):
                self.assertEqual(pos,"one")
                return {"position":"two","entries":[
                    dict(ref="M2",version="v2",summary="M2 Пользователь Не надо напоминать")]}
            catalog = {"dialogues":{"id":"dialogues"}}
            self.assertIsNone(reserve_current(state,ident,{},refresh))
            self.assertIsNone(reserve_current(state,ident,catalog,lambda *args: 1/0))
            self.assertTrue(reserve_current(state,ident,catalog,ports.read))
            self.assertIsNone(reserve_current(state,ident,{"dialogues":{"id":"dialogues"}},refresh))
            self.assertFalse(state.ready())
            self.assertEqual(len(list(state.pending())),1)

    def test_review_sees_later_answer_and_queued_contact_expires_on_new_input(self):
        from services.watcher.observe import confirmed
        with tempfile.TemporaryDirectory() as tmp:
            state, ports = Store(tmp), Ports()
            ports.batches["dialogues"] = {}
            ports.originals = {"M1":"Уведоми меня, если встречу перенесут"}
            request = dict(source="dialogues",ref="M1",version="a",summary="M1 Пользователь [свёртка] встреча")
            reply = dict(source="dialogues",ref="M2",version="b",summary="M2 Агент встреча в 15:00")
            state.ingest("dialogues",None,{"position":1,"entries":[request,reply]})
            candidate = dict(kind="urgent_change",why_now="выезжать",text="Я заметил перенос встречи.",
                             refs=[reference(request)])
            def review(messages):
                self.assertIn(reply["summary"],messages[-1]["content"])
                self.assertIn(ports.originals["M1"],messages[-1]["content"])
                return "SKIP"
            ports.analyze = review
            self.assertFalse(confirmed(state,ports,candidate,3600,"UTC",set(candidate["refs"])))
            ports.analyze = lambda _: "SEND"
            self.assertTrue(confirmed(state,ports,candidate,3600,"UTC",set(candidate["refs"])))
            state.complete([],[],"",None,[{**candidate,"reviewed":True,"dialogue_revision":state.dialogue_revision()}],"a",1)
            ident = state.ready()[0]["id"]
            self.assertTrue(state.reserve_candidate(ident))
            state.ingest("dialogues",1,{"position":2,"entries":[dict(reply,ref="M3",summary="M3 Пользователь Не надо")]})
            self.assertIsNone(state.reserve_candidate(ident))
            state.db.close()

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

    def test_gathering_place_reaches_review_but_failure_reports_do_not(self):
        from services.watcher.observe import confirmed
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(tmp)
            self.addCleanup(store.db.close)
            item = {"source":"timeline", "ref":"club", "version":"new",
                    "change":{"layer":"near", "event":{"title":"Тренировку перенесли на 10:45"}}}
            store.ingest("timeline", None, {"position":1, "entries":[item]})
            key = reference(item)
            ports, reviews = Ports(), []
            def review(messages):
                self.assertEqual(messages[0]["content"], REVIEW)
                reviews.append(json.loads(messages[1]["content"])["text"])
                return "SEND"
            ports.analyze = review

            def allowed(text):
                finding = {"kind":"urgent_change", "why_now":"выходить сейчас", "refs":[key], "text":text}
                return confirmed(store, ports, finding, 3600, "UTC", {key})

            good = ["Я заметил, что сбор теперь у северного входа.",
                    "Напоминаю, до сбора команды осталось пять минут.",
                    "Напоминаю, через час сбор болельщиков у северного входа.",
                    "Напоминаю, сейчас сбор боксёров.",
                    "Я заметил, что вход в зал теперь с боковой улицы."]
            for text in good:
                self.assertTrue(allowed(text), text)
            for word in ("сбой", "сбоя", "сбою", "сбоем", "сбое", "сбои", "сбоев", "сбоях", "сбоит", "С.Б.О.Й",
                         "сбо\u0065в", "сбо\u3164ев", "сбо1й", "сбо\u045d", "сбо"):
                self.assertFalse(allowed("Я заметил " + word + "."), word)
            self.assertFalse(allowed("Я заметил сбой в сообщении о сборе."))
            self.assertEqual(reviews, good)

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
                self.assertEqual(confirmed(store,ports,candidate,3600,"UTC",set(candidate["refs"])),answer=="SEND")
            store.db.close()

    def test_summary_change_cannot_resend_the_same_reminder(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Store(tmp)
            self.addCleanup(state.db.close)
            item = dict(source="dialogues",ref="M1",version="v1")
            state.ingest("dialogues",None,{"position":1,"entries":[item]})
            old = {"refs":[reference(item)],"text":"Напомню о встрече.", "reviewed":True,
                   "dialogue_revision":state.dialogue_revision(),"kind":"requested_reminder","why_now":"срок"}
            state.complete([],[],"",None,[old],"window",0)
            ident = state.ready()[0]["id"]
            self.assertTrue(state.begin_delivery(ident))
            state.receipt(ident,{"accepted":True})
            new = {"refs":[reference(dict(item,version="v2"))],"text":"Напомню, встреча через час."}
            state.complete([],[],"",None,[new],"window",1)
            self.assertFalse(state.ready())

    def test_old_receipt_prevents_rephrased_message(self):
        with tempfile.TemporaryDirectory() as tmp:
            state = Store(tmp)
            item = dict(source="dialogues",ref="M1",version="v1")
            state.ingest("dialogues",None,{"position":1,"entries":[item]})
            old = {"refs":[reference(item)],"text":"Я заметил перенос заседания.", "reviewed":True,
                   "dialogue_revision":state.dialogue_revision(),"kind":"urgent_change","why_now":"срок"}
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
            ports.batches["dialogues"] = {"position":"one","entries":[{"ref":"M1","version":"v1","summary":"M1 Пользователь Напомни о сроке"}]}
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
            ports.batches["dialogues"] = {"position":"page","entries":[{"ref":"M2","version":"v1","summary":"M2 Пользователь Напомни о сроке"}]}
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
