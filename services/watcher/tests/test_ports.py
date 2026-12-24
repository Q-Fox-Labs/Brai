# ABOUTME: Проверяет протоколы персональных источников и повторную передачу обычному Hermes.
# ABOUTME: Транспорт Telegram заменён локальной проверкой входного контракта без внешних сообщений.
import asyncio
import json
import os
import sys
import tempfile
import types
import unittest
import uuid
from pathlib import Path
from services.hermes.identity import watcher_preferences as rules


def prepare_rules(home):
    (Path(home)/'usercustom/userdata/instructions').mkdir(parents=True)
    with patch.dict(os.environ,HERMES_HOME=str(home)):
        rules.initialize()
        return rules.revision()
from unittest.mock import AsyncMock, patch

from services.hermes.identity.watcher_runtime import bind_event, handoff, notice, admit_notice
from services.watcher.sources import Sources, same_calendar_event


class SourceTest(unittest.TestCase):
    def test_only_reviewed_personal_text_passes_once_in_its_own_topic(self):
        text = "Я заметил, что время встречи изменилось. Успеешь к 15:00?"
        msg = {"chat_id":"11", "metadata":{"thread_id":"33"}, "content":text}
        home = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ,HERMES_HOME=home))
        token = notice.set({"preference_revision":prepare_rules(home),"chat":"11","thread":"33","sent":False,"text":text})
        try:
            for action in ("edit_message","send_draft","send_file_set","send_voice"):
                self.assertFalse(admit_notice(action,msg))
            for extra in ({"chat_id":"22"}, {"metadata":{"thread_id":"44"}},
                          {"content":text + " Не могу подтвердить сумму."}, {"content":"SKIP"}):
                self.assertFalse(admit_notice("send",{**msg,**extra}))
            self.assertTrue(admit_notice("send",msg))
            self.assertFalse(admit_notice("send",msg))
        finally:
            notice.reset(token)
        self.assertTrue(admit_notice("send",{"content":"Обычный ответ о Timeline"}))

    def test_calendar_changed_between_review_and_topic_creation(self):
        from datetime import datetime
        now = datetime.fromisoformat("2027-01-13T21:30:00+00:00")
        event = {"id":"e","date":"2027-01-14","title":"Встреча","description":"В парке"}
        item = {"change":{"layer":"near","event":event},"timezone":"Europe/Moscow"}
        card = {"event_id":"e","title":"Встреча","description":"В парке","when":{"kind":"date","date":"2027-01-14"}}
        self.assertTrue(same_calendar_event(item,card,now))
        for patch in ({"event_id":"other"},{"when":{"kind":"date","date":"2027-10-10"}},{"title":"Позднее"}):
            self.assertFalse(same_calendar_event(item,{**card,**patch},now))
        event["start"] = "12:00:00.000+03:00"
        card["when"] = {"kind":"at","at":"2027-01-14T09:00:00Z"}
        self.assertTrue(same_calendar_event(item,card,now))
        self.assertFalse(same_calendar_event(item,card,datetime.fromisoformat("2027-01-14T10:00:00Z")))

    def test_dialogues_messages_and_original(self):
        calls = []
        receipt = str(uuid.uuid4())
        def broker(method, params):
            args = params["args"]
            calls.append(args)
            if args["action"] == "poll":
                return {"structuredContent":{"context":'T1 "план"\nM5 Пользователь "в четверг"\n-T2'},
                        "_meta":{"brai_dialogues_delivery":receipt}}
            return {"structuredContent":{"messages":[{"message_id":"M5","text":"в четверг"}]}}
        ports = Sources(broker, str(uuid.uuid4()), 1500)
        src = {"id":"dialogues","poll":"dialogues_exchange","details":["topic_get","read_many"]}
        result = ports.read(src, None)
        self.assertEqual([e["ref"] for e in result["entries"]], ["T1","M5","T2"])
        self.assertTrue(result["entries"][2]["removed"])
        self.assertEqual(ports.detail(src, "M5")["messages"][0]["text"], "в четверг")
        ports.read(src, result["position"])
        self.assertEqual(calls[1]["arguments"]["message_ids"], ["M5"])
        self.assertEqual(calls[2]["_brai_context_receipt"], receipt)

    def test_page_with_pending_cancellation_requests_another_poll(self):
        def broker(method, params):
            return {"structuredContent":{"context":"M1 Пользователь Напомни\nОстальные изменения придут при следующем input."},
                    "_meta":{"brai_dialogues_delivery":str(uuid.uuid4())}}
        ports = Sources(broker, str(uuid.uuid4()), 1500)
        self.assertTrue(ports.read({"id":"dialogues","poll":"dialogues_exchange"},None)["more"])

    def test_long_original_reads_every_cursor(self):
        requested = []
        def broker(method, params):
            args = params["args"]["arguments"]
            requested.append(args.get("cursor"))
            data = {"messages":[{"message_id":"M9","text":"окончание" if args.get("cursor") else "начало"}],
                    "continuation_cursor":None if args.get("cursor") else "page2"}
            return {"structuredContent":data}
        adapter = Sources(broker, str(uuid.uuid4()), 20)
        body = adapter.detail({"id":"dialogues","details":["read_many"]}, "M9")
        self.assertEqual(requested, [None,"page2"])
        self.assertEqual(body["pages"][-1]["messages"][0]["text"],"окончание")

    def test_timeline_all_pages_then_unchanged(self):
        receipt = str(uuid.uuid4())
        def broker(method, params):
            self.assertEqual(method, "watcher.timeline")
            args = params["args"]
            reply = {"timezone":"Europe/Moscow","delivery_id":receipt,"version":"1"}
            if "receipt" in args:
                reply.update(mode="unchanged",base_id=receipt,base_version="1")
            else:
                page = "cursor" in args
                reply.update(mode="snapshot", layers={"near":[{"id":"b" if page else "a"}]},
                             next_cursor=None if page else "next")
            return {"structuredContent":reply}
        adapter = Sources(broker, str(uuid.uuid4()), 1500)
        src = {"id":"timeline","poll":"timeline_turn"}
        initial = adapter.read(src, None)
        self.assertEqual([e["ref"] for e in initial["entries"]], ["a","b"])
        self.assertEqual(adapter.read(src, initial["position"])["entries"], [])


