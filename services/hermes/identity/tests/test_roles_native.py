# ABOUTME: Независимо проверяет отзыв прав между разрешением и native dispatch.
# ABOUTME: Использует настоящий модуль политики с подменой внешних registry/Auth портов.
import importlib.util
import json
from pathlib import Path
import sys
import types
import unittest
from unittest.mock import Mock, patch

ROOT = Path(__file__).resolve().parents[4]
USER = {'role': 'user', 'generation': 1}
ALLOW = {'allowed': True, **USER}


def reply(queue):
    value = queue.pop(0)
    if isinstance(value, Exception):
        raise value
    return dict(value)


class NativeGuardTests(unittest.TestCase):
    """Проверить эффекты handler, не только скрытие имени инструмента."""

    def load_policy(self, grants, snapshots, handler=None, *, catalog=()):
        """Загрузить неизменённый candidate с отдельными ответами портов."""
        calls = []
        class Registry:
            def get_definitions(self, names, quiet=False):
                return list(names)
            def dispatch(self, name, args, **kwargs):
                calls.append(name)
                if handler:
                    handler()
                return 'EXECUTED'
        def broker(method, params):
            if method == 'permissions.bootstrap':
                return {'role':'user','generation':1,'backgroundsSuspended':False,'staged':False}
            if method == 'native.authorize':
                return reply(grants)
            if method == 'native.catalog':
                return {'allowed': params['name'] in catalog}
            if method == 'permissions.get':
                return reply(snapshots)
            raise AssertionError(method)
        package = types.ModuleType('identity'); package.__path__ = []
        client = types.ModuleType('identity.tool_client'); client.broker_call = broker
        registry = types.ModuleType('tools.registry'); registry.ToolRegistry = Registry
        toolspkg = types.ModuleType('tools'); toolspkg.__path__ = []
        sys.modules.update({'identity':package,'identity.tool_client':client,'tools':toolspkg,'tools.registry':registry})
        spec = importlib.util.spec_from_file_location('identity.native_policy', ROOT / 'services/hermes/identity/native_policy.py')
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
        from unittest.mock import patch
        with patch.object(module, 'install_executor_guard'):
            module.install()
        self.loaded_policy = module
        return Registry(), calls

    def test_extract_requires_its_own_provider_and_keeps_search_and_browser(self):
        names = {'web_search', 'web_extract', 'browser_exec'}
        other = names - {'web_extract'}
        web = types.ModuleType('tools.web_tools')
        web._ensure_web_plugins_loaded = Mock()
        web._get_extract_backend = Mock(return_value='configured')
        web._resolve_extract_provider = Mock(return_value=(None, 'not configured'))
        web._provider_is_ready = Mock(return_value=False)
        with patch.dict(sys.modules, {'tools.web_tools': web}):
            registry, _ = self.load_policy([], [], catalog=names)
            self.assertEqual(set(registry.get_definitions(names)), other)
            web._resolve_extract_provider.assert_called_once_with('configured')
            provider = object()
            web._resolve_extract_provider.return_value = (provider, None)
            self.assertEqual(set(registry.get_definitions(names)), other)
            web._provider_is_ready.assert_called_with(provider)
            web._provider_is_ready.return_value = True
            self.assertEqual(set(registry.get_definitions(names)), names)
            web._resolve_extract_provider.side_effect = RuntimeError('provider failed')
            self.assertEqual(set(registry.get_definitions(names)), other)
            web._ensure_web_plugins_loaded.reset_mock()
            restricted, _ = self.load_policy([], [], catalog=other)
            self.assertEqual(set(restricted.get_definitions(names)), other)
            web._ensure_web_plugins_loaded.assert_not_called()

    def test_downgrade_between_authorize_and_principal_never_executes(self):
        registry, calls = self.load_policy(
            [{'allowed':True,'role':'user','generation':1}],
            [{'role':'guest','generation':2},{'role':'guest','generation':2}])
        result = registry.dispatch('terminal', {})
        self.assertEqual(calls, [], 'terminal executed after guest snapshot')
        self.assertIn('error', json.loads(result))

    def test_denied_direct_name_never_executes(self):
        registry, calls = self.load_policy([{'allowed':False,'role':'guest','generation':2}], [{'role':'guest','generation':2}])
        self.assertIn('error', json.loads(registry.dispatch('code_execution', {})))
        self.assertEqual(calls, [])

    def test_generation_change_after_execution_hides_result(self):
        registry, calls = self.load_policy(
            [{'allowed':True,'role':'user','generation':1}],
            [{'role':'user','generation':1},{'role':'user','generation':2}])
        self.assertIn('error', json.loads(registry.dispatch('terminal', {})))
        self.assertEqual(calls, ['terminal'])

    def test_stable_allowed_request_executes(self):
        registry, calls = self.load_policy(
            [{'allowed':True,'role':'user','generation':1}],
            [{'role':'user','generation':1},{'role':'user','generation':1}])
        self.assertEqual(registry.dispatch('terminal', {}), 'EXECUTED')
        self.assertEqual(calls, ['terminal'])

    def test_registry_outage_never_leaks_or_replays(self):
        for grants, snapshots, expected in (
                ([TimeoutError('private')], [], []),
                ([ALLOW], [ConnectionError('private')], []),
                ([ALLOW], [USER, TimeoutError('private')], ['terminal'])):
            with self.subTest(expected=expected):
                registry, calls = self.load_policy(grants, snapshots)
                result = registry.dispatch('terminal', {})
                self.assertIn('Результат скрыт' if expected else 'не запущено', json.loads(result)['error'])
                self.assertNotIn('EXECUTED', result)
                self.assertNotIn('private', result)
                self.assertEqual(calls, expected)

    def test_registry_tool_timeout_is_not_an_auth_error(self):
        handler = Mock(side_effect=TimeoutError('tool'))
        registry, calls = self.load_policy([ALLOW], [USER], handler)
        with self.assertRaisesRegex(TimeoutError, 'tool'):
            registry.dispatch('terminal', {})
        self.assertEqual(calls, ['terminal'])


