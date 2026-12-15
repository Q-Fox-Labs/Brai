# ABOUTME: Проверяет русские сообщения о сбоях на границе Telegram и движка.
# ABOUTME: Проверяет классификацию, важные детали и сохранение частичного ответа.

import ast
import importlib.util
import logging
import types
import unittest
from pathlib import Path
from unittest.mock import patch

PATCH = Path(__file__).resolve().parents[1] / 'patches/russian-failure-notice.patch'


def added_source(path):
    text = PATCH.read_text().split(f'diff --git a/{path} b/{path}\n', 1)[1]
    text = text.split('\ndiff --git ', 1)[0]
    return '\n'.join(line[1:] for line in text.splitlines()
                     if line.startswith('+') and not line.startswith('+++'))


def notice_module():
    module = types.ModuleType('gateway.russian_failure_notice')
    exec(added_source('gateway/russian_failure_notice.py'), module.__dict__)
    return module


def gateway_function():
    lines = PATCH.read_text().splitlines()
    start = next(i for i, line in enumerate(lines) if line.startswith('+def _telegram_failure_explanation'))
    body = []
    for line in lines[start:]:
        if not line.startswith('+'):
            break
        body.append(line[1:])
    code = ast.parse('\n'.join(body))
    scope = {'logger': logging.getLogger('notice-test'), 'PARTIAL_FAILED_TURN_NOTICE': 'partial'}
    exec(compile(code, '<patch>', 'exec'), scope)
    return scope['_telegram_failure_explanation']


