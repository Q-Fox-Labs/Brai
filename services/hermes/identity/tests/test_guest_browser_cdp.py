# ABOUTME: Сверяет набор действий и привязку к сеансу гостевого Chromium в Hermes 1.
# ABOUTME: Заглушки браузера не подключаются к Сети и не запускают внешние процессы.
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity import guest_browser_cdp as browser


class Supervisor:
    def snapshot(self):
        return SimpleNamespace(pending_dialogs=[])


class GuestCDPTests(unittest.TestCase):
    def setUp(self):
        self.owner = Supervisor()
        self.handle = Mock(page_session_id='page', cdp_url='ws://fixture')
        self.owner.cdp_url = self.handle.cdp_url
        self.frame = {'url': 'https://example.org/', 'loaderId': 'doc'}
        self.calls = []
        self.node_id = 13

        def send(method, params, *, session_id):
            self.assertEqual(session_id, self.handle.page_session_id)
            self.calls.append((method, params))
            if method == 'Page.getFrameTree':
                return {'result': {'frameTree': {'frame': self.frame}}}
            if method == 'Accessibility.getFullAXTree':
                return {'result': {'nodes': [{'role': {'value': 'textbox'}, 'backendDOMNodeId': self.node_id,
                                              'name': {'value': 'Поиск'}, 'value': {'value': 'private'}}]}}
            if method == 'Page.captureScreenshot':
                return {'result': {'data': 'cG5n'}}
            if method == 'Page.getNavigationHistory':
                return {'result': {'currentIndex': 1, 'entries': [{'url': 'file:///etc/hosts', 'id': 2}]}}
            return {'result': {}}
        self.handle.call.side_effect = send

    def run_action(self, name, **args):
        return browser._perform(self.owner, self.handle, name, args)

    def test_policy_exactly_matches_browser_actions(self):
        policy = json.loads((Path(browser.__file__).parent / 'tool-policy.json').read_text())
        self.assertEqual(set(browser.ACTIONS), {n for n in policy['guestNative'] if n.startswith('browser_')})
        self.assertFalse({'browser_exec', 'browser_cdp', 'browser_console'} & browser.ACTIONS.keys())

    def test_endpoint_rejects_redirects_and_nonlocal_websockets(self):
        for status, url in [(302, 'ws://127.0.0.1:19364/devtools/browser/abcd'),
                            (200, 'ws://example.org/devtools/browser/abcd'),
                            (200, 'ws://127.0.0.1:19364/devtools/browser/abcd?extra'),
                            (200, 'ws://127.0.0.1:19365/devtools/browser/abcd')]:
            with self.subTest(url=url), patch.object(browser, 'HTTPConnection') as connect:
                response = io.BytesIO(json.dumps({'webSocketDebuggerUrl': url}).encode())
                response.status = status
                connect.return_value.getresponse.return_value = response
                with self.assertRaises(PermissionError):
                    browser._endpoint()
                connect.assert_called_once_with('127.0.0.1', 19364)
                connect.return_value.close.assert_called_once()

    def test_ref_rejected_after_navigation_or_reconnect(self):
        self.run_action('browser_snapshot')
        self.handle.page_session_id = 'other'
        with self.assertRaises(PermissionError):
            self.run_action('browser_type', ref='e1', text='abc')
        self.handle.page_session_id = 'page'
        self.frame['loaderId'] = 'other'
        with self.assertRaises(PermissionError):
            self.run_action('browser_type', ref='e1', text='abc')
        self.assertNotIn('DOM.focus', dict(self.calls))

    def test_snapshot_omits_field_values_and_typed_text_is_data(self):
        result = self.run_action('browser_snapshot')
        self.assertEqual(result['snapshot'], [{'role': 'textbox', 'name': 'Поиск', 'ref': 'e1'}])
        self.run_action('browser_type', ref='@e1', text='--cdp=other')
        self.assertIn(('Input.insertText', {'text': '--cdp=other'}), self.calls)
        self.assertNotIn('Runtime.evaluate', dict(self.calls))

    def test_snapshot_omits_descendants_of_fields_in_both_modes(self):
        def ax(key, role, name, **extra):
            return {'nodeId': key, 'role': {'value': role}, 'name': {'value': name}, **extra}

        for role in ('textbox', 'searchbox', 'spinbutton', 'combobox', 'generic'):
            nodes = [
                ax('text', 'StaticText', 'Введено', parentId='wrapper', childIds=['inline']),
                ax('field', role, 'Подпись', backendDOMNodeId=20, childIds=['wrapper'],
                   properties=[{'name': 'editable', 'value': {'value': 'plaintext'}}]),
                ax('inline', 'InlineTextBox', 'Введено'),
                ax('wrapper', 'generic', '', ignored=True),
                ax('outside', 'StaticText', 'Текст страницы'),
                ax('button', 'button', 'Дальше', backendDOMNodeId=21),
            ]
            for full in (False, True):
                with self.subTest(role=role, full=full):
                    rows, refs = browser._snapshot(lambda _: {'nodes': nodes}, full)
                    self.assertEqual([row['name'] for row in rows], ['Подпись', 'Текст страницы', 'Дальше'])
                    self.assertEqual(refs[rows[-1]['ref']], (21, 'button'))
                    if role != 'generic':
                        self.assertEqual(refs[rows[0]['ref']], (20, role))

    def test_snapshot_keeps_select_options_and_omits_readonly_field_text(self):
        nodes = [
            {'nodeId': 'field', 'role': {'value': 'textbox'}, 'name': {'value': 'Поле'}},
            {'nodeId': 'child', 'parentId': 'field', 'role': {'value': 'StaticText'},
             'name': {'value': 'Значение только для чтения'}},
            {'nodeId': 'select', 'role': {'value': 'combobox'}, 'name': {'value': 'Сторона'}},
            {'nodeId': 'option', 'parentId': 'select', 'role': {'value': 'option'},
             'name': {'value': 'Север'}, 'backendDOMNodeId': 12},
        ]
        rows, refs = browser._snapshot(lambda _: {'nodes': nodes}, True)
        self.assertEqual([row['name'] for row in rows], ['Поле', 'Сторона', 'Север'])
        self.assertEqual(refs[rows[-1]['ref']], (12, 'option'))

    def test_no_private_history_or_page_access(self):
        with self.assertRaises(PermissionError):
            self.run_action('browser_back')
        self.frame['url'] = 'http://127.0.0.1/'
        with self.assertRaises(PermissionError):
            self.run_action('browser_vision', question='Что видно?')
        self.assertEqual([method for method, _ in self.calls], ['Page.getNavigationHistory', 'Page.getFrameTree'])

    def test_vision_never_reassigns_existing_field_references(self):
        self.run_action('browser_snapshot')
        self.node_id = 27
        self.assertEqual(self.run_action('browser_vision', question='Что видно?'), b'png')
        with patch.object(browser, '_annotate', side_effect=ValueError):
            with self.assertRaises(ValueError):
                self.run_action('browser_vision', question='Что видно?', annotate=True)
        self.run_action('browser_type', ref='e1', text='Пример')
        self.assertIn(('DOM.focus', {'backendNodeId': 13}), self.calls)

    def test_vision_uses_broker_path_for_both_response_formats(self):
        analyze = Mock()
        modules = {'tools.vision_tools': SimpleNamespace(_handle_vision_analyze=analyze),
                   'tools.context': SimpleNamespace(run_async=lambda result: result),
                   'agent.redact': SimpleNamespace(redact_sensitive_text=lambda value, force: 'safe')}
        path = '/broker/screen.png'
        with patch.dict(sys.modules, modules):
            analyze.return_value = {'_multimodal': True, 'meta': {}}
            native = browser._vision(path, 'Вопрос', 't')
            self.assertEqual(native['meta']['screenshot_path'], path)
            self.assertIn(path, native['text_summary'])
            analyze.return_value = json.dumps({'success': True, 'analysis': 'secret'})
            self.assertEqual(browser._vision(path, 'Вопрос', 't'),
                             {'success': True, 'analysis': 'safe', 'screenshot_path': path})
            analyze.assert_called_with({'image_url': path, 'question': 'Вопрос'}, task_id='t')

    @unittest.skipUnless(os.environ.get('BRAI_GUEST_CDP_ENGINE'), 'Нужен изолированный Hermes 1 с зависимостями')
    def test_real_hermes_task_cleanup(self):
        code = """
import sys
from unittest.mock import patch
sys.path[:0] = sys.argv[1:]
from identity import guest_browser_cdp as guest
from browser.session_lifecycle import cleanup_browser
from browser.supervisor import CDPSupervisor, SUPERVISOR_REGISTRY as registry
with patch.object(CDPSupervisor, 'start'), patch.object(registry, 'capture'), \\
        patch.object(guest, '_endpoint', return_value='ws://127.0.0.1:19364/devtools/browser/abcd'):
    guest.install(lambda _: True, lambda _: None)
    for key in ('taskA', 'taskB'):
        owner, handle = guest._session(key)
        assert registry.get(key) is owner
        cleanup_browser(key)
        assert registry.get(key) is None
"""
        with tempfile.TemporaryDirectory() as home:
            subprocess.run([sys.executable, '-IB', '-c', code, os.environ['BRAI_GUEST_CDP_ENGINE'],
                            str(Path(browser.__file__).parents[1])], check=True,
                           env={'HOME': home, 'HERMES_HOME': home, 'PATH': '/usr/bin:/bin'})

    def test_direct_invocation_requires_tool_context_and_valid_arguments(self):
        registry = Mock()
        modules = {'browser.supervisor': SimpleNamespace(SUPERVISOR_REGISTRY=registry),
                   'agent.redact': SimpleNamespace(redact_sensitive_text=Mock())}
        with patch.dict(sys.modules, modules), patch.object(browser, '_endpoint') as endpoint:
            for name, grant, args in [
                    ('browser_navigate', False, {'url': 'https://example.org/'}),
                    ('browser_navigate', True, {'url': 'file:///tmp/foo'}),
                    ('browser_exec', True, {'code': 'test'}),
                    ('browser_snapshot', True, {'method': 'Runtime.evaluate'}),
                    ('browser_vision', True, {'question': 'test', 'path': '/tmp/foo'})]:
                result = browser._dispatch(name, lambda _: grant, Mock(), args)
                self.assertFalse(json.loads(result)['success'])
            endpoint.assert_not_called()
            registry.get_or_start.assert_not_called()


if __name__ == '__main__':
    unittest.main()
