# ABOUTME: Проверяет личную инструкцию, одновременные изменения и решение по одному календарю.
# ABOUTME: Запросы идут в подставной транспорт, личные профили и Telegram не используются.
import json
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from services.hermes.identity import watcher_preferences as rules
from services.hermes.identity import tool_client
from services.watcher.context import INSTRUCTIONS, REVIEW, SUMMARY
from services.watcher.model import Model
from services.watcher.store import Store
from services.watcher.observe import reference


class PreferencesTest(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, HERMES_HOME=tmp.name))
        self.root = self.home / 'usercustom/userdata/instructions'
        self.root.mkdir(parents=True)
        rules.initialize()

    def test_create_preserve_compare_replace_clear(self):
        first = rules.read()
        self.assertEqual(first['text'], '')
        request = dict(action='replace', revision=first['revision'], text='Не пиши про плавание')
        rules.manage(request)
        rules.initialize()
        current = rules.read()
        self.assertEqual(current['text'], request['text'])
        self.assertRaises(ValueError, rules.manage, dict(request, text='чужое'))
        self.assertRaises(ValueError, rules.manage, dict(request, path='/tmp'))
        with TemporaryDirectory() as other, patch.dict(os.environ, HERMES_HOME=other):
            (Path(other)/'usercustom/userdata/instructions').mkdir(parents=True)
            rules.initialize()
            self.assertEqual(rules.read(), first)
        rules.manage(dict(action='replace', revision=current['revision'], text=''))
        self.assertEqual(rules.read(), first)

    def test_existing_profile_model_overrides_only_chat(self):
        from services.hermes.identity.native_policy import chat_defaults
        old = dict(model=dict(default='old',provider='brai-model'), agent=dict(reasoning_effort='medium'),
                   auxiliary=dict(approval=dict(model='unchanged')))
        new = chat_defaults(old)
        self.assertEqual(new['model'],dict(default='gpt-6.2-sol',provider='brai-model'))
        self.assertEqual(new['agent']['reasoning_effort'],'high')
        self.assertEqual(new['auxiliary'], old['auxiliary'])
        self.assertEqual(old['model']['default'],'old')

    def test_changed_rule_blocks_send_after_handoff(self):
        from services.hermes.identity.watcher_runtime import notice, admit_notice
        token=notice.set(dict(chat='1',thread='2',sent=False,text='x',preference_revision=rules.revision()))
        try:
            rules.manage(dict(action='replace',revision=rules.revision(),text='Не пиши про занятия'))
            self.assertFalse(admit_notice('send',dict(chat_id='1',metadata=dict(thread_id='2'),content='x')))
        finally:
            notice.reset(token)

    def test_unsafe_paths(self):
        path = self.root/'WATCHER.md'
        path.rename(self.home/'other')
        path.symlink_to(self.home/'other')
        self.assertRaises(OSError, rules.read)
        self.assertRaises(OSError, rules.initialize)
        path.unlink()
        path.hardlink_to(self.home/'other')
        self.assertRaises(PermissionError, rules.read)
        path.unlink()
        self.assertRaises(FileNotFoundError, rules.read)

    def test_background_never_borrows_active_private_turn(self):
        from services.hermes.identity.native_policy import native_params
        from services.hermes.identity.scope import delivery_scope
        from services.hermes.identity.watcher_runtime import notice
        name = 'mcp__brai__notification_preferences'
        self.assertNotIn('notificationTurn', native_params(name))
        token = delivery_scope.set('private')
        self.addCleanup(delivery_scope.reset, token)
        self.assertEqual(native_params(name)['notificationTurn'], 'private')
        self.assertNotIn('notificationTurn', native_params(name,catalog=True))
        self.addCleanup(notice.reset, notice.set({}))
        self.assertNotIn('notificationTurn', native_params(name))

    def test_tool_requires_authorization(self):
        params = dict(name='notification_preferences',arguments=dict(action='read'))
        self.assertRaises(PermissionError, tool_client.handle, 'tools/call',params)
        params['arguments']['_notificationTurn'] = 'private'
        with patch.object(tool_client,'broker_call',return_value={'allowed':False}):
            self.assertRaises(PermissionError, tool_client.handle, 'tools/call',params)
        with patch.object(tool_client,'broker_call',return_value={'allowed':True,'role':'user'}):
            result = tool_client.handle('tools/call',params)
            self.assertEqual(json.loads(result['content'][0]['text']),rules.read())

    def test_all_requests_include_rules_and_effort(self):
        model = Model('gpt-6.2-sol',1,preferences='Не пиши про плавание')
        with patch('http.client.HTTPConnection') as client:
            conn=client.return_value
            response=conn.getresponse.return_value
            response.status=200
            response.__iter__.return_value=[b'data: {"type":"response.completed","response":{"output":[]}}']
            for system in (INSTRUCTIONS, SUMMARY, REVIEW):
                model.request([dict(role='system',content=system),dict(role='user',content='только календарь')])
                wire=json.loads(conn.request.call_args.args[2])
                self.assertEqual(wire['reasoning'], {'effort':'high'})
                self.assertIn('Не пиши про плавание',wire['instructions'])
                self.assertIn(system,wire['instructions'])

    def test_edited_preferences_withdraw_queued_calendar_notice(self):
        store = Store(self.home/'watcher', preference_revision=rules.revision)
        self.addCleanup(store.db.close)
        event=dict(source='timeline', ref='T1',version='1',change={'layer':'near','event':{'title':'Плавание'}})
        store.ingest('timeline',None,dict(position=1,entries=[event]))
        finding=dict(refs=[reference(event)],text='Я заметил перенос плавания.',related=None,
                     reviewed=True,dialogue_revision=None,kind='urgent_change',why_now='срок',
                     preference_revision=rules.revision())
        store.complete([],[],'',None,[finding],'w',0)
        ident=store.ready()[0]['id']
        self.assertTrue(store.reserve_candidate(ident))
        rules.manage(dict(action='replace',revision=rules.revision(),text='Не пиши про плавание'))
        self.assertFalse(store.begin_delivery(ident))
        self.assertFalse(store.ready())