class FailureNoticeTest(unittest.TestCase):
    def setUp(self):
        self.notice = notice_module()
        self.log = logging.getLogger('notice-test')

    def render(self, code, **kwargs):
        surface = {'code': code, 'layer': kwargs.pop('layer', 'provider')}
        return self.notice.explain_failure(
            'ChatGPT or Codex Subscription. hermes fallback add.', surface=surface,
            diagnostic='', logger=self.log, redact=lambda value: value, **kwargs)

    def test_all_known_reasons_have_distinct_localized_descriptions(self):
        reasons = '''auth auth_permanent billing rate_limit upstream_rate_limit upstream_blocked
        overloaded server_error timeout ssl_cert_verification context_overflow payload_too_large
        image_too_large image_corrupt model_not_found provider_policy_blocked content_policy_blocked
        model_entitlement incomplete_response format_error role_alternation invalid_encrypted_content
        multimodal_tool_content_unsupported reasoning_mandatory thinking_signature long_context_tier
        oauth_long_context_beta_forbidden llama_cpp_grammar_pattern truncated invalid_response
        empty_response loop_error interpreter_shutdown session_busy stream_drop disk_full
        compression_deferred free_tier_rate_limited free_tier_at_capacity free_tier_outage
        free_tier_model_not_free free_tier_disabled free_tier_route free_tier_refused'''.split()
        for code in reasons:
            with self.subTest(code=code):
                self.assertIn(code, self.notice._COPY)
                text = self.render(code)
                self.assertNotIn('ChatGPT', text)
                self.assertNotIn('Codex', text)
                self.assertNotIn('hermes', text.lower())
                self.assertNotIn('Исходное сообщение', text)
                self.assertNotIn(self.notice._UNKNOWN, text)

    def test_typed_interrupted_request_keeps_cause_in_log_not_in_reply(self):
        for code in ('stream_drop', 'timeout', 'retry_limit'):
            with self.subTest(code=code), self.assertLogs(self.log, 'WARNING') as records:
                text = self.render('unknown', result={'brai_failure_kind': code,
                                   'brai_original_error': 'TurnRequestBudgetExhausted: partial_emitted'})
            self.assertIn('code=' + code, records.output[0])
            self.assertNotIn(code, text)
            self.assertNotIn(self.notice._UNKNOWN, text)

    def test_retry_exhaustion_and_unknown_offer_plain_next_step(self):
        text = self.render('unknown', result={'brai_failure_kind': 'retry_limit'})
        self.assertIn('Попробуйте продолжить позже', text)
        self.assertNotIn('retry_limit', text)
        self.assertIn('Причина пока неизвестна', self.render('unknown'))

    def test_native_service_messages_are_russian_and_keep_old_history(self):
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        root = Path(candidate)
        def extract(path, names, scope=None):
            from typing import Any, Optional
            tree = ast.parse((root / path).read_text())
            nodes = [node for node in tree.body if
                     (isinstance(node, (ast.FunctionDef, ast.ClassDef)) and node.name in names) or
                     (isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in names for t in node.targets))]
            namespace = {'Optional': Optional, 'Any': Any, **(scope or {})}
            exec(compile(ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[])), '<candidate>', 'exec'), namespace)
            return types.SimpleNamespace(**namespace)
        delivery_ledger = extract('gateway/delivery_ledger.py', {'RECOVERED_MARKER', 'RECONNECTED_MARKER', 'FLOOD_MARKER', '_claimed_row'})
        session_stall = extract('gateway/session_stall.py', {'format_session_stall_notification'})
        chat_completion_wait_notice = extract('agent/chat_completion_wait_notice.py', {'_PHASE_TEXT', 'wait_notice_text'})
        turn_failure_copy = extract('agent/turn_failure_copy.py', {'FAILED_TURN_NOTICE', 'PARTIAL_FAILED_TURN_NOTICE',
            'FAILED_TURN_DISPLAY_KIND', 'untyped_failed_turn_display_kind'})
        for marker in (delivery_ledger.RECOVERED_MARKER, delivery_ledger.RECONNECTED_MARKER,
                       delivery_ledger.FLOOD_MARKER):
            self.assertRegex(marker, '[А-Яа-я]')
            self.assertNotIn('Recovered reply', marker)
        self.assertIn('возможно', delivery_ledger.RECOVERED_MARKER)
        self.assertIn('часть ответа', delivery_ledger.FLOOD_MARKER)
        row = delivery_ledger._claimed_row('id', 'session', 'telegram', 'chat', None, 'ответ', 0, None,
                                           needs_marker=True, runtime=True)
        self.assertEqual(row['marker'], delivery_ledger.RECONNECTED_MARKER)
        self.assertIn('нет активности 3 мин', session_stall.format_session_stall_notification(180))
        self.assertNotIn('/stop', session_stall.format_session_stall_notification(180))
        for phase in chat_completion_wait_notice._PHASE_TEXT:
            text = chat_completion_wait_notice.wait_notice_text('model', 90, phase, ('TTFB', 12))
            self.assertIn('выполняю задачи в фоне', text)
            self.assertNotIn('TTFB', text)
            self.assertIn('12 сек.', text)
        for old in ('Your request was not processed. Send it again if you still want me to carry it out.',
                    'This turn did not complete. Some actions may already have run; verify their effects before resending.'):
            self.assertEqual(turn_failure_copy.untyped_failed_turn_display_kind('assistant', old), 'failed_turn')
        self.assertIn('не завершена', turn_failure_copy.PARTIAL_FAILED_TURN_NOTICE)
        tree = ast.parse((root / 'gateway/run_turn.py').read_text())
        fn = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == '_brai_activity_description')
        namespace = {}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), namespace)
        describe = namespace['_brai_activity_description']
        self.assertEqual(describe('waiting for non-streaming API response'), 'выполняю задачи в фоне')
        self.assertEqual(describe('receiving stream response'), 'выполняю задачи в фоне')
        self.assertEqual(describe('context compression in progress'), 'сокращаю историю разговора')
        self.assertEqual(describe('unrecognised internal state'), 'продолжаю работу')
        self.assertEqual(describe('ignored', 'browser'), 'выполняю действие')
        self.assertEqual(describe('ignored', 'terminal'), 'выполняю команды на сервере')
        self.assertEqual(describe('terminal'), 'выполняю команды на сервере')
        self.assertEqual(describe('executing tool: terminal'), 'выполняю команды на сервере')
        self.assertEqual(describe('ignored', 'browser, terminal'), 'выполняю команды на сервере')
        self.assertEqual(describe('vision_analyze', 'vision_analyze'), 'анализирую изображение')
        self.assertEqual(describe('vision_analyze'), 'анализирую изображение')
        self.assertEqual(describe('terminal', 'browser'), 'выполняю действие')

    def test_inactivity_timeout_describes_tools_without_internal_names(self):
        import os
        import yaml
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        root = Path(candidate)
        tree = ast.parse((root / 'gateway/run_turn.py').read_text())
        helper = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == '_brai_activity_description')
        method = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == '_run_agent_timeout_result')
        method.returns = None
        for arg in method.args.args:
            arg.annotation = None
        progress = yaml.safe_load((root / 'locales/ru.yaml').read_text())['gateway']['progress']
        scope = {'logger': logging.getLogger('notice-test'),
                 'format_iteration_progress': lambda *args: 'этап 1',
                 't': lambda key, **kwargs: progress[key.rsplit('.', 1)[1]].format(**kwargs)}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[helper, method], type_ignores=[])), '<candidate>', 'exec'), scope)
        gateway = types.SimpleNamespace(_INTERRUPT_REASON_TIMEOUT='timeout', _INTERRUPT_TOOL_REASON_TIMEOUT='timeout',
                                        request_hard_interrupt=lambda *args, **kwargs: None)
        worker = types.SimpleNamespace(agent_timeout=180)
        ctx = types.SimpleNamespace(session_key='s', result_holder=[None], tools_holder=[None], agent_holder=[None])
        for tool, expected in (('terminal', 'выполняю команды на сервере'),
                               ('vision_analyze', 'анализирую изображение'),
                               ('browser', 'выполняю действие')):
            with self.subTest(tool=tool), patch.dict('sys.modules', {'gateway.run': gateway}):
                runner = types.SimpleNamespace(_agent_activity_summary=lambda agent: {'current_tool': tool})
                result = scope['_run_agent_timeout_result'](runner, worker, ctx)['final_response']
                self.assertIn(expected, result)
                self.assertNotIn(tool, result)

    def test_gateway_russian_catalog_covers_all_english_keys(self):
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for catalog integration')
        import yaml
        directory = Path(candidate) / 'locales'
        english = yaml.safe_load((directory / 'en.yaml').read_text())['gateway']
        russian = yaml.safe_load((directory / 'ru.yaml').read_text())['gateway']
        self.assertIn('Не удалось получить ответ', russian['errors']['unexpected_silence'])
        self.assertIn('Не удалось обработать сообщение', russian['errors']['no_credentials'])
        self.assertNotIn('сервис ИИ', russian['errors']['no_credentials'])
        self.assertNotIn('Проверьте подключение', russian['errors']['no_credentials'])
        for key, value in russian['errors'].items():
            if isinstance(value, str):
                for command in ('/retry', '/model', '/new', '/compress', '/login'):
                    self.assertNotIn(command, value)
                if key != 'empty_response_model_label':
                    self.assertNotIn('сервис ИИ', value)
                    self.assertNotIn('модел', value.lower())
        def check(en, ru, path='gateway'):
            for key, value in en.items():
                self.assertIn(key, ru, f'{path}.{key}')
                if isinstance(value, dict):
                    self.assertIsInstance(ru[key], dict)
                    check(value, ru[key], f'{path}.{key}')
        check(english, russian)

    def test_gateway_catalog_has_no_untranslated_english_sentences(self):
        import os
        import re
        import yaml
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for catalog integration')
        catalog = yaml.safe_load((Path(candidate) / 'locales/ru.yaml').read_text())['gateway']

        def check(value, path):
            if isinstance(value, dict):
                for key, child in value.items():
                    check(child, f'{path}.{key}')
            elif isinstance(value, str):
                literal = re.sub(r'\{[^{}]*\}', '', value)
                english_sentence = re.search(r'\b[A-Za-z]{3,}\s+[A-Za-z]{3,}\b', literal)
                self.assertFalse(english_sentence and not re.search(r'[А-Яа-яЁё]', literal), path)
                self.assertNotRegex(literal, '[\u3400-\u9fff]', path)
        check(catalog, 'gateway')

    def test_literal_agent_status_messages_have_no_english_prose(self):
        import os
        import re
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        offenders = []
        for path in (Path(candidate) / 'agent').glob('*.py'):
            for node in ast.walk(ast.parse(path.read_text())):
                if not isinstance(node, ast.Call):
                    continue
                if isinstance(node.func, ast.Attribute) and node.func.attr in {
                    '_emit_warning', '_emit_status', '_emit_wait_notice', '_emit_startup_warning',
                    '_emit_diagnostic_wait', '_emit_diagnostic_status', '_buffer_diagnostic_status',
                    '_vprint', '_safe_print', '_buffer_vprint', '_buffer_status',
                }:
                    values = node.args[:1]
                elif isinstance(node.func, ast.Name) and node.func.id in {'_vlines', '_plines', '_blines'}:
                    values = node.args[1:]
                else:
                    continue
                def literal_parts(part):
                    if isinstance(part, ast.Constant) and isinstance(part.value, str):
                        return part.value
                    if isinstance(part, ast.JoinedStr):
                        return ''.join(literal_parts(child) for child in part.values)
                    if isinstance(part, ast.BinOp):
                        return literal_parts(part.left) + literal_parts(part.right)
                    return ''
                for value in values:
                    text = literal_parts(value)
                    text = re.sub(r'Microsoft Entra ID|Nous Portal', '', text)
                    if re.search(r'[A-Za-z]{3,}\s+[A-Za-z]{3,}', text):
                        offenders.append(f'{path.name}:{node.lineno}')
                        break
        self.assertEqual(offenders, [])

    def test_automatic_recovery_notice_is_russian_without_commands(self):
        import os
        from typing import Any
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        tree = ast.parse((Path(candidate) / 'agent/turn_recovery_autorecover.py').read_text())
        fn = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'ladder_notice')
        scope = {'Any': Any}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), scope)
        notice = scope['ladder_notice'](object(), wait_s=30, cycle=2, total=3)
        self.assertIn('через 30 сек.', notice)
        self.assertIn('попытка 2/3', notice)
        self.assertNotIn('/stop', notice)
        self.assertNotIn('Provider', notice)

    def test_retry_wait_localizes_known_reset_time(self):
        import os
        import re
        from typing import Any
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        tree = ast.parse((Path(candidate) / 'agent/turn_recovery.py').read_text())
        fn = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'compute_error_backoff')
        scope = {'Any': Any, 're': re, 'reset_hint': lambda error: '~2h 16m', '_ZAI_POLICY_NOTES': {},
                 'logger': logging.getLogger('notice-test')}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), scope)
        statuses, waits = [], []
        agent = types.SimpleNamespace(_emit_diagnostic_status=statuses.append, _buffer_diagnostic_status=statuses.append,
            _emit_diagnostic_wait=waits.append, _client_log_context=lambda: '')
        retry = types.SimpleNamespace(LIVE_RETRY_WAIT_CAP_S=60, RETRY_AFTER_CAP_S=120,
            adaptive_rate_limit_backoff=lambda *args, **kwargs: (30, None),
            jittered_backoff=lambda *args, **kwargs: 30, provider_retry_after_seconds=lambda error: None)
        with patch.dict('sys.modules', {'agent.retry_utils': retry,
                'hermes_cli.anon_auth': types.SimpleNamespace(on_free_model=lambda *args: False)}):
            wait = scope['compute_error_backoff'](agent, Exception('limit'), retry_count=1, max_retries=3,
                is_rate_limited=True, is_zai_coding_overload=False, base_url='', model='example')
        self.assertEqual(wait, 30)
        self.assertIn('ограничение снимут примерно через 2 ч 16 мин.', waits[0])
        self.assertIn('автоматически через 30 сек.', waits[0])
        self.assertIn('2 ч 16 мин.', statuses[0])
        self.assertIn('попытка 2/3', statuses[0])
        self.assertNotIn('Rate limited', statuses[0])
        self.assertNotIn('retrying', waits[0])

    def test_failure_copy_and_subagent_notices_are_russian(self):
        import os
        import re
        from typing import Any, Optional
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        root = Path(candidate)
        source = (root / 'agent/turn_failure_copy.py').read_text()
        tree = ast.parse(source)
        class Reason:
            def __getattr__(self, name):
                return types.SimpleNamespace(value=name)
        scope = {'Any': Any, 'Optional': Optional, 'FailoverReason': Reason(),
                 'display_hermes_home': lambda: '/tmp/hermes'}
        names = {'_NEXT_STEPS_RETRY', '_EXHAUSTED_LEADS', '_EXHAUSTED_DEFAULT_LEAD',
                 '_EXHAUSTED_FIRST_ATTEMPT_LEADS', '_FAILURE_CODE_COPY', '_ONE_OFF_COPY',
                 '_SITE_COPY', '_NEXT_STEPS_LOOP', '_Defaults', 'exhausted_copy', 'site_copy',
                 'FAILURE_CAUSE_GLOSS', 'failure_cause_gloss'}
        nodes = [n for n in tree.body if
                 isinstance(n, (ast.FunctionDef, ast.ClassDef)) and n.name in names or
                 isinstance(n, ast.AnnAssign) and isinstance(n.target, ast.Name) and n.target.id in names or
                 isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id in names for t in n.targets)]
        exec(compile(ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[])), '<candidate>', 'exec'), scope)
        result = scope['exhausted_copy']('rate_limit', label='example', attempts=3,
                                         summary='SECRET original provider error', reset_seconds=8160)
        self.assertIn('3 попытках', result)
        self.assertIn('2 ч 16 мин.', result)
        self.assertIn('продолжай', result)
        self.assertNotIn('SECRET', result)
        self.assertNotIn('/retry', result)
        for code in scope['_SITE_COPY']:
            with self.subTest(code=code):
                text = scope['site_copy'](code, model='model', label='service', attempts=3, limit=20, tokens=500, window=1000)
                self.assertRegex(text, '[А-Яа-я]')
                self.assertNotRegex(text, r'/retry|/model|/new')
        delegate = ast.parse((root / 'tools/delegate_tool_progress.py').read_text())
        functions = [n for n in delegate.body if isinstance(n, ast.FunctionDef)
                     and n.name in {'_format_duration', 'format_subagent_failure_line'}]
        exec(compile(ast.fix_missing_locations(ast.Module(body=functions, type_ignores=[])), '<candidate>', 'exec'), scope)
        module = types.SimpleNamespace(failure_cause_gloss=scope['failure_cause_gloss'])
        with patch.dict('sys.modules', {'agent.turn_failure_copy': module}):
            notice = scope['format_subagent_failure_line']('проверка', 'failed',
                error='SECRET raw exception', duration_seconds=13, failure_reason='rate_limit')
        self.assertIn('13 сек.', notice)
        self.assertIn('сервис ИИ временно ограничил доступ', notice)
        self.assertNotIn('SECRET', notice)
        self.assertNotIn('/agents', notice)

    def test_billing_free_access_and_timeout_copy_are_localized(self):
        import os
        from typing import Any, Optional
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        root = Path(candidate)
        def functions(path, names, scope):
            tree = ast.parse((root / path).read_text())
            nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in names]
            exec(compile(ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[])), '<candidate>', 'exec'), scope)
        scope = {'Optional': Optional, '_is_nous_inference_route': lambda *args: False}
        functions('agent/conversation_loop.py', {'_billing_or_entitlement_message', '_billing_terminal_label'}, scope)
        billing = types.SimpleNamespace(build_billing_block=lambda **kwargs: types.SimpleNamespace(billing_url=None))
        with patch.dict('sys.modules', {'agent.billing_links': billing}):
            confirmed = scope['_billing_or_entitlement_message'](capability='model access', provider='example',
                                                                 base_url='', model='model')
            uncertain = scope['_billing_or_entitlement_message'](capability='model access', provider='example',
                                                                 base_url='', model='model', unverified=True)
        self.assertIn('исчерпании', confirmed)
        self.assertIn('причина не подтверждена', uncertain)
        self.assertIn('фильтр безопасности', uncertain)
        self.assertNotIn('SECRET', scope['_billing_terminal_label']('SECRET error', False))
        self.assertNotIn('/model', confirmed + uncertain)
        scope = {'Any': Any, 'GUEST_MODEL': 'free-model'}
        functions('hermes_cli/anon_auth.py', {'welcome_refusal_copy'}, scope)
        for reason in ('model_not_free', 'feature_not_free', 'at_capacity', 'admission_closed', 'rate_limited'):
            with self.subTest(reason=reason):
                text = scope['welcome_refusal_copy']({'reason': reason, 'retry_after': 30}, model='example')
                self.assertRegex(text, '[А-Яа-я]')
                self.assertNotIn('/login', text)
        scope = {'Optional': Optional}
        functions('agent/thinking_timeout_guidance.py', {'build_thinking_timeout_guidance'}, scope)
        timeout = scope['build_thinking_timeout_guidance']('service', 'example')
        self.assertIn('продолжай', timeout)
        self.assertNotIn('/reasoning', timeout)

    def test_connection_and_scheduled_failure_notices_keep_useful_details(self):
        import os
        from typing import Any, Optional
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        root = Path(candidate)
        def extract(path, names, scope):
            tree = ast.parse((root / path).read_text())
            nodes = [node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name in names]
            exec(compile(ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[])), '<candidate>', 'exec'), scope)
        scope = {'Any': Any, 'Optional': Optional, 'LARGE_REQUEST_HINT_BYTES': 256 * 1024}
        extract('agent/stream_diag.py', {'_failed_request', '_request_body_bytes', 'connect_exhausted_notice'}, scope)
        error = Exception('PRIVATE RAW ERROR')
        error.request = types.SimpleNamespace(url='https://example.test/api', content=b'x' * (300 * 1024))
        notice = scope['connect_exhausted_notice'](error, attempts=3, base_url='')
        self.assertIn('example.test', notice)
        self.assertIn('3 попыток', notice)
        self.assertIn('300 КБ', notice)
        self.assertIn('большие запросы', notice)
        self.assertNotIn('PRIVATE', notice)
        scope = {'Any': Any, 'Optional': Optional, '_TRANSIENT_REASONS': {'rate_limit'},
                 '_provider_failure_cause': lambda reason: 'сервис ИИ временно ограничил доступ',
                 '_PROVIDER_FAILURE_ACTION': {}, '_DEFAULT_FAILURE_ACTION': ''}
        extract('cron/scheduler_failure_copy.py', {'provider_failure_notice', 'generic_failure_notice', 'blocked_config_notice'}, scope)
        notice = scope['provider_failure_notice']('Проверка', 'job', 'rate_limit',
            backup_provider_phrase='Резервный сервис не настроен.')
        self.assertIn('Проверка', notice)
        self.assertIn('не выполнена', notice)
        self.assertNotIn('сервис ИИ', notice)
        self.assertNotIn('hermes cron', notice)
        self.assertNotIn('RAW', scope['generic_failure_notice']('Проверка', 'job', 'RAW ERROR'))
        self.assertIn('не удалось получить доступ', scope['blocked_config_notice'](
            'Проверка', 'provider credential missing: test'))
        self.assertIn('нет возможности доставить результат', scope['blocked_config_notice'](
            'Проверка', 'delivery platform is unavailable'))
        hold_scope = {'Any': Any, 'Optional': Optional, '_window_end': lambda seconds: 'end',
                      'safe_strftime': lambda date, fmt: '10:00 UTC'}
        extract('cron/quota_hold.py', {'hold_notice'}, hold_scope)
        hold = hold_scope['hold_notice']({'schedule': {'kind': 'cron'}}, 7200)
        self.assertIn('2.0 ч', hold)
        self.assertIn('10:00 UTC', hold)
        self.assertIn('приостановлена', hold)

    def test_startup_dependency_messages_are_russian(self):
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        tree = ast.parse((Path(candidate) / 'hermes_cli/main_dep_hints.py').read_text())
        functions = [n for n in tree.body if isinstance(n, ast.FunctionDef)]
        scope = {}
        exec(compile(ast.fix_missing_locations(ast.Module(body=functions, type_ignores=[])), '<candidate>', 'exec'), scope)
        missing = scope['missing_optional_deps_message']('dashboard', 'packages', 'all')
        blocked = scope['smart_app_control_block_message'](Exception('DLL load failed: _ssl'))
        self.assertIn('отсутствуют необходимые компоненты', missing)
        self.assertIn('безопасности Windows заблокировала', blocked)
        self.assertIsNone(scope['smart_app_control_block_message'](Exception('other')))
        self.assertNotIn('hermes pm', missing)

    def test_fallback_notices_explain_the_cause_in_russian(self):
        import os
        from typing import Any
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        root = Path(candidate)
        tree = ast.parse((root / 'hermes_cli/fallback_config.py').read_text())
        fn = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == 'pre_agent_fallback_notice')
        scope = {'Any': Any}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), scope)
        text = scope['pre_agent_fallback_notice']('основной', 'model-a', 'резервный', 'model-b')
        self.assertIn('model-a', text)
        self.assertIn('model-b', text)
        self.assertIn('недоступен', text)
        self.assertIn('резервную модель', text)
        tree = ast.parse((root / 'agent/chat_completion_helpers.py').read_text())
        class Reason:
            def __getattr__(self, name):
                return name
        nodes = [n for n in tree.body if isinstance(n, ast.Assign) and any(
            isinstance(t, ast.Name) and t.id == '_FALLBACK_REASON_LABELS' for t in n.targets)
            or isinstance(n, ast.FunctionDef) and n.name == '_fallback_reason_text']
        scope = {'FailoverReason': Reason()}
        exec(compile(ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[])), '<candidate>', 'exec'), scope)
        self.assertEqual(scope['_fallback_reason_text']('rate_limit'), 'временное ограничение запросов')
        self.assertEqual(scope['_fallback_reason_text']('auth'), 'ошибка авторизации')
        self.assertEqual(scope['_fallback_reason_text']('unexpected'), 'ошибка сервиса')

    def test_nous_access_messages_keep_distinct_causes(self):
        import os
        from typing import Optional
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        tree = ast.parse((Path(candidate) / 'hermes_cli/nous_account.py').read_text())
        names = {'format_nous_portal_entitlement_message', '_no_paid_access_message'}
        nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in names]
        scope = {'Optional': Optional, 'NousPortalAccountInfo': object,
                 'NousPaidServiceAccessInfo': lambda: None,
                 '_is_anonymous_tier': lambda info: False,
                 'nous_portal_billing_url': lambda info: 'https://example.test/billing',
                 'FREE_TIER_NEEDS_ACCOUNT': 'нужен аккаунт', 'FREE_TIER_NEEDS_ACCOUNT_CHAT': 'нужен аккаунт'}
        exec(compile(ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[])), '<candidate>', 'exec'), scope)
        access = types.SimpleNamespace(member_spend_cap_exceeded=True, member_spend_cap_usd=25,
            member_spend_usd=24, has_active_subscription=True, active_subscription_is_paid=True, reason='no_usable_credits')
        info = types.SimpleNamespace(tool_gateway_entitled=False, logged_in=True, paid_service_access=False,
            paid_service_access_info=access)
        text = scope['format_nous_portal_entitlement_message'](info)
        self.assertIn('лимит расходов участника', text)
        self.assertIn('$25.00', text)
        self.assertIn('$24.00', text)
        self.assertNotIn('hermes model', text)
        access.member_spend_cap_exceeded = False
        self.assertIn('Средства Nous Portal исчерпаны', scope['format_nous_portal_entitlement_message'](info))
        info.tool_gateway_entitled = True
        self.assertIsNone(scope['format_nous_portal_entitlement_message'](info))
        self.assertIn('не входит', scope['format_nous_portal_entitlement_message'](
            types.SimpleNamespace(tool_gateway_entitled=True, tool_gateway_entitled_for=lambda category: False),
            coverage_category='web'))

    def test_gateway_attachment_and_channel_messages_are_russian(self):
        import os
        from typing import Any, Optional
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        root = Path(candidate)
        scope = {'Any': Any, 'Optional': Optional, 'HostGateway': object}
        for path, names in [('gateway/host_attach.py', {'attach_message', '_unknown_served_message',
                                  '_refuse_message', 'standalone_rescan_message'}),
                            ('gateway/channel_directory.py', {'format_directory_for_display'})]:
            tree = ast.parse((root / path).read_text())
            nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in names]
            exec(compile(ast.fix_missing_locations(ast.Module(body=nodes, type_ignores=[])), '<candidate>', 'exec'), scope)
        owner = types.SimpleNamespace(describe=lambda: 'PID 42')
        self.assertIn('профиль «тест»', scope['attach_message'](owner, 'тест'))
        self.assertIn('повторит попытку', scope['_unknown_served_message'](owner, 'тест'))
        self.assertIn('Второй шлюз не запущен', scope['_refuse_message'](owner, 'тест'))
        self.assertNotIn('hermes gateway', scope['_refuse_message'](owner, 'тест'))
        self.assertIn('Нет подключённых', scope['format_directory_for_display']({}))
        self.assertIn('каналы ещё не обнаружены', scope['format_directory_for_display']({'telegram': []}))

    def test_diagnostic_status_is_localized_without_rewriting_normal_text(self):
        import os
        import re
        from typing import Any, Optional
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        tree = ast.parse((Path(candidate) / 'gateway/run.py').read_text())
        method = next(node for node in tree.body if isinstance(node, ast.FunctionDef)
                      and node.name == '_prepare_gateway_status_message')
        class DiagnosticText(str):
            pass
        scope = {'Any': Any, 'Optional': Optional, 're': re, 'logger': logging.getLogger('notice-test'),
                 '_gateway_surface_passes_raw_text': lambda platform: platform == 'api_server',
                 '_redact_gateway_user_facing_secrets': lambda text: text.replace('SECRET', '[скрыто]'),
                 '_TELEGRAM_NOISY_STATUS_RE': re.compile(r'never-matches'),
                 '_COMPRESSION_PROGRESS_STATUS_RE': re.compile(r'Compacting context'),
                 '_gateway_compression_progress_notices_enabled': lambda: True,
                 '_looks_like_gateway_provider_error': lambda text: False}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[method], type_ignores=[])), '<candidate>', 'exec'), scope)
        prepare = scope['_prepare_gateway_status_message']
        module = types.SimpleNamespace(DiagnosticText=DiagnosticText)
        with patch.dict('sys.modules', {'gateway.warning_notifications': module}), self.assertLogs('notice-test', 'WARNING') as logs:
            self.assertIn('Не удалось получить ответ', prepare('telegram', 'warn', DiagnosticText('Empty response from model SECRET')))
            self.assertIn('причина неизвестна', prepare('telegram', 'warn', DiagnosticText('Billing unverified by provider')))
            self.assertIn('причина неизвестна', prepare('telegram', 'warn', DiagnosticText('Billing unverified; possible content filter rejection')))
            self.assertIn('$0.42', prepare('telegram', 'warn', DiagnosticText('Estimated cost of these attempts: ~$0.42')))
            self.assertIn('Не удалось выполнить запрос', prepare('telegram', 'warn', DiagnosticText('A new unexpected diagnostic')))
            self.assertIn('Не удалось получить ответ', prepare('telegram', 'warn', 'Empty response from model'))
        self.assertNotIn('SECRET', ' '.join(logs.output))
        with patch.dict('sys.modules', {'gateway.warning_notifications': module}):
            self.assertEqual(prepare('telegram', 'interim', 'Hello, world'), 'Hello, world')
            with self.assertLogs('notice-test', 'WARNING'):
                self.assertNotIn('Original diagnostic', prepare('api_server', 'warn', DiagnosticText('Original diagnostic')))
        with patch.dict('sys.modules', {'gateway.warning_notifications': module}), self.assertLogs('notice-test', 'WARNING') as diagnostic:
            self.assertEqual(prepare('telegram', 'warn', DiagnosticText('Ошибка сервиса OpenAI API')), '⚠️ Возникла неполадка.')
            self.assertIsNone(prepare('telegram', 'lifecycle', DiagnosticText('Служебный запуск OpenAI API')))
        self.assertIn('OpenAI API', ' '.join(diagnostic.output))
        with patch.dict('sys.modules', {'gateway.warning_notifications': module}), self.assertLogs('notice-test', 'WARNING'):
            mixed = '⚠ Compression aborted: Бюджет повторов исчерпан. No messages were dropped.'
            localized = prepare('telegram', 'warn', DiagnosticText(mixed))
            self.assertIsNone(localized)
        formatter = next(node for node in tree.body if isinstance(node, ast.FunctionDef)
                         and node.name == '_gateway_provider_error_reply')
        exec(compile(ast.fix_missing_locations(ast.Module(body=[formatter], type_ignores=[])), '<candidate>', 'exec'), scope)
        patterns = [n for n in tree.body if isinstance(n, ast.Assign)
                    and getattr(n.targets[0], 'id', '') in ('_GATEWAY_AUTH_ERROR_RE', '_GATEWAY_RATE_LIMIT_RE')]
        exec(compile(ast.Module(body=patterns, type_ignores=[]), '<candidate>', 'exec'), scope)
        scope['_looks_like_gateway_provider_error'] = lambda text: True
        with self.assertLogs('notice-test', 'WARNING') as diagnostic:
            text = prepare('telegram', 'warn', DiagnosticText('Provider authentication failed: SECRET API key'))
            quota = prepare('telegram', 'warn', DiagnosticText('Provider authentication failed: quota exhausted (429)'))
        self.assertEqual(text, '⚠️ ' + self.notice.ACCESS_FAILURE)
        self.assertNotIn('администратора', quota)
        self.assertNotIn('SECRET', ' '.join(diagnostic.output))
        self.assertIn('Provider authentication failed', ' '.join(diagnostic.output))

    def test_error_messages_explain_incomplete_work_without_internal_details(self):
        for code in self.notice._COPY:
            with self.subTest(code=code):
                text = self.render(code, result={'brai_connection_kind':'external'})
                self.assertEqual(text, '⚠️ ' + self.notice._COPY[code])
                self.assertEqual(text.count('⚠️'), 1)
                self.assertNotIn('Работа не завершена', text)
                for detail in ('Код:', code, 'HTTP', 'номер в журнале', 'сторонний сервис', 'локальное подключение'):
                    self.assertNotIn(detail.lower(), text.lower())
        text = self.render('overloaded', result={'brai_connection_kind':'external'}, partial=True)
        self.assertIn('Некоторые действия могли уже выполниться', text)

    def test_connection_origin_requires_evidence(self):
        kind = self.notice.connection_kind
        self.assertEqual(kind('openai-codex', 'https://chatgpt.com/backend-api/codex'), 'external')
        self.assertEqual(kind('openrouter', 'https://openrouter.ai/api/v1'), 'external')
        self.assertEqual(kind('openai-codex', 'https://chatgpt.com.other.invalid/v1'), 'unknown')
        self.assertEqual(kind('openai-codex', 'https://localhost/v1'), 'local')
        self.assertEqual(kind('ollama', 'https://example.invalid/v1'), 'unknown')
        self.assertEqual(kind('custom:cloud', 'https://example.invalid/v1'), 'unknown')
        self.assertEqual(kind('openai-codex', 'https://user:pass@chatgpt.com/v1'), 'unknown')
        self.assertEqual(kind(None, None), 'unknown')
        registry = types.SimpleNamespace(PROVIDER_REGISTRY={'anthropic':types.SimpleNamespace(inference_base_url='https://api.anthropic.com/v1')})
        with patch.dict('sys.modules', {'hermes_cli.auth':registry}):
            self.assertEqual(kind('anthropic', 'https://api.anthropic.com/v1'), 'external')
            self.assertEqual(kind('anthropic', 'https://private.example/v1'), 'unknown')

    def test_connection_origin_is_not_shown_to_user(self):
        for code in self.notice._MODEL_CODES:
            with self.subTest(code=code):
                outputs = [self.render(code, result={'brai_connection_kind':kind})
                           for kind in ('external', 'local', 'unknown')]
                self.assertEqual(outputs[0], outputs[1])
                self.assertEqual(outputs[1], outputs[2])
                for detail in ('сторонний', 'локальное подключение', 'на чьей стороне', 'ChatGPT', 'Codex'):
                    self.assertNotIn(detail.lower(), outputs[0].lower())

    def test_composed_formatter_hides_typed_stream_failure_details(self):
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for native integration')
        path = Path(candidate) / 'gateway/russian_failure_notice.py'
        spec = importlib.util.spec_from_file_location('candidate_russian_failure_notice', path)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        for code in ('stream_drop', 'timeout'):
            with self.subTest(code=code), self.assertLogs(self.log, 'WARNING') as records:
                text = module.explain_failure('', surface={'code':'unknown','layer':'streaming'}, diagnostic='',
                    logger=self.log, redact=lambda value:value,
                    result={'brai_failure_kind':code,'brai_connection_kind':'external'})
            self.assertNotIn(code, text)
            self.assertIn('code=' + code, records.output[0])
            self.assertIn('Попробуйте', text)

    def test_error_meaning_and_unverified_billing(self):
        self.assertEqual(self.render('overloaded'), '⚠️ Не удалось получить ответ. Попробуйте позже.')
        for code in ('auth', 'auth_permanent'):
            text = self.render(code)
            self.assertIn('без доступа к модели', text)
            self.assertIn('администратора', text)
            self.assertNotIn('позже', text)
        text = self.render('billing', billing_unverified=True)
        self.assertIn('Причина пока неизвестна', text)
        self.assertNotIn('подписк', text.lower())
        self.assertIn('Причина пока неизвестна', self.render('unknown'))
        self.assertIn('Изображение слишком большое', self.render('image_too_large'))
        self.assertIn('Не удалось прочитать изображение', self.render('image_corrupt'))

    def test_reset_and_partial_are_preserved(self):
        text = self.notice.explain_failure('english', surface={'code':'rate_limit','resets_at':1121},
            diagnostic='', logger=self.log, redact=str, partial=True, now=1000,
            delivered_partial='Начатый ответ.')
        self.assertTrue(text.startswith('Начатый ответ.'))
        self.assertIn('примерно 3 мин.', text)
        self.assertIn('Некоторые действия могли уже выполниться', text)
        text = self.render('context_overflow', result={'brai_session_reset':True})
        self.assertIn('начат новый', text)
        self.assertIn('Предыдущий разговор сохранён', text)
        self.assertNotIn('/compress', text)

    def test_subscription_limit_is_distinct_from_generic_throttling(self):
        text = self.render('rate_limit', result={'brai_subscription_limit':True,
            'brai_connection_kind':'external','failure_resets_at':1121}, now=1000, partial=True)
        self.assertIn('предел подписки', text)
        self.assertIn('примерно 3 мин.', text)
        self.assertIn('Некоторые действия могли уже выполниться', text)
        self.assertNotIn('ChatGPT', text)
        self.assertNotIn('/retry', text)
        later = self.render('rate_limit', result={'brai_subscription_limit':True,
            'failure_resets_at':9160}, now=1000)
        self.assertIn('примерно 2 ч 16 мин.', later)
        self.assertIn('предел подписки', self.render('billing', result={'brai_subscription_limit':True}))
        self.assertNotIn('подписк', self.render('rate_limit').lower())

    def test_no_failure_copy_suggests_commands(self):
        for code in [*self.notice._COPY, 'unknown']:
            for kind in ('external', 'local', 'unknown'):
                with self.subTest(code=code, kind=kind):
                    text = self.render(code, result={'brai_connection_kind': kind})
                    for command in ('/retry', '/model', '/new', '/compress'):
                        self.assertNotIn(command, text)

    def test_diagnostic_is_redacted_and_failure_to_log_does_not_leak_original(self):
        with self.assertLogs(self.log, 'WARNING') as records:
            text = self.notice.explain_failure('secret original', surface={'code':'auth'},
                diagnostic='secret', logger=self.log, redact=lambda value: '[скрыто]')
        self.assertIn('[скрыто]', records.output[0])
        self.assertNotIn('secret', records.output[0] + text)
        text = self.notice.explain_failure('secret original', surface={'code':'auth'},
            diagnostic='secret', logger=self.log, redact=lambda value: 1/0)
        self.assertNotIn('secret', text)

    def test_linked_diagnostic_preserves_redacted_facts_without_answer_text(self):
        result = {'brai_original_error':'Provider details and repair: TOKEN-SECRET',
                  'brai_error_provider':'openai-codex', 'brai_error_model':'private-model',
                  'brai_http_status':503, 'brai_attempts':3, 'api_calls':4,
                  'brai_connection_kind':'external', 'failure_resets_at':1121,
                  'failure_retryable':True, 'session_id':'session-test'}
        with self.assertLogs(self.log, 'WARNING') as records:
            text = self.notice.explain_failure('original', surface={'code':'overloaded'},
                diagnostic='failure TOKEN-SECRET', logger=self.log,
                redact=lambda value: value.replace('TOKEN-SECRET', '[скрыто]'),
                result=result, delivered_partial='Личная часть ответа')
        record = records.output[0]
        self.assertIn('Provider details and repair: [скрыто]', record)
        self.assertIn('brai_error_provider', record)
        self.assertIn('private-model', record)
        self.assertIn('brai_attempts', record)
        self.assertIn('failure_resets_at', record)
        self.assertIn('failure_retryable', record)
        self.assertIn('session-test', record)
        self.assertIn('http=503', record)
        self.assertNotIn('TOKEN-SECRET', record + text)
        self.assertNotIn('Личная часть ответа', record)
        self.assertNotIn('openai-codex', text)
        self.assertNotIn('Provider details', text)
        self.assertNotIn('HTTP 503', text)
        self.assertNotIn('Номер в журнале:', text)

    def test_context_rejection_hides_diagnostic_sizes(self):
        result = {'brai_failure_kind':'server_context_rejection','brai_connection_kind':'local',
                  'brai_request_tokens':24000,'brai_context_window':80000}
        text = self.render('server_error', result=result)
        for detail in ('24,000', '80,000', 'токен', 'локальное подключение', '/compress'):
            self.assertNotIn(detail, text)
        text = self.render('context_overflow', result={'compaction_disabled':True,'failure_retryable':False})
        self.assertIn('Разговор стал слишком длинным', text)
        self.assertNotIn('/compress', text)

    def test_terminal_error_keeps_status_and_attempts_for_diagnostics(self):
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for API error integration')
        tree = ast.parse((Path(candidate) / 'agent/turn_api_error.py').read_text())
        outer = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'handle_api_error')
        fn = next(node for node in outer.body if isinstance(node, ast.FunctionDef) and node.name == '_verdict')
        fn.returns = None
        for arg in fn.args.args + fn.args.kwonlyargs:
            arg.annotation = None
        scope = {'ApiErrorVerdict':lambda **kwargs:kwargs,
                 'api_error':types.SimpleNamespace(status_code=503),
                 'agent':types.SimpleNamespace(provider='openai-codex', model='example'),
                 'retry_count':3, 'max_retries':3, 'thinking_spinner':None, 'messages':[],
                 'active_system_prompt':'', 'conversation_history':[], 'approx_tokens':0,
                 'compression_attempts':0, '_provider_overflow_recovery_pending':False}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), scope)
        result = scope['_verdict']('return', {'failure_reason':'overloaded'})['result']
        self.assertEqual(result['brai_http_status'], 503)
        self.assertEqual(result['brai_attempts'], 3)
        self.assertEqual(result['brai_error_provider'], 'openai-codex')
        self.assertEqual(result['brai_error_model'], 'example')
        kept = scope['_verdict']('return', {'brai_attempts':1})['result']
        self.assertEqual(kept['brai_attempts'], 1)

    def test_provider_error_marker_survives_only_confirmed_subscription_limit(self):
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for API error integration')
        tree = ast.parse((Path(candidate) / 'agent/turn_api_error.py').read_text())
        outer = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'handle_api_error')
        fn = next(node for node in outer.body if isinstance(node, ast.FunctionDef) and node.name == '_verdict')
        fn.returns = None
        for arg in fn.args.args + fn.args.kwonlyargs:
            arg.annotation = None
        from agent import error_classifier as classifier
        scope = {'ApiErrorVerdict': lambda **kwargs: kwargs,
            'api_error': types.SimpleNamespace(status_code=429, body={'error': {'type': 'usage_limit_reached'}}),
            'agent': types.SimpleNamespace(provider='openai-codex', model='example'),
            'retry_count': 3, 'max_retries': 3, 'thinking_spinner': None, 'messages': [],
            'active_system_prompt': '', 'conversation_history': [], 'approx_tokens': 0,
            'compression_attempts': 0, '_provider_overflow_recovery_pending': False}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), scope)
        with patch.dict('sys.modules', {'agent.error_classifier': classifier}):
            def marked(reason='rate_limit'):
                return scope['_verdict']('return', {'failure_reason': reason})['result'].get('brai_subscription_limit')
            self.assertTrue(marked())
            self.assertTrue(marked('billing'))
            scope['api_error'].body = {'error': {'type': 'usage_limit_reached', 'code': 'rate_limit_exceeded'}}
            self.assertTrue(marked())
            scope['api_error'].body = {'error': {'code': 'usage_limit_reached'}}
            self.assertTrue(marked())
            scope['api_error'].body = {'error': {'type': 'rate_limit_exceeded'}}
            self.assertIsNone(marked())
            scope['api_error'].body = {'error': {'type': 'usage_limit_reached'}}
            scope['agent'].provider = 'openai'
            self.assertIsNone(marked())
            scope['agent'].provider = 'openai-codex'
            scope['api_error'].status_code = 503
            self.assertIsNone(marked())
            scope['api_error'].status_code = 429
            scope['api_error'].body = None
            scope['api_error'].response = types.SimpleNamespace(json=lambda: {'error': {'type': 'usage_limit_reached'}})
            self.assertTrue(marked())

    def test_engine_marks_distinct_rejections_before_gateway(self):
        import os
        import re
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for overflow integration')
        tree = ast.parse((Path(candidate) / 'agent/turn_overflow.py').read_text())
        fn = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == '_recover_context_length')
        fn.returns = None
        for arg in fn.args.args + fn.args.kwonlyargs:
            arg.annotation = None
        scope = {'parse_available_output_tokens_from_error':lambda value:None,
                 'is_output_cap_error':lambda value:True, 're':re}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), scope)
        agent = types.SimpleNamespace(context_compressor=types.SimpleNamespace(context_length=80000), log_prefix='')
        state = types.SimpleNamespace(agent=agent, fail_turn=lambda message, **kwargs:kwargs)
        result = scope['_recover_context_length'](state, None, 'output cap')
        self.assertEqual(result['brai_failure_kind'], 'output_cap_exceeded')
        text = self.render('context_overflow', result=result)
        self.assertIn('попросить более короткий ответ', text)
        self.assertNotIn('/compress', text)
        scope['is_output_cap_error'] = lambda value:False
        scope['_adopt_provider_context_limit'] = lambda *args:None
        scope['is_local_endpoint'] = lambda value:True
        scope['_UNEXPLAINED_REJECTION_FRACTION'] = .75
        scope['site_copy'] = lambda *args, **kwargs:'size error'
        scope['FailoverReason'] = types.SimpleNamespace(server_error=types.SimpleNamespace(value='server_error'))
        agent.base_url = 'http://127.0.0.1:1234'
        agent.model = 'test-model'
        agent.max_tokens = 1000
        state.request_tokens = lambda:23000
        result = scope['_recover_context_length'](state, None, 'context too large')
        self.assertEqual(result['brai_failure_kind'], 'server_context_rejection')
        self.assertEqual(result['brai_request_tokens'], 24000)
        self.assertEqual(result['brai_context_window'], 80000)

    def test_original_error_is_separated_from_delivered_answer(self):
        import os
        import sys
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for recovery integration')
        tree = ast.parse((Path(candidate) / 'agent/turn_recovery.py').read_text())
        selected = [node for node in tree.body if isinstance(node, ast.FunctionDef)
                    and node.name in {'_failed_turn_result', '_with_delivered_partial', 'nonretryable_client_error_result'}]
        for node in selected:
            node.returns = None
            for arg in node.args.args + node.args.kwonlyargs:
                arg.annotation = None
        reasons = types.SimpleNamespace(content_policy_blocked='policy', billing='billing',
            model_not_found='missing', upstream_blocked='blocked', ssl_cert_verification='tls')
        scope = {'Optional':object, 'Any':object, 'FailoverReason':reasons, '_NONRETRYABLE_LABELS':{},
                 'provider_label_for':lambda provider:'service', 'display_hermes_home':lambda:'/test',
                 '_welcome_tier_guidance':lambda *a,**k:'',
                 '_missing_vendor_prefix_suggestion':lambda *a:None, '_vlines':lambda *a:None,
                 '_stamp_limit_reset':lambda *a:None, 'nonretryable_copy':lambda *a,**k:'original diagnostic',
                 'logger':self.log}
        exec(compile(ast.fix_missing_locations(ast.Module(body=selected, type_ignores=[])), '<candidate>', 'exec'), scope)
        agent = types.SimpleNamespace(_flush_status_buffer=lambda:None, _summarize_api_error=lambda error:'summary',
            _emit_diagnostic_status=lambda *args:None, verbose_logging=False, log_prefix='',
            _persist_session=lambda *args:None)
        from enum import Enum
        class Reason(Enum):
            format = 'format'
        classified = types.SimpleNamespace(reason=Reason.format, is_auth=False, retryable=False)
        modules = {'agent.conversation_loop':types.SimpleNamespace(_billing_failure_result=None, _content_policy_blocked_result=None)}
        with patch.dict('sys.modules', modules):
            result = scope['nonretryable_client_error_result'](agent, Exception('error'), classified,
                status_code=400, api_kwargs=None, api_messages=[], messages=[], conversation_history=[],
                api_call_count=1, approx_tokens=0, provider='test', base_url='test', model='test',
                delivered='Личная часть ответа')
        self.assertEqual(result['brai_original_error'], 'original diagnostic')
        self.assertEqual(result['brai_delivered_partial'], 'Личная часть ответа')
        self.assertNotIn('Личная часть ответа', result['brai_original_error'])
        scope.update({'_print_nonretryable_auth_guidance': lambda *a, **kw: None,
                      'CONTENT_POLICY_NEXT_STEPS': 'попробуйте изменить запрос',
                      'content_policy_copy': lambda **kw: 'ошибка',})
        modules['agent.conversation_loop'] = types.SimpleNamespace(
            _billing_failure_result=lambda **kw: {'failed': True, 'final_response': 'ошибка'},
            _content_policy_blocked_result=lambda *a, **kw: {'failed': True, 'final_response': 'ошибка'})
        for reason in (reasons.content_policy_blocked, reasons.billing):
            with patch.dict('sys.modules', modules):
                blocked = scope['nonretryable_client_error_result'](agent, Exception('error'),
                    types.SimpleNamespace(reason=reason, is_auth=False, retryable=False),
                    status_code=400, api_kwargs=None, api_messages=[], messages=[], conversation_history=[],
                    api_call_count=1, approx_tokens=0, provider='test', base_url='test', model='test',
                    delivered='Личная часть ответа')
            self.assertEqual(blocked['brai_delivered_partial'], 'Личная часть ответа')
            self.assertTrue(blocked['final_response'].startswith('Личная часть ответа'))
            self.assertTrue(blocked['brai_partial_in_final'])

    def test_tool_validation_distinguishes_incomplete_and_unknown_actions(self):
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for tool validation')
        tree = ast.parse((Path(candidate) / 'agent/turn_tool_validation.py').read_text())
        fn = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == '_partial_exit')
        fn.returns = None
        for arg in fn.args.args + fn.args.kwonlyargs:
            arg.annotation = None
        scope = {'close_interrupted_tool_sequence': lambda *args: None,
                 'stamp_failure': lambda value, reason, retryable: {**value, 'failure_reason':reason}}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), scope)
        agent = types.SimpleNamespace(_persist_session=lambda *args: None)
        for kind in ('invalid_tool_call', 'truncated_tool_call'):
            result = scope['_partial_exit'](agent, [], [], 1, 'detail', brai_failure_kind=kind)
            self.assertEqual(result['brai_failure_kind'], kind)
            self.assertEqual(result['failure_reason'], 'truncated')

    def test_origin_tracks_actual_connection_after_fallback(self):
        import contextlib
        import os
        import sys
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for runner integration')
        tree = ast.parse((Path(candidate) / 'gateway/run_turn_runner.py').read_text())
        cls = next(node for node in tree.body if isinstance(node, ast.ClassDef)
                   and any(isinstance(m, ast.FunctionDef) and m.name == '_run_conversation_with_approval' for m in node.body))
        method = next(m for m in cls.body if isinstance(m, ast.FunctionDef) and m.name == '_run_conversation_with_approval')
        scope = {'_accepts_keyword': lambda *args: False, 'suppress':contextlib.suppress}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[method], type_ignores=[])), '<candidate>', 'exec'), scope)
        source = types.SimpleNamespace(user_id='1', user_name='test', is_bot=False)
        ctx = types.SimpleNamespace(session_key='s', message='hello', source=source, session_id='s',
            title_user_message=None, persist_user_display_kind=None, persist_user_display_metadata=None,
            moa_config=None, inbound_message_id=None, mute_notification_reply=False)
        runner = types.SimpleNamespace(_ctx=ctx, _approval_notify_sync=lambda *args: None,
                                       _native_image_run_message=lambda: 'hello')
        agent = types.SimpleNamespace(provider='ollama', base_url='http://localhost:1234')
        def run(*args, **kwargs):
            agent.provider, agent.base_url = 'openai-codex', 'https://chatgpt.com/backend-api/codex'
            return {'failed':True, 'failure_reason':'server_error'}
        agent.run_conversation = run
        modules = {
            'gateway.run': types.SimpleNamespace(_wrap_current_message_with_observed_context=lambda text, context: text),
            'tools.approval': types.SimpleNamespace(register_gateway_notify=lambda *args: None, unregister_gateway_notify=lambda *args: None),
            'tools.approval_context': types.SimpleNamespace(set_current_session_key=lambda value: None, reset_current_session_key=lambda value: None),
            'tools.approval_conversation': types.SimpleNamespace(turn_scope=None, enabled=lambda: False, resume_note=None, gateway_generation=None),
            'agent.notification_presentation': types.SimpleNamespace(notification_turn=lambda *args, **kwargs: contextlib.nullcontext()),
            'brai_files': types.SimpleNamespace(inbound_handoff=lambda *args, **kwargs: contextlib.nullcontext()),
            'gateway.russian_failure_notice': self.notice,
        }
        with patch.dict(sys.modules, modules):
            result = scope['_run_conversation_with_approval'](runner, agent, [], None, None, None)
        self.assertEqual(result['brai_connection_kind'], 'external')
        self.assertNotIn('Сторонний сервис ИИ', self.render('server_error', result=result))

    def test_runner_preserves_error_facts_for_gateway(self):
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for runner integration')
        tree = ast.parse((Path(candidate) / 'gateway/run_turn_runner.py').read_text())
        common = next(node for node in ast.walk(tree) if isinstance(node, ast.Assign)
                      and any(isinstance(target, ast.Name) and target.id == 'common' for target in node.targets)
                      and isinstance(node.value, ast.Dict)
                      and any(isinstance(key, ast.Constant) and key.value == 'failure_reason' for key in node.value.keys if key))
        result = {'failed':True, 'failure_reason':'rate_limit', 'error':'error', 'brai_connection_kind':'external', 'brai_subscription_limit':True,
                  'brai_partial_already_delivered': True,
                  'brai_delivered_partial':'partial answer', 'brai_failure_kind':'truncated_tool_call',
                  'failure_resets_at':1121, 'billing_unverified':True, 'billing_block':{},
                  'free_tier':{'kind':'rate_limited'}, 'api_key':'secret', 'brai_original_error':'diagnostic',
                  'brai_http_status':503, 'brai_attempts':3, 'brai_error_provider':'test',
                  'brai_error_model':'test-model', 'brai_request_tokens':24000, 'brai_context_window':80000,
                  'compaction_disabled':True, 'failure_retryable':False}
        scope = {'result':result, 'ctx':types.SimpleNamespace(tools_holder=[[]]),
                 'history_offset':0, 'compacted_in_place':False, 'effective_session_id':'s', 'usage':{}}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[common], type_ignores=[])), '<candidate>', 'exec'), scope)
        output = scope['common']
        for key in ('brai_connection_kind', 'brai_subscription_limit', 'brai_delivered_partial', 'brai_partial_already_delivered', 'brai_failure_kind',
                    'failure_resets_at', 'billing_unverified', 'billing_block', 'free_tier', 'brai_original_error',
                    'brai_http_status', 'brai_attempts', 'brai_error_provider', 'brai_error_model',
                    'brai_request_tokens', 'brai_context_window', 'compaction_disabled', 'failure_retryable'):
            self.assertEqual(output[key], result[key])
        self.assertNotIn('api_key', output)
        text = self.notice.explain_failure('english', surface={'code':'rate_limit'}, diagnostic='',
            logger=self.log, redact=str, now=1000, result={key:value for key,value in output.items() if key not in {'brai_failure_kind', 'compaction_disabled'}},
            delivered_partial=output['brai_delivered_partial'])
        self.assertIn('Достигнут предел подписки', text)
        self.assertIn('примерно 3 мин.', text)
        self.assertTrue(text.startswith('partial answer'))

    def test_classifier_taxonomy_is_covered(self):
        import os
        engine = os.environ.get('HERMES_TEST_ENGINE')
        if not engine:
            self.skipTest('HERMES_TEST_ENGINE is required for the classifier taxonomy')
        tree = ast.parse((Path(engine) / 'agent/error_classifier.py').read_text())
        enum = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'FailoverReason')
        reasons = {node.value.value for node in enum.body if isinstance(node, ast.Assign)
                   and isinstance(node.value, ast.Constant) and isinstance(node.value.value, str)}
        self.assertEqual(reasons - set(self.notice._COPY), {'unknown'})

    def test_access_refusal_skips_recovery_but_temporary_outage_can_retry(self):
        if not __import__('os').environ.get('HERMES_TEST_ENGINE'):
            self.skipTest('HERMES_TEST_ENGINE is required for the real classifier')
        from agent.error_classifier import classify_api_error
        from agent.turn_recovery_autorecover import ladder_eligible
        agent = types.SimpleNamespace(_auto_recovery_cycles=1, _has_content_after_think_block=bool)
        for status, reason, retry in ((401, 'auth', False), (503, 'overloaded', True)):
            with self.subTest(status=status):
                error = Exception(f'Error code: {status}')
                error.status_code = status
                verdict = classify_api_error(error, provider='custom', base_url='http://127.0.0.1:18080/model/v1')
                self.assertEqual(verdict.reason.value, reason)
                self.assertEqual(verdict.retryable, retry)
                self.assertEqual(ladder_eligible(agent, verdict), retry)

    def test_real_classifier_and_gateway_wrapper(self):
        engine = __import__('os').environ.get('HERMES_TEST_ENGINE')
        if not engine:
            self.skipTest('HERMES_TEST_ENGINE is required for the real classifier')
        spec = importlib.util.spec_from_file_location('agent.error_surface', Path(engine) / 'agent/error_surface.py')
        classifier = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(classifier)
        fake_run = types.SimpleNamespace(_gateway_platform_value=lambda value: value,
            _redact_gateway_user_facing_secrets=lambda value: '[скрыто]',
            _sanitize_gateway_final_response=lambda platform, value: value)
        fake_modules = {'gateway.run': fake_run, 'gateway.russian_failure_notice': self.notice,
                        'agent.error_surface': classifier}
        func = gateway_function()
        with patch.dict('sys.modules', fake_modules):
            result = {'failed': True, 'failure_reason': 'overloaded', 'error': 'provider said overloaded',
                      'brai_delivered_partial': 'Уже полученная часть ответа.', 'brai_connection_kind': 'external'}
            with self.assertLogs(self.log, 'WARNING'):
                text = func('ChatGPT hermes fallback add', types.SimpleNamespace(platform='telegram'),
                            result=result, failure_notice=lambda value: 'partial')
            self.assertTrue(text.startswith('Уже полученная часть ответа.'))
            self.assertNotIn('Сторонний сервис ИИ', text)
            self.assertIn('Некоторые действия могли уже выполниться', text)
            self.assertNotIn('ChatGPT', text)
            with self.assertLogs(self.log, 'WARNING'):
                other = func('original', types.SimpleNamespace(platform='other'), result=result)
            self.assertIn('Не удалось', other)
            self.assertNotIn('сервис ИИ', other)
            with self.assertLogs(self.log, 'WARNING'):
                api = func('original', types.SimpleNamespace(platform='api_server'), result=result)
            self.assertIn('Не удалось', api)
            with self.assertLogs(self.log, 'WARNING'):
                already = func('original', types.SimpleNamespace(platform='telegram'),
                               result={**result, 'brai_partial_already_delivered': True})
            self.assertNotIn('Уже полученная часть ответа.', already)

    def test_truncated_answer_is_preserved_without_diagnostic_notice(self):
        import os
        import sys
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for truncation integration')
        tree = ast.parse((Path(candidate) / 'agent/turn_truncation.py').read_text())
        fn = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == '_continue_text')
        fn.returns = None
        for arg in fn.args.args + fn.args.kwonlyargs:
            arg.annotation = None
        scope = {'Any': object, '_WINDOW_FILLED': 'Внутренняя диагностика {prompt} {ctx}',
                 '_CEILING_NO_TEXT': 'Внутренняя диагностика', 'collapse_continuation_trail': lambda *a, **kw: 'Часть ответа'}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), scope)
        module = types.SimpleNamespace(_get_continuation_prompt=lambda *a: '', _join_truncated_parts=lambda *a: '')
        for filled in (None, (123, 456)):
            state = types.SimpleNamespace(length_continue_retries=3, agent=types.SimpleNamespace(_vprint=lambda *a, **kw: None, log_prefix=''),
                messages=[], is_stub=False, finish_reason='length', truncated_response_parts=[], window_filled=filled,
                current_turn_user_idx=0, end_turn=lambda response, error: types.SimpleNamespace(result={'final_response': response, 'partial': True, 'error': error}))
            with patch.dict(sys.modules, {'agent.conversation_loop': module}):
                verdict = scope['_continue_text'](state, object(), types.SimpleNamespace(content=None))
            self.assertEqual(verdict.result['brai_delivered_partial'], 'Часть ответа')
            text = self.render('truncated', result=verdict.result, delivered_partial=verdict.result['brai_delivered_partial'])
            self.assertTrue(text.startswith('Часть ответа'))
            self.assertNotIn('Внутренняя диагностика', text)

    def test_cli_does_not_repeat_confirmed_partial_answer(self):
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for CLI integration')
        tree = ast.parse((Path(candidate) / 'hermes_cli/cli_chat_turn_mixin.py').read_text())
        fn = next(node for node in tree.body if isinstance(node, ast.FunctionDef)
                  and node.name == '_brai_unstreamed_error_response')
        scope = {}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[fn], type_ignores=[])), '<candidate>', 'exec'), scope)
        render = scope['_brai_unstreamed_error_response']
        result = {'brai_partial_in_final': True, 'brai_delivered_partial': 'Часть ответа'}
        response = 'Часть ответа\n\n⚠️ Не удалось завершить запрос.'
        self.assertEqual(render(response, result, 'Часть ответа'), '⚠️ Не удалось завершить запрос.')
        self.assertEqual(render(response, result, ''), response)
        self.assertEqual(render(response, result, 'Часть'), response)
        self.assertEqual(render(response, {}, 'Часть ответа'), response)

