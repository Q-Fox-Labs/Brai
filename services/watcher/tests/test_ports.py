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
from unittest.mock import patch

from services.hermes.identity.watcher_runtime import handoff
from services.watcher.sources import Sources


class SourceTest(unittest.TestCase):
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
        source_type = types.SimpleNamespace(from_dict=lambda x: types.SimpleNamespace(**x))
        gateway = types.ModuleType("gateway.session")
        gateway.SessionSource = source_type
        async def dispatch(**kwargs):
            messages.append(kwargs)
            return True
        runner = types.SimpleNamespace(_plugin_injection_authorized=lambda *a, **kw:True,
            _session_key_for_source=lambda source:source.thread_id,
            _running_agents={}, _dispatch_plugin_origin_injection=dispatch)
        worker = types.SimpleNamespace(user_id="alice", telegram_id="11", runner=runner,
            operational=asyncio.Event(), release=types.SimpleNamespace(operation=None),
            route_allowed=lambda *a,**kw:True, _enable_delivery=lambda:None,
            adapter=types.SimpleNamespace(_session_tasks={},bind_source=lambda source:None))
        worker.operational.set()
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, HERMES_HOME=tmp), patch.dict(sys.modules, {"gateway.session":gateway}):
            item = {"text":"Заседание перенесено","refs":["a"],"related":None}
            first = "a"*64
            for _ in range(2):
                self.assertEqual((await handoff(worker,"alice",first,"33",item))["state"],"accepted")
            self.assertEqual(len(messages),1)
            self.assertEqual(messages[0]["source"].thread_id,"33")
            steer = []
            runner._running_agents["33"] = types.SimpleNamespace(steer=lambda body:steer.append(body) or True)
            self.assertEqual((await handoff(worker,"alice","b"*64,"33",item))["state"],"blocked")
            update = {**item,"related":first,"text":"Новый адрес"}
            self.assertEqual((await handoff(worker,"alice","c"*64,"33",update))["state"],"accepted")
            self.assertEqual(len(steer),1)
            self.assertEqual((await handoff(worker,"alice",first,"",None,True))["state"],"accepted")
            with self.assertRaises(PermissionError):
                await handoff(worker,"bob",first,"33",item)