class HandoffTest(unittest.IsolatedAsyncioTestCase):
    async def test_new_related_and_repeated_findings_share_one_topic(self):
        messages = []
        source_type = types.SimpleNamespace(from_dict=lambda x: types.SimpleNamespace(profile=None,scope_id=None,**x))
        gateway = types.ModuleType("gateway.session")
        gateway.SessionSource = source_type
        queue = AsyncMock(return_value=False)
        async def dispatch(**kwargs):
            source = types.SimpleNamespace(chat_id="11", user_id="11", thread_id="33")
            async def admit(**changes):
                params = dict(kwargs, session_id="native-1")
                params.update(changes)
                return await runner._admit_plugin_injection(worker.adapter, source, **params)
            self.assertIs(await admit(session_id="foreign"), False)
            self.assertIs(await admit(plugin_id="other"), False)
            self.assertIs(await admit(content="other"), False)
            with patch.object(worker, "route_allowed", return_value=False):
                self.assertIs(await admit(), False)
            self.assertIsNone(await admit())
            queue.assert_not_awaited()
            event = types.SimpleNamespace(internal=True,metadata={"hermes_plugin_id":"brai-telegram",
                "gateway_session_key":"33","gateway_session_id":"native-1"})
            bind_event(event)
            self.assertEqual(event._brai_watcher_receipt[1:], ("33","native-1"))
            self.assertNotIn("Наблюдател", kwargs["content"])
            self.assertNotIn("refs", kwargs["content"])
            self.assertNotIn("why_now", kwargs["content"])
            self.assertEqual(event._brai_notice["text"], "Я заметил, что заседание перенесли.")
            messages.append(kwargs)
            return True
        runner = types.SimpleNamespace(_hmwa_prepare_turn=AsyncMock(),_plugin_injection_authorized=lambda *a, **kw:True,
            _session_key_for_source=lambda source:source.thread_id,
            _running_agents={}, _dispatch_plugin_message_injection=dispatch, _admit_plugin_injection=queue,
            async_session_store=types.SimpleNamespace(get_or_create_session=AsyncMock(return_value=types.SimpleNamespace(
                session_key="33",session_id="native-1")),has_input_owner=AsyncMock(return_value=True),
                lookup_by_session_key=AsyncMock(return_value=None)))
        worker = types.SimpleNamespace(user_id="alice", telegram_id="11", runner=runner,
            operational=asyncio.Event(), release=types.SimpleNamespace(operation=None),
            route_allowed=lambda *a,**kw:True, _enable_delivery=lambda:None,
            adapter=types.SimpleNamespace(_session_tasks={},bind_source=lambda source:None))
        worker.operational.set()
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, HERMES_HOME=tmp), patch.dict(sys.modules, {"gateway.session":gateway}):
            item = {"preference_revision":prepare_rules(tmp),"text":"Я заметил, что заседание перенесли.", "why_now":"Timeline","refs":["a"],"related":None}
            first = "a"*64
            for _ in range(2):
                self.assertEqual((await handoff(worker,"alice",first,"33",item))["state"],"accepted")
            self.assertEqual(len(messages),1)
            self.assertEqual(messages[0]["session_key"],"33")
            task = asyncio.get_running_loop().create_future()
            worker.adapter._session_tasks["33"] = task
            engine = types.SimpleNamespace(select_context=lambda messages, **kw:messages, on_turn_complete=lambda *args, **kw:None)
            runner._running_agents["33"] = types.SimpleNamespace(context_compressor=engine)
            self.assertEqual((await handoff(worker,"alice","b"*64,"33",item))["state"],"blocked")
            update = {**item,"related":first,"text":"Новый адрес"}
            self.assertEqual((await handoff(worker,"alice","c"*64,"33",update))["state"],"transferring")
            original = [{"role":"system","content":"Правила"}]
            projected = engine.select_context(original)
            self.assertEqual(len(projected),1)
            self.assertEqual(projected[0]["role"],"system")
            self.assertIn("Новый адрес",projected[0]["content"])
            self.assertEqual(original[0]["content"],"Правила")
            engine.on_turn_complete([],usage=None,interrupted=True)
            self.assertEqual((await handoff(worker,"alice","c"*64,"",None,True))["state"],"transferring")
            engine.on_turn_complete([],usage={"output_tokens":20},interrupted=False,failed=False)
            task.set_result(None)
            await asyncio.sleep(0)
            worker.adapter._session_tasks.clear()
            self.assertEqual(engine.select_context(original),original)
            self.assertEqual((await handoff(worker,"alice",first,"",None,True))["state"],"accepted")
            runner._running_agents.clear()
            self.assertEqual((await handoff(worker,"alice","c"*64,"",None,True))["state"],"accepted")
            async def lost(**kwargs):
                raise ConnectionError("lost dispatch")
            runner._dispatch_plugin_message_injection = lost
            for ident, committed in [("d"*64,False),("e"*64,True)]:
                with self.assertRaises(ConnectionError):
                    await handoff(worker,"alice",ident,"33",item)
                runner.async_session_store.has_input_owner.return_value = committed
                expected = "accepted" if committed else "absent"
                self.assertEqual((await handoff(worker,"alice",ident,"",None,True))["state"],expected)
            with self.assertRaises(PermissionError):
                await handoff(worker,"bob",first,"33",item)
            await runner._admit_plugin_injection(worker.adapter, None, session_key="other",
                session_id="other", content="ordinary", plugin_id="other")
            queue.assert_awaited_once()