class DeliveryTest(unittest.IsolatedAsyncioTestCase):
    async def test_recovered_reply_is_russian_at_delivery_boundary(self):
        import asyncio
        import contextlib
        import os
        from unittest.mock import AsyncMock
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for delivery integration')
        root = Path(candidate)
        ledger = ast.parse((root / 'gateway/delivery_ledger.py').read_text())
        marker = next(node.value.value for node in ledger.body if isinstance(node, ast.Assign)
                      and any(isinstance(t, ast.Name) and t.id == 'RECOVERED_MARKER' for t in node.targets))
        tree = ast.parse((root / 'gateway/run_startup.py').read_text())
        method = next(node for node in ast.walk(tree) if isinstance(node, ast.AsyncFunctionDef)
                      and node.name == '_redeliver_claimed_obligations')
        scope = {'asyncio': asyncio, 'os': os, 'logging': logging, 'logger': logging.getLogger('notice-test'),
                 '_log_suppressed': lambda *args, **kwargs: contextlib.nullcontext()}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[method], type_ignores=[])), '<candidate>', 'exec'), scope)
        adapter = types.SimpleNamespace(send=AsyncMock(return_value=types.SimpleNamespace(success=True)))
        runner = types.SimpleNamespace(_obligation_adapter=AsyncMock(return_value=adapter),
                                       _arm_flood_timers_for_waiting_rows=AsyncMock())
        row = {'content': 'Ответ пользователя', 'needs_marker': True, 'chat_id': '1', 'thread_id': None,
               'obligation_id': 'id', 'platform': 'telegram', 'attempts': 1}
        ledger_module = types.SimpleNamespace(RECOVERED_MARKER=marker, mark_delivered=lambda value: None,
                                               mark_failed=lambda *args: None)
        with patch.dict('sys.modules', {'gateway.delivery_ledger': ledger_module}):
            self.assertEqual(await scope['_redeliver_claimed_obligations'](runner, [row]), 1)
        content = adapter.send.await_args.kwargs['content']
        self.assertIn('возможно, вы уже получили этот ответ', content)
        self.assertTrue(content.endswith('Ответ пользователя'))
        self.assertNotIn('Recovered reply', content)

    async def test_long_running_heartbeat_does_not_expose_internal_english(self):
        import asyncio
        import contextlib
        import os
        from unittest.mock import AsyncMock
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for delivery integration')
        tree = ast.parse((Path(candidate) / 'gateway/run_turn.py').read_text())
        helper = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == '_brai_activity_description')
        method = next(node for node in ast.walk(tree) if isinstance(node, ast.AsyncFunctionDef)
                      and node.name == '_run_agent_notify_long_running')
        method.returns = None
        for arg in method.args.args:
            arg.annotation = None
        scope = {'asyncio': asyncio, 'time': types.SimpleNamespace(time=lambda: 180),
                 'suppress': contextlib.suppress, 'logger': logging.getLogger('notice-test'),
                 'format_iteration_progress': lambda *args: 'этап 1',
                 't': lambda key, **kw: f"⏳ Работаю — {kw['minutes']} мин{kw['detail']}"}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[helper, method], type_ignores=[])), '<candidate>', 'exec'), scope)
        disp = types.SimpleNamespace(_display_surface_mode=lambda *args, **kwargs: 'raw',
            resolve_display_setting=lambda *args: False, user_config={}, platform_key='telegram')
        ctx = types.SimpleNamespace(source=types.SimpleNamespace(chat_id='1', platform='telegram'),
            session_key='s', agent_holder=[object()], _status_thread_metadata={}, _cleanup_progress=False)
        fake_run = types.SimpleNamespace(_float_env=lambda *args: 0.001, _interim_metadata=lambda x: x,
                                         _non_conversational_metadata=lambda x, **kwargs: x)
        for activity, tool, expected in (
            ('waiting for non-streaming API response', None, 'выполняю задачи в фоне'),
            ('terminal', 'terminal', 'выполняю команды на сервере'),
            ('vision_analyze', 'vision_analyze', 'анализирую изображение'),
        ):
            with self.subTest(activity=activity):
                adapter = types.SimpleNamespace(send=AsyncMock(return_value=types.SimpleNamespace(success=True, message_id='1')))
                calls = iter([True, True, False])
                runner = types.SimpleNamespace(_delivery_adapter_for=lambda source: adapter,
                    _should_emit_long_running_notification=lambda *args: next(calls),
                    _agent_activity_summary=lambda agent: {'api_call_count': 1, 'max_iterations': 2,
                        'last_activity_desc': activity, 'current_tool': tool})
                with patch.dict('sys.modules', {'gateway.run': fake_run}):
                    await scope['_run_agent_notify_long_running'](runner, disp, ctx, [None])
                text = adapter.send.await_args.args[1]
                self.assertIn(expected, text)
                self.assertNotIn('waiting for', text)
                self.assertNotIn('terminal', text)
                self.assertNotIn('vision_analyze', text)

    async def test_background_error_is_not_announced_as_success(self):
        import os
        from unittest.mock import AsyncMock, Mock
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for background delivery')
        tree = ast.parse((Path(candidate) / 'gateway/run_turn.py').read_text())
        method = next(node for node in ast.walk(tree) if isinstance(node, ast.AsyncFunctionDef)
                      and node.name == '_run_background_task_inner')
        scope = {'logger': logging.getLogger('notice-test'),
                 '_telegram_failure_explanation': gateway_function()}
        exec(compile(ast.Module(body=[method], type_ignores=[]), '<candidate>', 'exec',
                     flags=__import__('__future__').annotations.compiler_flag), scope)
        run = Mock()
        run._redact_gateway_user_facing_secrets.side_effect = lambda value: value
        run._sanitize_gateway_final_response.side_effect = lambda platform, value: value
        classifier = Mock()
        classifier.build_error_surface_from_result.return_value = {'code': 'auth'}
        source = types.SimpleNamespace(chat_id='42', platform='telegram')
        runner, adapter = Mock(), AsyncMock()
        runner._delivery_adapter_for.return_value = adapter
        runner._resolve_session_agent_runtime.return_value = ('model', {'api_key': 'fixture'})
        runner._resolve_turn_toolsets.return_value = ([], [])
        for result, expected in (
            ({'interrupted': True, 'final_response': 'Operation interrupted: retrying API call after error (retry 2/3).'}, 'прервалась'),
            ({'failed': True, 'error': 'Unauthorized', 'final_response': 'SECRET'}, 'без доступа к модели'),
        ):
            adapter.reset_mock()
            runner._run_in_executor_with_context = AsyncMock(return_value=result)
            with patch.dict('sys.modules', {'gateway.run': run, 'run_agent': Mock(),
                                            'gateway.russian_failure_notice': notice_module(),
                                            'agent.error_surface': classifier}):
                await scope['_run_background_task_inner'](runner, 'task', source, 'task-id')
            adapter.send.assert_awaited_once()
            text = adapter.send.await_args.kwargs['content']
            self.assertIn(expected, text)
            self.assertNotRegex(text, '✅|выполнена|[a-zA-Z]')

    async def test_failure_is_translated_before_voice_and_final_delivery(self):
        import contextlib
        from unittest.mock import AsyncMock
        import os
        candidate = os.environ.get('HERMES_TEST_CANDIDATE')
        if not candidate:
            self.skipTest('HERMES_TEST_CANDIDATE is required for delivery integration')
        tree = ast.parse((Path(candidate) / 'gateway/run_turn.py').read_text())
        cls = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'GatewayTurnMixin')
        method = next(node for node in cls.body if isinstance(node, ast.AsyncFunctionDef)
                      and node.name == '_hmwa_deliver_turn_response')
        module = notice_module()
        fake_run = types.SimpleNamespace(_gateway_platform_value=lambda value: value,
            _redact_gateway_user_facing_secrets=lambda value: value,
            _sanitize_gateway_final_response=lambda platform, value: value)
        classifier = types.SimpleNamespace(build_error_surface_from_result=lambda result: {'code':result['failure_reason']},
            build_error_surface_from_exception=lambda error: None)
        wrapper = gateway_function()
        scope = {'diagnostic_wake_muted': lambda event: False, 'suppress':contextlib.suppress,
                 'logger':logging.getLogger('notice-test'), '_telegram_failure_explanation':wrapper}
        exec(compile(ast.fix_missing_locations(ast.Module(body=[method], type_ignores=[])), '<candidate>', 'exec'), scope)
        runner = types.SimpleNamespace(_delivery_adapter_for=lambda source: None,
            _should_send_voice_reply=lambda *args, **kwargs: True, _send_voice_reply=AsyncMock(),
            _hmwa_failed_turn_notice=lambda result: 'partial')
        result = {'failed':True, 'failure_reason':'auth', 'error':'rejected', 'already_sent':False}
        with patch.dict('sys.modules', {'gateway.run':fake_run, 'gateway.russian_failure_notice':module,
                                        'agent.error_surface':classifier}), self.assertLogs('notice-test', 'WARNING'):
            reply = await scope['_hmwa_deliver_turn_response'](runner, object(), types.SimpleNamespace(platform='telegram'),
                types.SimpleNamespace(session_id='x'), 's', 1, result, [], 'ChatGPT hermes setup', '', False)
        self.assertIn('без доступа к модели', reply)
        self.assertNotIn('ChatGPT', reply)
        runner._send_voice_reply.assert_awaited_once_with(unittest.mock.ANY, reply)
        runner._send_voice_reply.reset_mock()
        with patch.dict('sys.modules', {'gateway.run':fake_run, 'gateway.russian_failure_notice':module,
                                        'agent.error_surface':classifier}):
            duplicate = await scope['_hmwa_deliver_turn_response'](runner, object(), types.SimpleNamespace(platform='telegram'),
                types.SimpleNamespace(session_id='x'), 's', 1, {**result, '_brai_failure_notice_delivered': True},
                [], 'previously delivered', '', False)
        self.assertIsNone(duplicate)
        runner._send_voice_reply.assert_not_awaited()

        mark = next(node for node in cls.body if isinstance(node, ast.AsyncFunctionDef)
                    and node.name == '_run_agent_mark_streamed_delivery')
        exec(compile(ast.Module(body=[mark], type_ignores=[]), '<candidate>', 'exec',
                     flags=__import__('__future__').annotations.compiler_flag), scope)
        runner._run_agent_edit_streamed_message = AsyncMock()
        runner._run_agent_stream_confirmed_final_delivery = lambda *a, **kw: False
        stream = types.SimpleNamespace(final_content_delivered=True, delivered_final_matches=lambda text: False,
                                       adapter=object(), message_id='71')
        ctx = types.SimpleNamespace(stream_consumer_holder=[stream], source=object(), session_key='s')

        async def deliver(text, **flags):
            flags['final_response'] = text
            module.localize_interruption(flags)
            if flags.get('brai_interruption_notice'):
                await scope['_run_agent_mark_streamed_delivery'](runner, flags, ctx)
                runner._run_agent_edit_streamed_message.assert_not_awaited()
                self.assertFalse(flags.get('already_sent'))
            text = flags['final_response']
            runner._send_voice_reply.reset_mock()
            answer = await scope['_hmwa_deliver_turn_response'](
                runner, object(), types.SimpleNamespace(platform='telegram'),
                types.SimpleNamespace(session_id='x'), 's', 1, flags, [], text, '', False)
            runner._send_voice_reply.assert_awaited_once_with(unittest.mock.ANY, answer)
            return answer

        for diagnostic in (
            'Operation interrupted: retrying API call after error (retry 2/3).',
            'Operation interrupted: waiting for the provider to recover (cycle 5/5).',
            'Operation interrupted: handling API error (SECRET).',
            'Operation interrupted during retry (SECRET, attempt 2/3).',
        ):
            with self.subTest(diagnostic=diagnostic):
                reply = await deliver(diagnostic, interrupted=True)
                self.assertIn('Обработка запроса прервалась', reply)
                self.assertNotRegex(reply, '[a-zA-Z0-9]')
                self.assertEqual(await deliver(diagnostic, interrupted=False), diagnostic)
        for partial in ('Начало ответа', 'Operation interrupted: это пример сообщения'):
            self.assertEqual(await deliver(partial, interrupted=True), partial)


if __name__ == '__main__':
    unittest.main()