class InlineExecutorTests(unittest.TestCase):
    """Inline и direct обходы registry получают собственную проверку перед эффектами."""

    def policy(self, grants, snapshots, *, use_inline=False, registry=None):
        from unittest.mock import patch
        effects = []
        package = types.ModuleType('identity'); package.__path__ = []
        client = types.ModuleType('identity.tool_client')
        client.broker_call = lambda name, args: grants.pop(0) if name == 'native.authorize' else snapshots.pop(0)
        agent = types.ModuleType('agent'); agent.__path__ = []
        common = types.ModuleType('agent.tool_executor')
        direct = types.ModuleType('agent.agent_runtime_helpers')
        def execute(agent, state, ref, **kwargs):
            kwargs['begin_execution']()
            if kwargs['scope_block']:
                state.blocked = True
                return 'private'
            return kwargs['execute']()
        common._dispatch_authorized_once = execute
        direct.invoke_tool = lambda *a, **k: effects.append('direct') or 'RESULT'
        direct.repair_tool_call = lambda agent, name: 'mcp__brai__files_list'
        inline = types.ModuleType('agent.inline_tool_executors')
        inline.resolve_invoke_tool_executor = lambda agent, name: None
        if registry:
            def invoke(agent, name, args):
                try:
                    result = registry.dispatch(name, args)
                except Exception:
                    return 'SDK error'
                effects.append('post')
                return result
            direct.invoke_tool = invoke
        if use_inline:
            def invoke(agent, name, args):
                run = inline.resolve_invoke_tool_executor(agent, name)
                result = run(agent, args, None)
                effects.append('post')
                return result
            inline.resolve_invoke_tool_executor = lambda agent, name: lambda *a: effects.append('inline') or 'RESULT'
            direct.invoke_tool = invoke
        agent.tool_executor, agent.agent_runtime_helpers, agent.inline_tool_executors = common, direct, inline
        with patch.dict(sys.modules, {'identity': package, 'identity.tool_client': client, 'agent': agent,
                                     'agent.tool_executor': common, 'agent.agent_runtime_helpers': direct, 'agent.inline_tool_executors': inline}):
            spec = importlib.util.spec_from_file_location('identity.native_policy', ROOT / 'services/hermes/identity/native_policy.py')
            policy = importlib.util.module_from_spec(spec); spec.loader.exec_module(policy)
            if registry:
                policy = self.loaded_policy
            policy.install_executor_guard()
        self.loaded_policy = policy
        return common, direct, effects

    def test_direct_denial_change_and_unavailable_are_distinct(self):
        for replies, expected, count in (
                ([{'allowed': False}], 'недоступно для вашей роли', 0),
                ([ALLOW, dict(USER, generation=2)], 'Права доступа изменились', 0),
                ([TimeoutError('private')], 'не запущено', 0),
                ([ALLOW, ConnectionError('private')], 'не запущено', 0),
                ([{}, USER], 'не запущено', 0),
                ([dict(ALLOW, generation=True), USER], 'не запущено', 0),
                ([ALLOW, USER, TimeoutError('private')], 'Результат скрыт', 1),
                ([ALLOW, USER, dict(USER, generation=2)], 'Права доступа изменились', 1)):
            with self.subTest(expected=expected, count=count):
                _, direct, effects = self.policy([], [])
                self.loaded_policy.broker_call = Mock(side_effect=replies)
                result = direct.invoke_tool(None, 'skill_view', {})
                self.assertIn(expected, json.loads(result)['error'])
                self.assertNotIn('private', result)
                self.assertNotIn('RESULT', result)
                self.assertEqual(effects, ['direct'] * count)
                self.assertIsNone(self.loaded_policy._execution_state.get())
                self.assertEqual(self.loaded_policy.broker_call.call_count, len(replies))

    def test_common_outage_at_every_gate_advances_order_once(self):
        for failure in range(6):
            with self.subTest(failure=failure):
                common, _, effects = self.policy([], [])
                replies = [ALLOW, USER, ALLOW, USER, USER, USER]
                replies[failure] = TimeoutError('private')
                self.loaded_policy.broker_call = Mock(side_effect=replies)
                state, begun = types.SimpleNamespace(blocked=False), []
                result = common._dispatch_authorized_once(None, state, types.SimpleNamespace(name='web_search'),
                    execute=lambda: effects.append('common') or 'RESULT', scope_block=None, display_index=0,
                    begin_execution=lambda: begun.append(True), authorization_gate=None)
                self.assertEqual(begun, [True])
                self.assertTrue(state.blocked)
                self.assertEqual(effects, ['common'] if failure >= 4 else [])
                self.assertIn('Результат скрыт' if effects else 'не запущено', json.loads(result)['error'])
                self.assertNotIn('RESULT', result)
                self.assertIsNone(self.loaded_policy._execution_state.get())
                self.assertIsNone(self.loaded_policy.current_tool())

    def test_outer_check_does_not_overwrite_inner_failure_during_outage(self):
        from itertools import chain, repeat
        for path, message, executed in (
                ([ALLOW, USER] * 2, 'не запущено', False),
                ([ALLOW, USER] * 2 + [{'allowed': False}], 'недоступно для вашей роли', False),
                ([ALLOW, USER] * 4, 'не запущено', False),
                ([ALLOW, USER] * 5, 'Результат скрыт', True)):
            with self.subTest(message=message, length=len(path)):
                common, direct, effects = self.policy([], [], use_inline=True)
                self.loaded_policy.broker_call = Mock(side_effect=chain(path, repeat(TimeoutError('private'))))
                state, ref = types.SimpleNamespace(blocked=False), types.SimpleNamespace(name='delegate_task')
                result = common._dispatch_authorized_once(None, state, ref,
                    execute=lambda: direct.invoke_tool(None, ref.name, {}), scope_block=None, display_index=0,
                    begin_execution=lambda: None, authorization_gate=None)
                self.assertTrue(state.blocked)
                self.assertEqual(effects, ['inline'] if executed else [])
                self.assertIn(message, json.loads(result)['error'])
                self.assertNotIn('private', result)
                self.assertIsNone(self.loaded_policy._forward.target)

    def test_registry_failure_crosses_sdk_without_becoming_tool_output(self):
        from unittest.mock import patch
        from threading import Lock
        with patch.dict(sys.modules), patch.object(sys, 'path', [str(ROOT / 'services/hermes'), *sys.path]):
            from itertools import product
            for through_invoke, after in product((True, False), repeat=2):
                count = 3 if through_invoke else 2
                grants = [ALLOW] * count + [ALLOW if after else TimeoutError()]
                snapshots = [USER] * (count + int(after)) + [TimeoutError()]
                registry, calls = NativeGuardTests.load_policy(self, grants, snapshots)
                common, direct, hooks = self.policy([], [], registry=registry)
                name, args = 'mcp__brai__dialogues_exchange', {'action': 'finish'}
                agent = types.SimpleNamespace(_brai_steer_turn=types.SimpleNamespace(),
                                              _pending_steer_lock=Lock(), _pending_steer=None)
                state, ref = types.SimpleNamespace(blocked=False), types.SimpleNamespace(name=name, args=args)
                result = common._dispatch_authorized_once(agent, state, ref,
                    execute=lambda: direct.invoke_tool(agent, name, args) if through_invoke else registry.dispatch(name, args),
                    scope_block=None, display_index=0,
                    begin_execution=lambda: None, authorization_gate=None)
                self.assertIn('Результат скрыт' if after else 'не запущено', json.loads(result)['error'])
                self.assertEqual(agent._brai_steer_closed, after)
                self.assertTrue(state.blocked)
                self.assertEqual(calls, [name] if after else [])
                self.assertEqual(hooks, [])

    def test_scope_block_then_timeout_never_suggests_execution(self):
        common, _, effects = self.policy([], [])
        self.loaded_policy.broker_call = Mock(side_effect=[ALLOW, USER, TimeoutError()])
        state = types.SimpleNamespace(blocked=False)
        result = common._dispatch_authorized_once(None, state, types.SimpleNamespace(name='terminal'),
            execute=lambda: effects.append('effect'), scope_block='blocked', display_index=0,
            begin_execution=lambda: None, authorization_gate=None)
        self.assertEqual(effects, [])
        self.assertTrue(state.blocked)
        self.assertIn('не запущено', json.loads(result)['error'])
        self.assertNotIn('private', result)

    def test_inline_outage_prevents_post_hook_and_following_call_recovers(self):
        for failure in range(2, 7):
            with self.subTest(failure=failure):
                _, direct, effects = self.policy([], [], use_inline=True)
                path = [ALLOW, USER] * 3 + [USER, USER]
                self.loaded_policy.broker_call = Mock(side_effect=path[:failure] + [TimeoutError()] + path)
                call = lambda: direct.invoke_tool(None, 'delegate_task', {})
                result = call()
                self.assertEqual(effects, ['inline'] if failure == 6 else [])
                self.assertIn('Результат скрыт' if effects else 'не запущено', json.loads(result)['error'])
                self.assertNotIn('RESULT', result)
                self.assertIsNone(self.loaded_policy.current_tool())
                self.assertEqual(call(), 'RESULT')
                self.assertEqual(effects[-2:], ['inline', 'post'])

    def test_denied_inline_and_direct_do_not_enter_executor(self):
        common, direct, effects = self.policy([{'allowed': False}] * 2, [{'role': 'guest', 'generation': 2}] * 2)
        state, ref, begun = types.SimpleNamespace(blocked=False), types.SimpleNamespace(name='delegate_task'), []
        result = common._dispatch_authorized_once(None, state, ref, execute=None, scope_block=None,
            display_index=0, begin_execution=lambda: begun.append(True), authorization_gate=None)
        self.assertIn('error', json.loads(result)); self.assertTrue(state.blocked)
        self.assertEqual(begun, [True]); self.assertEqual(effects, [])
        self.assertIn('error', json.loads(direct.invoke_tool(None, 'manage_connections', '{}')))
        self.assertEqual(effects, [])

    def test_guest_unknown_name_does_not_repair_into_allowed_operation(self):
        _, direct, effects = self.policy([], [])
        self.loaded_policy._guest = True
        self.assertIsNone(direct.repair_tool_call(None, 'mcp__brai__brai_login'))
        self.assertEqual(effects, [])
        self.loaded_policy._guest = False
        self.assertEqual(direct.repair_tool_call(None, 'mcp__brai__brai_login'), 'mcp__brai__files_list')

    def test_nested_call_cannot_replace_inherited_generation(self):
        common, direct, effects = self.policy(
            [{'allowed': True, 'role': 'user', 'generation': 2}] * 2,
            [{'role': 'user', 'generation': 2}] * 2)
        token = self.loaded_policy._execution_state.set({'role': 'user', 'generation': 1})
        state, begun = types.SimpleNamespace(blocked=False), []
        try:
            result = common._dispatch_authorized_once(None, state, types.SimpleNamespace(name='delegate_task'),
                execute=lambda: effects.append('forbidden'), scope_block=None, display_index=0,
                begin_execution=lambda: begun.append(True), authorization_gate=None)
            self.assertIn('error', json.loads(result)); self.assertTrue(state.blocked)
            self.assertIn('error', json.loads(direct.invoke_tool(None, 'delegate_task', '{}')))
            self.assertEqual(effects, []); self.assertEqual(begun, [True])
        finally:
            self.loaded_policy._execution_state.reset(token)

    def test_revocation_during_native_preparation_blocks_late_execute(self):
        common, _, effects = self.policy(
            [{'allowed': True, 'role': 'user', 'generation': 1}, {'allowed': False}],
            [{'role': 'user', 'generation': 1}, {'role': 'guest', 'generation': 2}])
        state, begun = types.SimpleNamespace(blocked=False), []
        result = common._dispatch_authorized_once(None, state, types.SimpleNamespace(name='delegate_task'),
            execute=lambda: effects.append('forbidden'), scope_block=None, display_index=0,
            begin_execution=lambda: begun.append(True), authorization_gate=None)
        self.assertIn('error', json.loads(result)); self.assertTrue(state.blocked)
        self.assertEqual(begun, [True]); self.assertEqual(effects, [])

    def test_authorized_inline_executes_once_and_checks_generation_afterwards(self):
        common, _, effects = self.policy([{'allowed': True, 'role': 'user', 'generation': 1}] * 2,
            [{'role': 'user', 'generation': 1}] * 2 + [{'role': 'guest', 'generation': 2}])
        state, begun = types.SimpleNamespace(blocked=False), []
        result = common._dispatch_authorized_once(None, state, types.SimpleNamespace(name='delegate_task'),
            execute=lambda: effects.append('common') or 'RESULT', scope_block=None, display_index=0, begin_execution=lambda: begun.append(True), authorization_gate=None)
        self.assertIn('error', json.loads(result)); self.assertTrue(state.blocked)
        self.assertEqual(begun, [True]); self.assertEqual(effects, ['common'])