class BackupTest(unittest.IsolatedAsyncioTestCase):
    async def test_restore_profile_and_ingress_from_the_same_idle_point(self):
        from pathlib import Path
        import sqlite3
        from services.hermes.identity.routes import RouteLedger
        from services.hermes.identity.watcher_runtime import receipt_db
        from services.watcher.store import Store
        from services.watcher.observe import reference
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            live, restored = root/"live", root/"restored"
            live.mkdir(mode=0o700)
            restored.mkdir(mode=0o700)
            profile = {"uid":180,"userId":"alice","profileId":"a","telegramId":"11"}
            ledger = RouteLedger(live/"identity-delivery.sqlite")
            ledger.admit(profile,("11","33"),{"thread_id":"33"})
            s = Store(live/"watcher")
            item = {"ref":"M1","version":"one","source":"dialogues","summary":"новый срок"}
            s.ingest("dialogues",None,{"position":"one","entries":[item]})
            pending = s.pending().fetchone()
            prepare_rules(live)
            with patch.dict(os.environ,HERMES_HOME=str(live)):
                version = rules.manage(dict(action="replace",text="Не пиши про бассейн",revision=rules.revision()))
            finding = {"preference_revision":version["revision"],"refs":[reference(item)],"text":"Я заметил перенос срока.","related":None,
                       "reviewed":True,"dialogue_revision":s.dialogue_revision(),"kind":"urgent_change","why_now":"срок"}
            s.complete([pending[0]],[],"Открыт срок",None,[finding],"w",0)
            fid = s.ready()[0]["id"]
            self.assertTrue(s.begin_delivery(fid))
            runner = types.SimpleNamespace(_hmwa_prepare_turn=AsyncMock(),_plugin_injection_authorized=lambda *a,**kw:True,
                _session_key_for_source=lambda src:src.thread_id, _running_agents={},
                async_session_store=types.SimpleNamespace(get_or_create_session=AsyncMock(
                    return_value=types.SimpleNamespace(session_key="33",session_id="s")),has_input_owner=AsyncMock(return_value=True),
                    lookup_by_session_key=AsyncMock(return_value=None)),
                _dispatch_plugin_message_injection=AsyncMock(return_value=True))
            worker = types.SimpleNamespace(user_id="alice",telegram_id="11",runner=runner,operational=asyncio.Event(),
                release=types.SimpleNamespace(operation=None),route_allowed=lambda *a,**kw:True,_enable_delivery=lambda:None,
                adapter=types.SimpleNamespace(_session_tasks={},bind_source=lambda s:None))
            worker.operational.set()
            gateway = types.ModuleType("gateway.session")
            gateway.SessionSource = types.SimpleNamespace(from_dict=lambda x:types.SimpleNamespace(profile=None,scope_id=None,**x))
            with patch.dict(os.environ,HERMES_HOME=str(live)),patch.dict(sys.modules,{"gateway.session":gateway}):
                self.assertEqual((await handoff(worker,"alice",fid,"33",finding))["state"],"accepted")
                receipt = receipt_db()
                for src, rel in [(s.db,"watcher/watcher.sqlite"), (receipt,"watcher/hermes-receipts.sqlite"),
                                 (ledger.db,"identity-delivery.sqlite")]:
                    dest = restored/rel
                    dest.parent.mkdir(exist_ok=True)
                    dest.touch(mode=0o600)
                    duplicate = sqlite3.connect(dest)
                    src.backup(duplicate)
                    duplicate.close()
                    src.close()
            import shutil
            shutil.copytree(live/"usercustom",restored/"usercustom")
            with patch.dict(os.environ,HERMES_HOME=str(restored)):
                self.assertEqual(rules.read(),version)
            state = Store(restored/"watcher")
            recovered_ledger = RouteLedger(restored/"identity-delivery.sqlite")
            self.assertEqual(recovered_ledger.metadata(profile,("11","33"))["thread_id"],"33")
            self.assertEqual(state.checkpoint(),"Открыт срок")
            self.assertEqual(state.position("dialogues"),"one")
            with patch.dict(os.environ,HERMES_HOME=str(restored)):
                status = (await handoff(worker,"alice",fid,"",None,True))["state"]
            self.assertEqual(status,"accepted")
            state.receipt(fid,{"accepted":status=="accepted"})
            self.assertFalse(state.ready())
            runner._dispatch_plugin_message_injection.assert_awaited_once()
            state.db.close()
            recovered_ledger.db.close()
