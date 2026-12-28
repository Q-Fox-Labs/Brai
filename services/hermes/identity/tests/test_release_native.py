# ABOUTME: Проверяет безопасное завершение работы native Hermes перед обновлением.
# ABOUTME: Использует настоящий закреплённый retirement fence без пользовательских данных.
import asyncio
import hashlib
import uuid
import sys
from contextlib import nullcontext
from contextlib import asynccontextmanager
import importlib.util
import os
import subprocess
from pathlib import Path
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import patch, AsyncMock

from identity.release_native import NativeRelease

_FIXTURE = Path(os.environ.get('BRAI_NATIVE_FIXTURE', str(Path(__file__).parent / 'fixtures/release_native')))


def actual_retirement():
    path = _FIXTURE / 'hermes_cli/backend_retirement.py'
    if not path.is_file():
        raise unittest.SkipTest('Укажите BRAI_NATIVE_FIXTURE с закреплённым native engine')
    spec = importlib.util.spec_from_file_location('_test_release_retirement', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.RetirementFence()


class NativeReleaseTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.retirement = actual_retirement()
        def module(name, **kwargs):
            result = ModuleType(name)
            result.__dict__.update(kwargs)
            return result
        self.registry = SimpleNamespace(has_any_active=lambda: False, pending_watchers=[],
                                        completion_queue=SimpleNamespace(empty=lambda: True))
        packages = {
            'hermes_cli': module('hermes_cli'),
            'hermes_cli.backend_retirement': module('hermes_cli.backend_retirement', retirement=self.retirement),
            'cron': module('cron'),
            'cron.scheduler': module('cron.scheduler', get_running_job_ids=frozenset),
            'tools': module('tools'),
            'agent.subagents.background': module('agent.subagents.background', active_count=lambda: 0),
            'terminal_backends.process_registry': module('terminal_backends.process_registry', process_registry=self.registry),
            'tools.process_registry': module('tools.process_registry', process_registry=self.registry),
        }
        packages['agent.subagents.background'].restore_undelivered_completions = lambda queue: None
        self.modules = patch.dict('sys.modules', packages)
        self.modules.start()
        self.addCleanup(self.modules.stop)
        self.adapter = SimpleNamespace(_pending_messages={}, _active_sessions={}, _pending_text_batches={},
            _text_debounce={}, _session_tasks={}, _pending_text_batch_tasks={}, _background_tasks=set())
        self.runner = SimpleNamespace(_brai_release_protocol=1, _brai_release_cron_supported=True,
            _running_agents={}, _queued_events={}, _background_tasks=set(), _deferred_agent_workers={},
            adapters={'telegram': self.adapter})
        self.worker = SimpleNamespace(runner=self.runner, adapter=self.adapter, active={}, chat_dispatches={},
            chat_interactive={}, lifecycle_error=None, exited=asyncio.Event(), activation=asyncio.Event(),
            operational=asyncio.Event(), policy_ready=asyncio.Event(), policy_error=None)
        self.worker.activation.set()
        self.worker.operational.set()
        self.worker.policy_ready.set()
        self.release = NativeRelease(self.worker)

    async def test_cold_start_holds_real_fence_and_pinned_recovery_until_resume(self):
        import ast
        from identity.native_policy import activate_deferred_startup
        path = Path(os.environ.get('BRAI_STARTUP_FIXTURE', str(_FIXTURE))) / 'gateway/run_startup.py'
        if not path.is_file():
            self.skipTest('Pinned gateway startup fixture required')
        startup = ast.parse(path.read_text())
        method = next(node for node in ast.walk(startup)
                      if isinstance(node, ast.AsyncFunctionDef) and node.name == '_start_recover_previous_run')
        unit = ast.fix_missing_locations(ast.Module(body=[method], type_ignores=[]))
        import logging
        logger = SimpleNamespace(info=lambda *args: None, warning=lambda *args: None)
        scope = {'asyncio': asyncio, 'os': os, 'logging': logging, 'logger': logger,
                 '_log_suppressed': lambda *args, **kwargs: nullcontext()}
        exec(compile(unit, str(path), 'exec'), scope)
        operation = str(uuid.uuid4())
        source = Path('/opt/brai-profile/runtime/services/hermes/identity/worker.py')
        payload = b'pinned worker source'
        env = {'BRAI_IDENTITY_RELEASE_HOLD_OPERATION': operation,
               'BRAI_IDENTITY_RELEASE_HOLD_SOURCE_SHA256': hashlib.sha256(payload).hexdigest(),
               'BRAI_IDENTITY_MODE': 'worker'}
        with patch.dict(os.environ, env), patch.object(Path, 'read_bytes', return_value=payload):
            self.release.bootstrap(source)
        self.assertFalse(self.retirement.acquire())
        self.assertFalse(self.release.open.is_set())
        self.assertFalse(self.release.completions_open.is_set())
        self.worker.policy_stopping = False
        self.worker.cold_recovery_task = None
        self.runner._brai_deferred_startup = [(scope['_start_recover_previous_run'], ())]
        self.runner._start_register_plugins_relay_hooks = lambda: None
        self.runner._subscribe_plugin_rewire = lambda manager: None
        self.runner._rewire_plugin_handlers = lambda: None
        self.runner.hooks = SimpleNamespace(discover_and_load=lambda: None)
        self.runner._start_relay_provision_retry = lambda: None
        self.runner._recover_process_checkpoints = lambda registry: 0
        self.runner._recover_secondary_process_checkpoints = lambda registry: 0
        recovery_started, recovery_finish = asyncio.Event(), asyncio.Event()
        durable_queue = ['preserved']
        async def recover():
            recovery_started.set()
            await recovery_finish.wait()
            self.assertEqual(durable_queue, ['preserved'])
            return (0, 0)
        self.runner._recover_unclean_sessions = AsyncMock(side_effect=recover)
        self.runner._suspend_stuck_loop_sessions = lambda: 0
        self.registry.recover_from_checkpoint = lambda: 0
        manager = SimpleNamespace(discover_and_load=lambda **kwargs: None)
        plugins = ModuleType('hermes_cli.plugins')
        plugins.get_plugin_manager = lambda: manager
        gateway = ModuleType('gateway.run')
        gateway._hermes_home = Path('/nonexistent-synthetic-profile')
        human = SimpleNamespace(attach=AsyncMock())
        async def check(): pass
        with patch.dict(sys.modules, {'hermes_cli.plugins': plugins, 'gateway.run': gateway,
                                      '_brai_identity_human': human}):
            task = await activate_deferred_startup(self.runner, self.adapter, check,
                                                    release_open=self.release.recovery_open)
            self.worker.cold_recovery_task = task
            self.assertEqual((await self.release.status(operation))['state'], 'ready')
            await asyncio.sleep(0)
            self.runner._recover_unclean_sessions.assert_not_awaited()
            with self.assertRaises(ValueError):
                await self.release.resume(str(uuid.uuid4()))
            first_wait = asyncio.create_task(self.release.resume(operation))
            started = asyncio.create_task(recovery_started.wait())
            await asyncio.wait({task, started, first_wait}, return_when=asyncio.FIRST_COMPLETED)
            if not started.done():
                started.cancel()
                await asyncio.gather(started, return_exceptions=True)
                await (task if task.done() else first_wait)
                self.fail('Восстановление завершилось до входа в обработчик')
            await started
            self.assertEqual((await self.release.status(operation))['reason'], 'native_recovery')
            self.assertFalse(self.retirement.acquire())
            self.assertFalse(self.release.open.is_set())
            self.assertEqual(durable_queue, ['preserved'])
            first_wait.cancel()
            await asyncio.gather(first_wait, return_exceptions=True)
            self.assertFalse(task.cancelled())
            retry = asyncio.create_task(self.release.resume(operation))
            recovery_finish.set()
            await task
            self.runner._recover_unclean_sessions.assert_awaited_once()
            self.release.finish_cold_recovery()
            self.release.recovery_done.set()
            self.assertEqual((await retry)['state'], 'resumed')
            self.assertEqual((await self.release.status(operation))['state'], 'resumed')
            self.assertEqual((await self.release.resume(operation))['state'], 'resumed')
        self.assertTrue(self.release.open.is_set())
        self.assertTrue(self.retirement.acquire())
        self.retirement.release()

    async def test_failed_cold_recovery_wakes_waiter_without_opening_sources(self):
        operation = 'failure'
        self.release.operation = operation
        self.release.cold_start = True
        self.release.open.clear()
        self.release.completions_open.clear()
        self.worker.policy_stopping = False
        self.worker.cold_recovery_task = asyncio.create_task(asyncio.Event().wait())
        waiting = asyncio.create_task(self.release.resume(operation))
        await self.release.recovery_open.wait()
        self.worker.policy_error = RuntimeError('synthetic failure')
        self.release.recovery_done.set()
        with self.assertRaisesRegex(RuntimeError, 'Cold recovery failed'):
            await waiting
        self.assertFalse(self.release.open.is_set())
        self.assertEqual((await self.release.status(operation))['state'], 'blocked')
        self.worker.cold_recovery_task.cancel()
        await asyncio.gather(self.worker.cold_recovery_task, return_exceptions=True)

    async def test_lost_resume_response_reholds_without_replaying_recovery(self):
        operation = 'lost-response'
        self.assertEqual((await self.release.begin(operation))['state'], 'ready')
        self.assertEqual((await self.release.resume(operation))['state'], 'resumed')
        self.assertEqual((await self.release.status(operation))['state'], 'resumed')
        self.worker.active['new-work'] = object()
        self.assertEqual((await self.release.begin(operation))['state'], 'draining')
        self.assertFalse(self.release.open.is_set())
        self.worker.active.clear()
        self.assertEqual((await self.release.status(operation))['state'], 'ready')
        self.assertEqual((await self.release.resume(operation))['state'], 'resumed')
        self.assertTrue(self.release.open.is_set())

    async def test_active_policy_defers_the_real_native_startup_callbacks_when_cold(self):
        import ast
        policy = Path(__file__).parents[1] / 'native_policy.py'
        tree = ast.parse(policy.read_text())
        install = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == 'install')
        names = {'prepared_recovery', 'prepared_finish', 'prepared_watchers'}
        methods = [node for node in ast.walk(install)
                   if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in names]
        self.assertEqual({node.name for node in methods}, names)
        unit = ast.fix_missing_locations(ast.Module(body=methods, type_ignores=[]))
        entered, pending = [], []
        async def recovery(runner): entered.append('recovery')
        async def finish(runner, count): entered.append('finish')
        def watchers(runner): entered.append('watchers')
        manager = SimpleNamespace(discover_and_load=lambda: None)
        plugins = ModuleType('hermes_cli.plugins')
        plugins.get_plugin_manager = lambda: manager
        scope = {'_suspended': False, 'active_configuration': lambda: True,
                 'recovery': recovery, 'finish': finish, 'watchers': watchers,
                 'defer': lambda runner, callback, *args: pending.append((callback, args))}
        exec(compile(unit, str(policy), 'exec'), scope)
        runner = SimpleNamespace(_brai_release_cold=True, _startup_restore_in_progress=True)
        with patch.dict(sys.modules, {'hermes_cli.plugins': plugins}):
            await scope['prepared_recovery'](runner)
            await scope['prepared_finish'](runner, 1)
            scope['prepared_watchers'](runner)
        self.assertEqual(entered, [])
        self.assertEqual([callback for callback, _ in pending], [recovery, finish, watchers])
        self.assertFalse(runner._startup_restore_in_progress)

    async def test_cold_start_rejects_partial_or_forged_binding(self):
        source = Path('/opt/brai-profile/runtime/services/hermes/identity/worker.py')
        with patch.dict(os.environ, {'BRAI_IDENTITY_RELEASE_HOLD_OPERATION': str(uuid.uuid4())}, clear=True):
            with self.assertRaises(RuntimeError):
                self.release.bootstrap(source)
            self.assertIn('BRAI_IDENTITY_RELEASE_HOLD_OPERATION', os.environ)
        self.assertTrue(self.retirement.acquire())
        self.retirement.release()

    async def test_startup_consumes_only_verified_hold_and_process_metadata(self):
        operation = str(uuid.uuid4())
        payload = b'pinned worker source'
        source = Path('/opt/brai-profile/runtime/services/hermes/identity/worker.py')
        retained = {'PATH': '/bin', 'SECRET': 'kept', 'BRAI_IDENTITY_PROFILE_ID': 'profile'}
        env = {**retained, 'INVOCATION_ID': 'invocation', 'JOURNAL_STREAM': '1:2', 'SYSTEMD_EXEC_PID': '42',
               'MEMORY_PRESSURE_WATCH': '/fixture/watch', 'MEMORY_PRESSURE_WRITE': 'fixture-write',
               'BRAI_IDENTITY_RELEASE_HOLD_OPERATION': operation,
               'BRAI_IDENTITY_RELEASE_HOLD_SOURCE_SHA256': hashlib.sha256(payload).hexdigest()}
        with patch.dict(os.environ, env, clear=True), patch.object(Path, 'read_bytes', return_value=payload):
            self.release.bootstrap(source)
            self.assertEqual(dict(os.environ), retained)
            self.assertTrue(self.release.cold_start)
            self.assertEqual(self.release.operation, operation)
            self.assertFalse(self.release.open.is_set())
        with patch.dict(os.environ, {'PATH': '/bin', 'INVOCATION_ID': 'normal'}, clear=True):
            NativeRelease(self.worker).bootstrap(source)
            self.assertEqual(dict(os.environ), {'PATH': '/bin'})
        self.retirement.brai_resume(operation)

    async def test_root_can_still_read_original_process_environment(self):
        script = """import os, subprocess, sys
from pathlib import Path
from identity.release_native import NativeRelease
NativeRelease(None).bootstrap(Path('/unused'))
for key in ('INVOCATION_ID', 'MEMORY_PRESSURE_WATCH', 'MEMORY_PRESSURE_WRITE'):
    assert key not in os.environ
    assert (key + '=fixture-' + key + '\\0').encode() in Path('/proc/self/environ').read_bytes()
subprocess.check_call([sys.executable, '-B', '-c', 'import os; assert all(k not in os.environ for k in (\"INVOCATION_ID\", \"MEMORY_PRESSURE_WATCH\", \"MEMORY_PRESSURE_WRITE\"))'])
"""
        env={'PATH':'/usr/bin:/bin', 'PYTHONPATH':str(Path(__file__).resolve().parents[2]),
             'INVOCATION_ID':'fixture-INVOCATION_ID',
             'MEMORY_PRESSURE_WATCH':'fixture-MEMORY_PRESSURE_WATCH',
             'MEMORY_PRESSURE_WRITE':'fixture-MEMORY_PRESSURE_WRITE'}
        result=subprocess.run([sys.executable,'-B','-c',script],env=env,capture_output=True,text=True)
        self.assertEqual(result.returncode,0,result.stderr)

    async def test_profile_attempt_caches_busy_then_rechecks_with_new_id(self):
        profile = str(uuid.uuid4())
        operation = str(uuid.uuid4())
        first, second = str(uuid.uuid4()), str(uuid.uuid4())
        start = Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19]
        args = {'operationId': operation, 'attemptId': first, 'profileId': profile,
                'targetPayloadHash': 'a' * 64, 'workerPid': os.getpid(), 'workerStartTime': start}
        with patch.dict(os.environ, {'BRAI_IDENTITY_PROFILE_ID': profile}):
            self.worker.active['live'] = object()
            self.assertEqual((await self.release.try_hold(**args))['state'], 'busy')
            self.assertTrue(self.release.open.is_set())
            self.worker.active.clear()
            self.assertEqual((await self.release.try_hold(**args))['state'], 'busy')
            new = {**args, 'attemptId': second}
            self.assertEqual((await self.release.try_hold(**new))['state'], 'ready')
            self.assertEqual((await self.release.try_status(**args))['state'], 'unknown')
            self.assertEqual((await self.release.try_status(**new))['state'], 'ready')
            self.assertFalse(self.release.open.is_set())
            await self.release.resume(operation)
            self.assertEqual((await self.release.try_status(**new))['state'], 'unknown')
            following = {**new, 'operationId': str(uuid.uuid4()), 'attemptId': str(uuid.uuid4())}
            self.assertEqual((await self.release.try_hold(**following))['state'], 'ready')
            await self.release.resume(following['operationId'])

    async def test_profile_attempt_rejects_foreign_process_or_target(self):
        profile = str(uuid.uuid4())
        args = {'operationId': str(uuid.uuid4()), 'attemptId': str(uuid.uuid4()), 'profileId': profile,
                'targetPayloadHash': 'a' * 64, 'workerPid': os.getpid(),
                'workerStartTime': Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19]}
        with patch.dict(os.environ, {'BRAI_IDENTITY_PROFILE_ID': profile}):
            with self.assertRaises(ValueError): await self.release.try_hold(**{**args, 'workerPid': os.getpid()+1})
            with self.assertRaises(ValueError): await self.release.try_hold(**{**args, 'workerStartTime': '0'})
            self.assertEqual((await self.release.try_hold(**args))['state'], 'ready')
            with self.assertRaises(ValueError): await self.release.try_hold(**{**args, 'targetPayloadHash': 'b'*64})
            await self.release.resume(args['operationId'])

    async def test_ingress_busy_receipt_never_closes_sources_or_takes_fence(self):
        profile = str(uuid.uuid4())
        args = {'operationId': str(uuid.uuid4()), 'attemptId': str(uuid.uuid4()), 'profileId': profile,
                'targetPayloadHash': 'a' * 64, 'workerPid': os.getpid(),
                'workerStartTime': Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19]}
        with patch.dict(os.environ, {'BRAI_IDENTITY_PROFILE_ID': profile}):
            self.assertEqual((await self.release.reject_attempt(**args))['state'], 'busy')
            self.assertTrue(self.release.open.is_set())
            self.assertTrue(self.retirement.acquire())
            self.retirement.release()
            self.assertEqual((await self.release.try_status(**args))['state'], 'busy')
            self.assertTrue(self.retirement.brai_hold('foreign'))
            self.assertEqual((await self.release.try_status(**args))['state'], 'unknown')
            self.retirement.brai_resume('foreign')
            await self.release.begin(str(uuid.uuid4()))
            self.assertEqual((await self.release.try_status(**args))['state'], 'unknown')

    async def test_active_turn_keeps_native_child_admission_until_it_finishes(self):
        self.worker.active['turn'] = object()
        self.assertEqual((await self.release.begin('op'))['state'], 'draining')
        self.assertTrue(self.retirement.acquire())
        self.retirement.release()
        self.worker.active.clear()
        self.assertEqual((await self.release.status('op'))['state'], 'ready')
        self.assertFalse(self.retirement.acquire())
        await self.release.resume('op')
        self.assertTrue(self.retirement.acquire())
        self.retirement.release()

    async def test_actual_disabled_guest_cron_is_a_supported_empty_source(self):
        import threading
        import ast
        path = _FIXTURE / 'gateway/run_bootstrap.py'
        if not path.is_file():
            path = _FIXTURE / 'gateway/run.py'
        name = '_start_gateway_start_cron_and_housekeeping'
        function, = (node for node in ast.parse(path.read_text()).body
                     if isinstance(node, ast.FunctionDef) and node.name == name)
        unit = ast.Module(body=[function], type_ignores=[])
        scope = {'os': os, 'threading': threading}
        exec(compile(unit, str(path), 'exec'), scope)
        policy = ModuleType('identity.native_policy')
        policy.guest_mode = lambda: True
        gateway = SimpleNamespace(Platform=None, _cron_tick_profile_homes=None, _start_gateway_housekeeping=None,
                                  asyncio=asyncio, logger=None, os=os, threading=threading)
        modules = {'identity.native_policy': policy, 'gateway.run': gateway}
        self.runner._brai_release_cron_supported = False
        with patch.dict(os.environ, {'BRAI_IDENTITY_MODE': 'worker'}), patch.dict(sys.modules, modules):
            stop, provider, cron_thread, housekeeping_thread = scope[name](self.runner)
        try:
            self.assertTrue(self.runner._brai_release_cron_supported)
            self.assertEqual(type(provider).__name__, '_DisabledCron')
            self.assertEqual((await self.release.begin('op'))['state'], 'ready')
            await self.release.resume('op')
        finally:
            stop.set()
            cron_thread.join()
            housekeeping_thread.join()

    async def test_release_reads_v1_session_queues_and_fails_closed(self):
        del self.runner._queued_events, self.runner._deferred_agent_workers
        state = SimpleNamespace(conversation=SimpleNamespace(queued_events=['incoming']))
        self.runner._sessions_map = lambda: {'s': state}
        self.runner._active_deferred_agent_worker_count = lambda: 0
        self.assertEqual((await self.release.begin('op'))['state'], 'draining')
        state.conversation.queued_events.clear()
        self.assertEqual((await self.release.status('op'))['state'], 'ready')
        await self.release.resume('op')
        state.conversation.queued_events = None
        self.assertEqual((await self.release.begin('next'))['state'], 'blocked')

    async def test_real_native_session_views_expose_idle_and_live_work(self):
        import sys
        name = '_test_release_session_state'
        spec = importlib.util.spec_from_file_location(name, _FIXTURE / 'gateway/session_state.py')
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {name: module}):
            spec.loader.exec_module(module)
        state = module.SessionState()
        holder = SimpleNamespace(_sessions={'session': state})
        fields = module.LEGACY_FIELD_SPECS
        self.runner._running_agents = module.SessionFieldView(holder, fields['_running_agents'])
        if '_queued_events' in fields:
            self.runner._queued_events = module.SessionFieldView(holder, fields['_queued_events'])
        else:
            del self.runner._queued_events
            self.runner._sessions_map = lambda: holder._sessions
        self.assertNotIsInstance(self.runner._running_agents, dict)
        self.assertEqual((await self.release.begin('op'))['state'], 'ready')
        state.turn.agent = object()
        self.assertEqual((await self.release.status('op'))['state'], 'draining')
        state.turn.agent = None
        state.conversation.queued_events.append(object())
        self.assertEqual((await self.release.status('op'))['state'], 'draining')
        state.conversation.queued_events.clear()
        self.assertEqual((await self.release.status('op'))['state'], 'ready')
        await self.release.resume('op')

    async def test_ready_bootstrap_cannot_activate_native_after_proof(self):
        from identity.worker import Worker
        from identity.ipc import RpcError
        worker = Worker(os.getuid() + 1, 'owner', '123', None)
        self.assertEqual((await worker.release.begin('op'))['state'], 'ready')
        with self.assertRaisesRegex(RpcError, 'Release holds native activation'):
            await worker.ensure_tools()
        self.assertFalse(worker.activation.is_set())
        await worker.release.resume('op')

    async def test_source_finishes_before_fence_and_future_source_waits(self):
        async with self.release.source():
            self.assertEqual((await self.release.begin('op'))['state'], 'draining')
        started = asyncio.Event()
        async def source():
            async with self.release.source():
                started.set()
        task = asyncio.create_task(source())
        await asyncio.sleep(0)
        self.assertFalse(started.is_set())
        self.assertEqual((await self.release.status('op'))['state'], 'ready')
        await self.release.resume('op')
        await task
        self.assertTrue(started.is_set())

    async def test_real_thread_reservation_finishes_before_release(self):
        with self.retirement.work() as admitted:
            self.assertTrue(admitted)
            self.assertEqual((await self.release.begin('op'))['state'], 'draining')
            self.assertTrue(self.retirement.acquire())
            self.retirement.release()
        self.assertEqual((await self.release.status('op'))['state'], 'ready')
        self.assertFalse(self.retirement.acquire())
        with self.assertRaises(ValueError):
            self.retirement.brai_resume('foreign')
        with self.assertRaises(ValueError):
            await self.release.resume('foreign')
        await self.release.resume('op')
        self.assertTrue(self.retirement.acquire())
        self.retirement.release()

    async def test_queues_and_tracked_work_drain_without_mutation(self):
        pending = object()
        self.adapter._pending_messages['session'] = pending
        task = asyncio.create_task(asyncio.Event().wait())
        self.release.track(task)
        try:
            self.assertEqual((await self.release.begin('op'))['state'], 'draining')
            self.assertIs(self.adapter._pending_messages['session'], pending)
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            self.assertEqual((await self.release.status('op'))['state'], 'draining')
            self.adapter._pending_messages.clear()
            self.assertEqual((await self.release.status('op'))['state'], 'ready')
        finally:
            await self.release.resume('op')

    def local_delivery(self):
        """Один внутренний получатель прежних бесед без сети и обработчика сообщений."""
        from collections import deque
        class Authority:
            pass
        class LocalSessionAdapter:
            pass
        owner = Authority()
        owner.runner, owner.sessions = self.runner, {}
        owner.retired = owner.retiring = owner._stopping = False
        owner.executing, owner.detached_resume_slots, owner.detached_hold_slots = {}, {}, {}
        owner._detached_hold_checks, owner.pending_results, owner.pending_deliveries = {}, {}, {}
        owner.pending_closes, owner.orphan_closes, owner.queued_closes = {}, {}, deque()
        owner.close_worker, owner._pending_retry_tasks = None, set()
        local = LocalSessionAdapter()
        local.authority, local.platform, local.gateway_runner = owner, 'local', self.runner
        local._running, local._message_handler = False, None
        local._pending_messages, local._active_sessions, local._pending_text_batches = {}, {}, {}
        local._text_debounce, local._session_tasks, local._pending_text_batch_tasks = {}, {}, {}
        local._post_delivery_callbacks, local._background_tasks, local._detached_fatal_tasks = {}, set(), set()
        local.sources = {'closed': object()}
        self.runner.adapters['local'] = local
        self.runner._active_work_count = lambda: 0
        readers = SimpleNamespace(uncounted_runtime_work=lambda runner: 0,
                                  owner_threads=lambda authority: [], physical_workers=lambda authority: (job for job in ()))
        self.enterContext(patch.dict('sys.modules', {
            'gateway': ModuleType('gateway'),
            'gateway.config': SimpleNamespace(Platform=SimpleNamespace(LOCAL=local.platform, TELEGRAM='telegram')),
            'gateway.session_authorities': SimpleNamespace(all_authorities=lambda runner: [owner]),
            'gateway.session_authority': SimpleNamespace(SessionAuthority=Authority, LiveSession=SimpleNamespace),
            'gateway.session_local': SimpleNamespace(LocalSessionAdapter=LocalSessionAdapter),
            'gateway.session_runtime_workers': readers,
        }))
        return local, readers

    async def test_retained_local_delivery_waits_for_work_and_preserves_sources(self):
        local, readers = self.local_delivery()
        retained = local.sources['closed']
        task = asyncio.get_running_loop().create_future()
        local._session_tasks['cron'] = task
        self.assertEqual((await self.release.begin('op'))['state'], 'draining')
        task.set_result(None)
        for target, field, value in (
                (local, '_pending_messages', {'old': object()}), (local, '_background_tasks', {asyncio.Future()}),
                (local.authority, 'detached_resume_slots', {'old': object()}),
                (local.authority, 'pending_deliveries', {'old': object()}),
                (local.authority, 'orphan_closes', {'old': object()}),
                (local.authority, 'queued_closes', type(local.authority.queued_closes)(['old'])),
                (readers, 'uncounted_runtime_work', lambda runner: 1),
                (readers, 'owner_threads', lambda owner: [object()]),
                (readers, 'physical_workers', lambda owner: (job for job in [object()])),
                (self.runner, '_active_work_count', lambda: 1)):
            with self.subTest(field=field), patch.object(target, field, value):
                self.assertEqual((await self.release.status('op'))['state'], 'draining')
        self.assertEqual((await self.release.status('op'))['state'], 'ready')
        self.assertFalse(self.retirement.acquire())
        self.assertEqual((await self.release.resume('op'))['state'], 'resumed')
        self.assertIs(self.runner.adapters['local'], local)
        self.assertIs(local.sources['closed'], retained)
        local.sources.clear()
        self.assertEqual((await self.release.begin('next'))['state'], 'ready')
        await self.release.resume('next')

    async def test_foreign_listener_or_unprovable_local_work_never_admits_a_release(self):
        local, readers = self.local_delivery()
        for target, field, value in (
                (local, '_running', True), (local, '_message_handler', object()), (local, 'authority', object()),
                (local, 'gateway_runner', object()), (local.authority, 'retiring', True),
                (local, '_session_tasks', None), (local, '_pending_messages', None),
                (local, '_background_tasks', []), (readers, 'uncounted_runtime_work', lambda runner: False),
                (local.authority, 'queued_closes', None),
                (local.authority, 'sessions', {'bad': SimpleNamespace(
                    task=None, settling={}, shown={}, pending_retry_scheduled=None)}),
                (local, '_session_tasks', {'job': SimpleNamespace(done=lambda: 'unknown')}),
                (readers, 'owner_threads', lambda owner: None),
                (readers, 'physical_workers', lambda owner: ''),
                (self.runner, '_active_work_count', lambda: -1),
                (self.runner, 'adapters', {'other': self.adapter}),
                (self.runner, 'adapters', {'telegram': self.adapter, 'other': local}),
                (self.runner, 'adapters', {'telegram': self.adapter, 'local': object()}),
                (self.runner, 'adapters', {'telegram': object(), 'local': local}),
                (self.runner, 'adapters', {'telegram': self.adapter, 'local': local, 'api': object()})):
            with self.subTest(field=field), patch.object(target, field, value):
                release = NativeRelease(self.worker)
                self.assertEqual((await release.begin('op'))['state'], 'blocked')
                self.assertIsNone(release.fence)
                await release.resume('op')
                profile = str(uuid.uuid4())
                with patch.dict(os.environ, {'BRAI_IDENTITY_PROFILE_ID': profile}):
                    result = await release.try_hold(str(uuid.uuid4()), str(uuid.uuid4()), profile, 'a' * 64,
                        os.getpid(), Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19])
                self.assertEqual(result['state'], 'blocked')
                self.assertIsNone(release.fence)

    async def test_unknown_native_values_block_both_operations(self):
        profile = str(uuid.uuid4())
        for target, name, bad in (
                (sys.modules['cron.scheduler'], 'get_running_job_ids', lambda: None),
                (sys.modules['agent.subagents.background'], 'active_count', lambda: False),
                (self.registry, 'has_any_active', lambda: None),
                (self.registry, 'pending_watchers', None),
                (self.registry.completion_queue, 'empty', lambda: 'unknown')):
            with self.subTest(reader=name), patch.object(target, name, bad), patch.dict(
                    os.environ, {'BRAI_IDENTITY_PROFILE_ID': profile}):
                release = NativeRelease(self.worker)
                result = await release.begin('op')
                self.assertEqual((result['state'], result['reason']), ('blocked','native_reader_invalid'))
                await release.resume('op')
                reply = await release.try_hold(str(uuid.uuid4()), str(uuid.uuid4()), profile, 'a'*64,
                    os.getpid(), Path('/proc/self/stat').read_text().rsplit(')', 1)[1].split()[19])
                self.assertEqual((reply['state'], reply['reason']), ('blocked','native_reader_invalid'))

    async def test_unknown_or_throwing_reader_never_reports_ready(self):
        self.worker.policy_ready.clear()
        self.assertEqual(await self.release.begin('op'), {
            'state': 'blocked', 'operationId': 'op', 'reason': 'native_startup_not_settled'})
        self.worker.policy_ready.set()
        del self.adapter._pending_messages
        self.assertEqual((await self.release.status('op'))['reason'], 'native_reader_missing')
        self.adapter._pending_messages = {}
        def failed():
            raise OSError('reader unavailable')
        self.registry.has_any_active = failed
        self.assertEqual(await self.release.status('op'), {
            'operationId': 'op', 'state': 'blocked', 'reason': 'native_reader_io_failed'})
        def private():
            raise RuntimeError('sensitive reader details')
        self.registry.has_any_active = private
        self.assertEqual(await self.release.status('op'), {
            'operationId': 'op', 'state': 'blocked', 'reason': 'native_state_unavailable'})
        await self.release.resume('op')

    async def test_completion_handoff_can_finish_without_cancellation(self):
        async with self.release.completion():
            self.assertEqual((await self.release.begin('op'))['state'], 'draining')
        self.assertEqual((await self.release.status('op'))['state'], 'ready')
        entered = asyncio.Event()
        async def later_completion():
            async with self.release.completion():
                entered.set()
        task = asyncio.create_task(later_completion())
        await asyncio.sleep(0)
        self.assertFalse(entered.is_set())
        await self.release.resume('op')
        await task
        self.assertTrue(entered.is_set())

    async def test_pinned_housekeeping_watcher_stops_before_scan(self):
        import ast
        path = _FIXTURE / 'gateway/run_watchers.py'
        tree = ast.parse(path.read_text())
        cls = next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'GatewaySessionWatchersMixin')
        method = next(node for node in cls.body if isinstance(node, ast.AsyncFunctionDef) and node.name == '_session_housekeeping_watcher')
        unit = ast.Module(body=[ast.ImportFrom(module='__future__', names=[ast.alias(name='annotations')], level=0), method], type_ignores=[])
        ast.fix_missing_locations(unit)
        async def immediate(*args):
            return None
        async def stop_after_tick(runner, interval):
            runner._running = False
        env = {'asyncio': SimpleNamespace(sleep=immediate), '_interruptible_sleep': stop_after_tick}
        exec(compile(unit, str(path), 'exec'), env)
        scans = []
        async def scan():
            scans.append('scanned')
        runner = SimpleNamespace(_running=True, _brai_release_source=self.release.source,
                                 _session_housekeeping=scan)
        self.assertEqual((await self.release.begin('op'))['state'], 'ready')
        task = asyncio.create_task(env['_session_housekeeping_watcher'](runner))
        await asyncio.sleep(0)
        self.assertEqual(scans, [])
        await self.release.resume('op')
        await task
        self.assertEqual(scans, ['scanned'])

    async def test_pinned_cron_delivery_requires_actual_retirement_reservation(self):
        import ast
        path = _FIXTURE / 'gateway/run.py'
        tree = ast.parse(path.read_text())
        method = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == '_drain_restart_safe_cron_deliveries')
        unit = ast.Module(body=[method], type_ignores=[])
        ast.fix_missing_locations(unit)
        calls = []
        env = {'_brai_admitted_cron_deliveries': lambda *args: calls.append(args)}
        exec(compile(unit, str(path), 'exec'), env)
        env['_drain_restart_safe_cron_deliveries']('adapter', 'loop')
        self.assertEqual(len(calls), 1)
        self.assertEqual((await self.release.begin('op'))['state'], 'ready')
        env['_drain_restart_safe_cron_deliveries']('adapter', 'loop')
        self.assertEqual(len(calls), 1)
        await self.release.resume('op')
        env['_drain_restart_safe_cron_deliveries']('adapter', 'loop')
        self.assertEqual(len(calls), 2)