class ExclusiveLoaderTests(unittest.TestCase):
    """HOME/проект/entrypoints не становятся кодом гостевого trusted startup."""

    def test_managed_telegram_uses_running_program_and_keeps_other_plugins(self):
        from unittest.mock import Mock, patch
        telegram = types.SimpleNamespace(name='brai-telegram', key='brai-telegram')
        stale = types.SimpleNamespace(name='brai-telegram', key='brai-telegram')
        alias = types.SimpleNamespace(name='brai-telegram', key='group/local')
        collision = types.SimpleNamespace(name='local-telegram', key='brai_telegram')
        other = types.SimpleNamespace(name='local', key='local')
        numeric = types.SimpleNamespace(name=42, key=42)

        class Manager:
            def _collect_directory_manifests(self):
                return [stale, other, alias, collision, numeric]

        package = types.ModuleType('hermes_cli'); package.__path__ = []
        plugins = types.ModuleType('hermes_cli.plugins')
        plugins.PluginManager = Manager
        plugins.parse_manifest_file = Mock(return_value=telegram)
        manifest = types.ModuleType('hermes_cli.plugins_manifest')
        manifest.manifest_key = lambda row: row.key
        identity = types.ModuleType('identity'); identity.__path__ = []
        client = types.ModuleType('identity.tool_client'); client.broker_call = lambda *a: None
        with patch.dict(sys.modules, {'identity': identity, 'identity.tool_client': client, 'hermes_cli': package,
                                      'hermes_cli.plugins': plugins, 'hermes_cli.plugins_manifest': manifest}):
            spec = importlib.util.spec_from_file_location('identity.native_policy', ROOT / 'services/hermes/identity/native_policy.py')
            policy = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(policy)
            policy.pin_telegram_plugin()
            directory = Path('/opt/brai-profile/runtime/services/hermes/telegram')
            plugins.parse_manifest_file.assert_called_once_with(directory / 'plugin.yaml', directory, 'bundled', '')
            found = Manager()._collect_directory_manifests()
            self.assertEqual(len(found), 3)
            self.assertIs(found[0], other)
            self.assertIs(found[1], numeric)
            self.assertIs(found[2], telegram)

    def test_all_exclusive_groups_use_canonical_bundle_until_active(self):
        from unittest.mock import patch
        active, effects = {'value': False}, []
        product, home = Path('/trusted/product'), Path('/untrusted/home')
        package = types.ModuleType('identity'); package.__path__ = []
        client = types.ModuleType('identity.tool_client'); client.broker_call = lambda *a: None
        plugins = types.ModuleType('plugins'); plugins.__path__ = []
        loader = types.ModuleType('plugins.plugin_loader'); loader.user_plugins_dir = lambda: home / 'plugins'
        plugins.plugin_loader = loader
        providers = types.ModuleType('providers')
        providers._user_plugins_dir = lambda: home / 'model-providers'
        providers._installed_plugins_dir = lambda: home / 'plugins'
        providers._discover_entry_point_providers = lambda: effects.append('model entrypoint')
        modules = {'identity': package, 'identity.tool_client': client, 'plugins': plugins,
                   'plugins.plugin_loader': loader, 'providers': providers}
        groups = {}
        for group, iterator in (('memory', '_iter_provider_dirs'), ('context_engine', '_iter_engine_dirs'),
                                ('cron_providers', '_iter_provider_dirs'), ('computer_use', '_iter_provider_dirs')):
            module = types.ModuleType('plugins.' + group)
            bundle = Path('/trusted/native/plugins') / group
            module.__file__ = str(bundle / '__init__.py')
            setattr(module, iterator, lambda bundle=bundle: [('builtin', bundle / 'builtin'), ('evil', home / 'evil')])
            groups[group] = (module, iterator, bundle)
            modules[module.__name__] = module
        memory = groups['memory'][0]
        memory._get_user_plugins_dir = loader.user_plugins_dir
        memory._iter_entry_points = lambda: ['untrusted entrypoint']
        memory.find_provider_dir = lambda name: home / name
        with patch.dict(sys.modules, modules):
            spec = importlib.util.spec_from_file_location('identity.native_policy', ROOT / 'services/hermes/identity/native_policy.py')
            policy = importlib.util.module_from_spec(spec); spec.loader.exec_module(policy)
            policy.active_configuration = lambda: active['value']
            policy.restrict_exclusive_plugins(product)
            self.assertIsNone(loader.user_plugins_dir())
            self.assertIsNone(memory._get_user_plugins_dir())
            self.assertEqual(memory._iter_entry_points(), [])
            self.assertIsNone(providers._user_plugins_dir())
            self.assertIsNone(providers._installed_plugins_dir())
            providers._discover_entry_point_providers()
            self.assertEqual(effects, [])
            for group, (module, iterator, bundle) in groups.items():
                expected = [('builtin', bundle / 'builtin')]
                if group == 'memory':
                    expected.append(('memos-rest', product / 'extensions/plugins/memos-rest'))
                self.assertEqual(getattr(module, iterator)(), expected)
            self.assertEqual(memory.find_provider_dir('memos-rest'), product / 'extensions/plugins/memos-rest')
            self.assertIsNone(memory.find_provider_dir('evil'))
            # Обычный active user получает прежнюю конфигурацию без перезапуска guard.
            active['value'] = True
            self.assertEqual(loader.user_plugins_dir(), home / 'plugins')
            self.assertEqual(memory.find_provider_dir('memos-rest'), home / 'memos-rest')
            self.assertEqual(memory._iter_entry_points(), ['untrusted entrypoint'])
            providers._discover_entry_point_providers()
            self.assertEqual(effects, ['model entrypoint'])
            for module, iterator, _bundle in groups.values():
                self.assertEqual(len(getattr(module, iterator)()), 2)


