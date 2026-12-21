# ABOUTME: Сверяет набор действий и привязку к сеансу гостевого Chromium в Hermes 1.
# ABOUTME: Заглушки браузера не подключаются к Сети и не запускают внешние процессы.
import io
import json
from pathlib import Path
import sys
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

        def send(method, params, *, session_id):
            self.assertEqual(session_id, self.handle.page_session_id)
            self.calls.append((method, params))
            if method == 'Page.getFrameTree':
                return {'result': {'frameTree': {'frame': self.frame}}}
            if method == 'Accessibility.getFullAXTree':
                return {'result': {'nodes': [{'role': {'value': 'textbox'}, 'backendDOMNodeId': 13,
                                              'name': {'value': 'Поиск'}, 'value': {'value': 'private'}}]}}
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

    def test_no_private_history_or_page_access(self):
        with self.assertRaises(PermissionError):
            self.run_action('browser_back')
        self.frame['url'] = 'http://127.0.0.1/'
        with self.assertRaises(PermissionError):
            self.run_action('browser_vision', question='Что видно?')
        self.assertEqual([method for method, _ in self.calls], ['Page.getNavigationHistory', 'Page.getFrameTree'])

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