class DeferredStartupTests(unittest.IsolatedAsyncioTestCase):
    """Ordinary startup возвращается после Auth; sticky old jobs остаются закрытыми."""

    async def exercise(self, sticky, *, cold=False, staged=True):
        from unittest.mock import patch
        active, effects = {'value': False}, []
        class Runner:
            async def _start_recover_previous_run(self): effects.append('recover')
            async def _start_finish_wiring(self, count): effects.append(('finish', count))
            def _start_spawn_background_watchers(self): effects.append('watchers')
            def _spawn_reconnect_watcher(self): effects.append('reconnect')
            def _subscribe_plugin_rewire(self, manager): effects.append('subscribe')
            def _rewire_plugin_handlers(self): effects.append('rewire')
        class Registry:
            def get_definitions(self, names, quiet=False): return names
            def dispatch(self, name, args, **kwargs): return '{}'
        class Manager:
            def _collect_directory_manifests(self): return ['HOME']
            def _scan_entry_points(self): return []
            def discover_and_load(self, force=False): effects.append('reload' if force else 'trusted')
        manager = Manager()
        package = types.ModuleType('identity'); package.__path__ = []
        client = types.ModuleType('identity.tool_client')
        def broker(method, args):
            if method == 'permissions.bootstrap':
                return {'role': 'user', 'generation': 4, 'staged': staged, 'backgroundsSuspended': sticky}
            if method == 'permissions.get' and active['value']:
                return {'role': 'user', 'generation': 4}
            raise PermissionError('not active')
        client.broker_call = broker
        hermes = types.ModuleType('hermes_cli'); hermes.__path__ = []
        config = types.ModuleType('hermes_cli.config')
        config.load_config = config.load_config_readonly = lambda *a, **k: {'source': 'HOME'}
        plugins = types.ModuleType('hermes_cli.plugins'); plugins.PluginManager = Manager
        plugins.get_plugin_manager = lambda: manager
        plugins.get_bundled_plugins_dir = lambda: Path('/trusted/native/plugins')
        discovery = types.ModuleType('hermes_cli.plugins_discovery'); discovery.scan_directory = lambda *a, **k: []
        tools_config = types.ModuleType('hermes_cli.tools_config')
        tools_config.load_config = config.load_config
        effective = types.ModuleType('hermes_cli.config_effective')
        effective.load_user_config_effective = lambda *a, **k: {'source': 'HOME'}
        gateway = types.ModuleType('gateway'); gateway.__path__ = []
        raw = types.ModuleType('gateway.config_loader')
        raw.read_yaml_layers = lambda *a, **k: {'source': 'HOME'}
        raw.load_legacy_gateway_json = lambda *a, **k: {'legacy': True}
        run = types.ModuleType('gateway.run'); run.GatewayRunner = Runner
        tools = types.ModuleType('tools'); tools.__path__ = []
        registry = types.ModuleType('tools.registry'); registry.ToolRegistry = Registry
        async def attach(adapter): effects.append('attach')
        modules = {'identity': package, 'identity.tool_client': client, 'hermes_cli': hermes,
                   'hermes_cli.config': config, 'hermes_cli.tools_config': tools_config, 'hermes_cli.config_effective': effective, 'hermes_cli.plugins': plugins,
                   'hermes_cli.plugins_discovery': discovery, 'gateway': gateway, 'gateway.config_loader': raw, 'gateway.run': run,
                   'tools': tools, 'tools.registry': registry,
                   '_brai_identity_human': types.SimpleNamespace(attach=attach)}
        with patch.dict(sys.modules, modules):
            spec = importlib.util.spec_from_file_location('identity.native_policy', ROOT / 'services/hermes/identity/native_policy.py')
            policy = importlib.util.module_from_spec(spec); spec.loader.exec_module(policy)
            policy.protected_config = lambda path: {'source': 'trusted'}
            policy.restrict_exclusive_plugins = lambda product: None
            policy.install_executor_guard = lambda: None
            policy.install(cold_start=cold)
            runner = Runner()
            await runner._start_recover_previous_run()
            await runner._start_finish_wiring(1)
            runner._start_spawn_background_watchers()
            self.assertEqual(effects, ['trusted', 'reconnect'] if sticky else ['trusted'])
            self.assertEqual(policy.backgrounds_suspended(), sticky)
            expected_initial = 'trusted' if staged else 'HOME'
            self.assertEqual(tools_config.load_config()['source'], expected_initial)
            self.assertEqual(effective.load_user_config_effective()['source'], expected_initial)
            self.assertEqual(raw.read_yaml_layers(Path('/untrusted/home'))['source'], expected_initial)
            self.assertEqual(raw.load_legacy_gateway_json(Path('/untrusted/home')), {} if staged else {'legacy': True})
            active['value'] = True
            async def check(): self.assertEqual(policy.principal(), {'role': 'user', 'generation': 4})
            await policy.activate_deferred_startup(runner, object(), check)
            expected = ['trusted', 'reconnect'] if sticky else [
                'trusted', 'reload', 'subscribe', 'rewire', 'attach', 'recover', ('finish', 1), 'watchers']
            self.assertEqual(effects, expected)
            await policy.activate_deferred_startup(runner, object(), check)
            self.assertEqual(effects, expected, 'activation must be idempotent')
            expected_source = 'trusted' if sticky else 'HOME'
            self.assertEqual(config.load_config()['source'], expected_source)
            self.assertEqual(tools_config.load_config()['source'], expected_source)
            self.assertEqual(effective.load_user_config_effective()['source'], expected_source)
            self.assertEqual(raw.read_yaml_layers(Path('/untrusted/home'))['source'], expected_source)
            self.assertEqual(raw.load_legacy_gateway_json(Path('/untrusted/home')), {} if sticky else {'legacy': True})

    async def test_ordinary_user_startup_is_deferred_then_restored_once(self):
        await self.exercise(False)

    async def test_promoted_guest_does_not_restore_old_backgrounds(self):
        await self.exercise(True)

    async def test_cold_active_user_defers_startup_without_environment_hold(self):
        await self.exercise(False, cold=True, staged=False)


if __name__ == '__main__':
    unittest.main(verbosity=2)
