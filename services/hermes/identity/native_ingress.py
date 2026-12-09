# ABOUTME: Подключает личные процессы к штатной Telegram factory Hermes.
# ABOUTME: Доверенная фабрика задаётся оператором; при её отсутствии вход закрыт.
"""Плагин не запускает polling и не создаёт пользовательский agent в ingress."""
import asyncio
import hashlib
import json
import logging
import os
import time
from pathlib import Path
import uuid
from contextvars import ContextVar
from .ingress import install

_admitted_message = ContextVar('brai_identity_admitted_message', default=None)
RELEASE_CONTRACT_PATH = Path(__file__).with_name('release-contract.json')
RELEASE_CONTRACT = {'version':2,'profileGate':2,'telegramInbox':2,'routingIndex':2,'legacyJournal':1}


def _verify_release_contract():
    """Reject missing or unknown provider contracts before touching the native app."""
    def unique_pairs(pairs):
        value = {}
        for key, item in pairs:
            if key in value:
                raise ValueError('Duplicate release contract field')
            value[key] = item
        return value
    try:
        value = json.loads(RELEASE_CONTRACT_PATH.read_text(encoding='utf-8'), object_pairs_hook=unique_pairs)
    except (OSError,UnicodeError,ValueError) as error:
        raise RuntimeError('Identity release contract unavailable') from error
    if (not isinstance(value,dict) or set(value) != set(RELEASE_CONTRACT)
            or any(type(value[key]) is not int or value[key] != expected
                   for key,expected in RELEASE_CONTRACT.items())):
        raise RuntimeError('Identity release contract incompatible')


def _message_identity(message):
    if message is None:
        return None
    user, chat = getattr(message, 'from_user', None), getattr(message, 'chat', None)
    sender, chat_id = str(getattr(user, 'id', '') or ''), str(getattr(chat, 'id', '') or '')
    message_id = str(getattr(message, 'message_id', '') or '')
    if not sender.isascii() or not sender.isdecimal() or not chat_id or not message_id or getattr(user, 'is_bot', False):
        return None
    return sender, chat_id, message_id


def message_admitted(message):
    """Проверить совпадение update, уже допущенного broker в текущем контексте."""
    identity = _message_identity(message)
    return identity is not None and identity == _admitted_message.get()



class ReleaseGate:
    """Удерживать следующий Telegram poll до явного завершения операции."""
    def __init__(self, app):
        self.app = app
        self.operation = None
        self.probe_held_startup = False
        self.probed_generation = None
        self.held = asyncio.Event()
        self.poll_held = False
        self.hydration_failed = False
        self.unlocked = asyncio.Event()
        self.unlocked.set()
        self.drain = None
        self.restore = None
        self.resolver = None
        self.committed = False
        self.lock = asyncio.Lock()
        self.watchdog_restore = None
        self.watchdog_adapter = None

    def install_watchdogs(self, adapter):
        """Не считать намеренно удержанный poll сетевым сбоем native adapter."""
        names = ('_check_polling_stall', '_probe_pending_updates', '_verifier_stale',
                 '_escalate_stuck_consumer', '_schedule_polling_recovery',
                 '_await_cold_start_readiness')
        methods = {name:getattr(adapter,name,None) for name in names}
        if not any(callable(value) for value in methods.values()):
            return
        if not all(callable(value) for value in methods.values()):
            raise RuntimeError('Native polling watchdog hooks unavailable')
        held = lambda: self.operation is not None and self.poll_held
        async def stall(*args, **kwargs):
            if not held(): return await methods['_check_polling_stall'](*args, **kwargs)
        async def pending(*args, **kwargs):
            if not held(): return await methods['_probe_pending_updates'](*args, **kwargs)
        def stale(*args, **kwargs):
            return held() or methods['_verifier_stale'](*args, **kwargs)
        def escalate(*args, **kwargs):
            if not held(): return methods['_escalate_stuck_consumer'](*args, **kwargs)
        def recovery(*args, **kwargs):
            reason = kwargs.get('reason', '')
            if held() and (reason == 'polling stall watchdog' or reason.startswith('polling progress verifier:')):
                return
            return methods['_schedule_polling_recovery'](*args, **kwargs)
        async def readiness(progress, strict_error_event, strict_error):
            # Legacy startup holds have no read-only polling probe.
            if (self.operation is not None and not self.probe_held_startup
                    and not progress.is_set() and not strict_error and not strict_error_event.is_set()):
                return
            return await methods['_await_cold_start_readiness'](progress, strict_error_event, strict_error)
        wrappers = dict(zip(names,(stall,pending,stale,escalate,recovery,readiness)))
        originals = {name:(name in getattr(adapter,'__dict__',{}), getattr(adapter,name,None)) for name in names}
        for name, value in wrappers.items(): setattr(adapter,name,value)
        def restore():
            for name, value in wrappers.items():
                if getattr(adapter,name,None) is value:
                    existed, original = originals[name]
                    if existed: setattr(adapter,name,original)
                    else: delattr(adapter,name)
        self.watchdog_adapter, self.watchdog_restore = adapter, restore

    def install(self):
        """Установить gate на Bot данного приложения до начала polling."""
        bot = self.app.bot
        cls = type(bot)
        original = cls.get_updates
        owned = 'get_updates' in cls.__dict__
        async def gated(instance, *args, **kwargs):
            cleanup = False
            if instance is bot and self.operation is not None:
                timeout = kwargs.get('timeout')
                seconds = timeout.total_seconds() if callable(getattr(timeout, 'total_seconds', None)) else timeout
                updater = getattr(self.app, 'updater', None)
                stopping = updater is not None and updater.running is False and seconds == 0
                # PTB stop отменяет удержанный action и отдельно подтверждает обработанный offset.
                cleanup = self.committed and stopping
                if stopping and self.probe_held_startup and not cleanup:
                    # До открытия startup hold PTB не получал ни одной пачки.
                    return ()
                if not cleanup:
                    self.poll_held = True
                    mirror = getattr(self.resolver, 'mirror', None)
                    hydrate_held = getattr(mirror, 'hydrate_held', None)
                    try:
                        if callable(hydrate_held):
                            await hydrate_held()
                    except BaseException:
                        self.poll_held = False
                        self.hydration_failed = True
                        self.held.set()
                        raise
                    self.hydration_failed = False
                    if self.probe_held_startup:
                        try:
                            adapter = self.watchdog_adapter
                            generation = adapter._polling_generation
                            if generation != self.probed_generation:
                                # Offset zero confirms no positive update IDs. PTB cannot
                                # advance its cursor until the gated call returns a batch.
                                pending = await original(instance, offset=0, limit=1, timeout=0)
                                if (generation != adapter._polling_generation
                                        or not adapter._polling_progress_accepting):
                                    raise asyncio.CancelledError
                                if not adapter._polling_progress_event.is_set():
                                    raise RuntimeError('Held polling transport did not report progress')
                                # Native transport will count the batch again after resume.
                                adapter._updates_received_total -= len(pending)
                                self.probed_generation = generation
                        except BaseException:
                            self.poll_held = False
                            raise
                    self.held.set()
                    try:
                        await self.unlocked.wait()
                    except BaseException:
                        self.poll_held = False
                        if self.operation is not None and not self.committed:
                            self.hydration_failed = True
                        raise
            mirror = getattr(self.resolver, 'mirror', None)
            hydrate = getattr(mirror, 'hydrate', None)
            if instance is bot and callable(hydrate) and not cleanup:
                await hydrate()
            updates = await original(instance, *args, **kwargs)
            if instance is bot and mirror is not None and updates:
                # PTB меняет offset после возврата: все profile commits должны успеть раньше.
                await mirror.capture(updates, bot.id)
                if cleanup:
                    # PTB cleanup не помещает возвращённые updates в очередь.
                    # При отмене остановки следующий poll обязан восстановить их.
                    mirror.hydrated = False
            return updates
        cls.get_updates = gated
        def restore():
            self.operation = None
            self.probe_held_startup = False
            self.poll_held = False
            self.unlocked.set()
            if self.drain is not None:
                self.drain.cancel()
            if self.watchdog_restore is not None:
                self.watchdog_restore()
            if cls.__dict__.get('get_updates') is gated:
                if owned:
                    cls.get_updates = original
                else:
                    delattr(cls, 'get_updates')
        self.restore = restore

    @staticmethod
    def _validate(operationId):
        if not isinstance(operationId, str) or not operationId:
            from .ipc import RpcError
            raise RpcError(-32602, 'Invalid release operation')

    async def _drain(self):
        await self.held.wait()
        await self.app.update_queue.join()

    def hold(self, operationId, *, probe_polling=False):
        """Закрыть poll синхронно до startup; worker barrier запрашивается отдельно."""
        from .ipc import RpcError
        self._validate(operationId)
        if self.operation is not None and self.operation != operationId:
            raise RpcError(-32602, 'Another release operation holds ingress')
        if self.operation is None:
            self.operation = operationId
            self.probe_held_startup = probe_polling
            self.probed_generation = None
            self.committed = False
            self.held.clear()
            self.unlocked.clear()
            self.drain = asyncio.create_task(self._drain())

    async def begin(self, operationId):
        """Зафиксировать операцию и ждать границу следующего polling без отмены запросов."""
        self.hold(operationId)
        return await self.status(operationId)

    def _startup_probe_pending(self):
        if not self.probe_held_startup:
            return None
        adapter = self.watchdog_adapter
        if (self.drain is None or not self.drain.done() or not self.poll_held
                or self.probed_generation is None
                or adapter._polling_generation != self.probed_generation
                or not adapter._polling_progress_accepting):
            return {'operationId': self.operation, 'state': 'draining', 'reason': 'telegram_polling'}
        return None

    async def status(self, operationId):
        """Сообщить границу транспорта; неподтверждённые worker блокируют release."""
        from .ipc import RpcError
        self._validate(operationId)
        if self.operation is None:
            return {'operationId': operationId, 'state': 'resumed', 'reason': None}
        if self.operation != operationId:
            raise RpcError(-32602, 'Release operation does not own ingress')
        if self.hydration_failed:
            return {'operationId': operationId, 'state': 'blocked', 'reason': 'ingress_hydration_failed'}
        if self.drain is None or not self.drain.done():
            return {'operationId': operationId, 'state': 'draining', 'reason': 'telegram_polling'}
        if self.drain.cancelled() or self.drain.exception() is not None:
            return {'operationId': operationId, 'state': 'blocked', 'reason': 'telegram_drain_failed'}
        if self.resolver is None:
            return {'operationId': operationId, 'state': 'blocked', 'reason': 'worker_control_unavailable'}
        async with self.lock:
            if self.operation != operationId:
                raise RpcError(-32602, 'Release operation does not own ingress')
            pending = self._startup_probe_pending()
            if pending is not None:
                return pending
            result = await self.resolver.release_status(operationId)
            return self._startup_probe_pending() or result

    async def profile_try(self, **params):
        owner = getattr(self.resolver, 'profile_release', None)
        if owner is None:
            raise ValueError('PROFILE_RELEASE_UNAVAILABLE')
        return await owner.try_profile(**params)

    async def profile_status(self, **params):
        owner = getattr(self.resolver, 'profile_release', None)
        if owner is None:
            raise ValueError('PROFILE_RELEASE_UNAVAILABLE')
        return await owner.status(**params)

    async def profile_resume(self, **params):
        owner = getattr(self.resolver, 'profile_release', None)
        if owner is None:
            raise ValueError('PROFILE_RELEASE_UNAVAILABLE')
        return await owner.resume(**params)

    async def commit(self, operationId):
        """Разрешить только завершающий PTB cleanup после полной проверки drain."""
        from .ipc import RpcError
        drain = self.drain
        result = await self.status(operationId)
        if result['state'] != 'ready':
            return result
        async with self.lock:
            if self.operation != operationId or self.drain is not drain:
                raise RpcError(-32602, 'Release operation changed')
            pending = self._startup_probe_pending()
            if pending is not None:
                return pending
            self.committed = True
            return {'operationId': operationId, 'state': 'committed', 'reason': None}

    async def resume(self, operationId):
        """Снять gate только владельцу операции; не отменять текущую обработку."""
        from .ipc import RpcError
        self._validate(operationId)
        if self.operation is None:
            return {'operationId': operationId, 'state': 'resumed', 'reason': None}
        if self.operation != operationId:
            raise RpcError(-32602, 'Release operation does not own ingress')
        async with self.lock:
            if self.operation != operationId:
                raise RpcError(-32602, 'Release operation does not own ingress')
            pending = self._startup_probe_pending()
            if pending is not None:
                return pending
            if self.resolver is not None and not await self.resolver.release_resume(operationId):
                return {'operationId': operationId, 'state': 'blocked', 'reason': 'worker_resume_unconfirmed'}
            pending = self._startup_probe_pending()
            if pending is not None:
                return pending
            drain, self.drain = self.drain, None
            if drain is not None:
                if drain.done():
                    if not drain.cancelled():
                        drain.exception()
                else:
                    drain.cancel()
                    await asyncio.gather(drain, return_exceptions=True)
            if self.held.is_set() and self.watchdog_adapter is not None:
                # После долгого hold возраст отсчитывается с открытия, не с прошлого poll.
                adapter = self.watchdog_adapter
                adapter._polling_generation_started_monotonic = time.monotonic()
                adapter._polling_last_progress_monotonic = None
                adapter._polling_pending_stuck_count = 0
                adapter._polling_not_running_count = 0
            if os.environ.get('BRAI_IDENTITY_RELEASE_HOLD_OPERATION') == operationId:
                # Reconnecting the application in this process must not reapply a released startup fence.
                os.environ.pop('BRAI_IDENTITY_RELEASE_HOLD_OPERATION', None)
                os.environ.pop('BRAI_IDENTITY_RELEASE_HOLD_SOURCE_SHA256', None)
            self.operation = None
            self.probe_held_startup = False
            self.poll_held = False
            self.committed = False
            self.unlocked.set()
        return {'operationId': operationId, 'state': 'resumed', 'reason': None}

def register(ctx, *, build_resolver=None, admit_update=None, topic_names=None, topic_rename=None):
    """Зарегистрировать заводской hook до native Telegram polling.

    `build_resolver(adapter, runner)` возвращает async функцию `resolve_bridge(source)`;
    последняя подтверждает привязку и возвращает Bridge. Ошибки закрывают вход.
    """
    if build_resolver is None:
        from .telegram_runtime import create_resolver
        build_resolver = create_resolver
    if admit_update is None:
        from .telegram_runtime import admit_update
    installed = []
    closing = set()
    closing_scheduled = set()

    def closed(task):
        closing.discard(task)
        if not task.cancelled() and task.exception() is not None:
            logging.getLogger(__name__).warning('BRAI_IDENTITY_INGRESS_CLOSE_FAILED')

    def schedule_close(close, loop):
        marker = object()
        closing_scheduled.add(marker)
        def start():
            task = loop.create_task(close())
            closing.add(task)
            task.add_done_callback(closed)
            def settled(done):
                if not done.cancelled() and done.exception() is None:
                    closing_scheduled.discard(marker)
            task.add_done_callback(settled)
        try:
            same_loop = asyncio.get_running_loop() is loop
        except RuntimeError:
            same_loop = False
        if same_loop:
            start()
        elif loop.is_running():
            loop.call_soon_threadsafe(start)

    def factory(app, adapter):
        _verify_release_contract()
        if installed or closing or closing_scheduled:
            # Старый primary владеет worker и его незавершёнными задачами.
            raise RuntimeError('Previous ingress resolver still active')
        runner = getattr(adapter, 'gateway_runner', None)
        if runner is None or not callable(getattr(runner, '_hm_admit_event', None)):
            raise RuntimeError('Native gateway runner unavailable')
        resolver = build_resolver(adapter, runner)
        if topic_names is not None:
            resolver.enable_topic_naming(topic_names, topic_rename)
        # Identity restart сохраняет Telegram backlog, включая сообщения во время release gate.
        adapter._drop_pending_on_cold_boot = False
        gate = ReleaseGate(app)
        gate.resolver = resolver
        mirror = getattr(resolver, 'mirror', None)
        hooks = {}
        if mirror is not None:
            if (getattr(app, '_brai_identity_admission_protocol', None) != 1
                    or getattr(adapter, '_brai_identity_batch_protocol', None) != 1
                    or getattr(adapter, '_brai_identity_held_protocol', None) != 1):
                raise RuntimeError('Native ordinary release hooks unavailable')
            from .ordinary_admission import BatchOwnership
            batch = BatchOwnership(adapter, mirror)
            resolver.batch_ownership = batch
            from .profile_release import ProfileRelease
            resolver.profile_release = ProfileRelease(resolver, app)
            mirror.recover = resolver.profile_release.recover_inbox
            mirror.recover_external = resolver.profile_release.recover_external
            mirror.app = app
            hooks = {'_brai_identity_preflight': mirror,
                     '_brai_identity_disposition': mirror.finish,
                     '_brai_identity_duplicate': mirror.duplicate,
                     '_brai_identity_tag_event': batch.tag,
                     '_text_batch_key': batch.text_key,
                     '_photo_batch_key': batch.photo_key,
                     '_brai_identity_text_batch': batch.text,
                     '_brai_identity_merge_batch': batch.merge,
                     '_brai_identity_track_batch': batch.track,
                     '_brai_identity_take_held': batch.take_held,
                     '_brai_identity_finish_held': batch.finish_held,
                     '_brai_identity_rehold_held': batch.rehold,
                     '_brai_identity_preserve_held': batch.preserve_held,
                     '_brai_identity_can_redispatch': batch.can_redispatch}
            if callable(getattr(resolver, 'hide_command_menu', None)):
                hooks['_register_command_menu'] = resolver.hide_command_menu
                hooks['_ensure_forum_commands'] = resolver.hide_forum_command_menu
            originals = {name: (hasattr(adapter, name), getattr(adapter, name, None)) for name in hooks}
            for name, value in hooks.items():
                setattr(adapter, name, value)
        bootstrap_operation = os.environ.get('BRAI_IDENTITY_RELEASE_HOLD_OPERATION')
        bootstrap_source = os.environ.get('BRAI_IDENTITY_RELEASE_HOLD_SOURCE_SHA256')
        if bootstrap_operation is not None or bootstrap_source is not None:
            source = Path(__file__)
            if (not bootstrap_operation or not bootstrap_source
                    or str(uuid.UUID(bootstrap_operation)) != bootstrap_operation
                    or source != Path('/opt/brai-profile/runtime/services/hermes/identity/native_ingress.py')
                    or hashlib.sha256(source.read_bytes()).hexdigest() != bootstrap_source):
                raise RuntimeError('Root startup release binding unavailable')
            gate.hold(bootstrap_operation, probe_polling=os.environ.get('BRAI_IDENTITY_INSTANCE') == 'release')
        gate.install_watchdogs(adapter)
        gate.install()
        resolver.release_gate = gate
        intake = None
        intake_socket = os.environ.get('BRAI_IDENTITY_INTAKE_SOCKET')
        if intake_socket:
            if os.environ.get('BRAI_IDENTITY_INSTANCE') != 'dev' or mirror is None or not mirror.restartable:
                raise RuntimeError('Intake requires the durable DEV ingress')
            from .intake_ingress import IntakeIngress
            from .intake_egress import IntakeEgress
            intake_uid = int(os.environ['BRAI_IDENTITY_INTAKE_BRIDGE_UID'])
            intake_gid = int(os.environ['BRAI_IDENTITY_INTAKE_BRIDGE_GID'])
            credentials_ref = os.environ['BRAI_IDENTITY_INTAKE_CREDENTIALS_REF']
            intake_mode = os.environ['BRAI_IDENTITY_INTAKE_MODE']
            if intake_uid <= 0 or intake_uid == os.geteuid() or intake_gid <= 0 or not credentials_ref:
                raise RuntimeError('Invalid Intake bridge identity')
            intake = IntakeIngress(resolver, credentials_ref=credentials_ref, mode=intake_mode)
            resolver.intake_ingress = mirror.intake = intake
            resolver.intake_egress = IntakeEgress(
                resolver, bot_id=lambda: intake.bot_id, credentials_ref=credentials_ref,
                output_source='hermes', result_source='delivery_result', binding=intake.job_context,
                publish=intake.publish, check_delivery=intake.check_delivery,
                record_delivery=lambda params: intake.call('delivery.record', params), active=intake_mode == 'active')
            if intake_mode == 'active' and resolver.reply_outbox is not None:
                resolver.reply_outbox.retry_unknown = False
        journal = getattr(resolver, 'journal', None)
        if journal is not None:
            journal.install(app.bot)
        if not callable(resolver):
            raise RuntimeError('Trusted ingress resolver unavailable')
        from telegram import Update
        from telegram.ext import ApplicationHandlerStop, TypeHandler
        async def guard(update, context):
            _admitted_message.set(None)
            if topic_names is not None and mirror is None:
                resolver.observe_topic_edit(update)
            if getattr(update, 'callback_query', None) is not None or getattr(update, 'inline_query', None) is not None:
                # AIDEV-NOTE: Сообщение callback отправлено ботом; Root проверяет
                # нажавшего, owner сообщения и свежий Auth до личной обработки.
                admit = getattr(adapter, '_brai_identity_interactive_admit', None)
                dispatch = getattr(adapter, '_brai_identity_interactive', None)
                if not callable(admit) or not callable(dispatch):
                    raise ApplicationHandlerStop
                try:
                    if await admit(update) is not True:
                        raise ApplicationHandlerStop
                    await dispatch(update)
                except Exception:
                    raise ApplicationHandlerStop from None
                raise ApplicationHandlerStop
            message = getattr(update, 'effective_message', None)
            identity = _message_identity(message)
            if identity is None:
                raise ApplicationHandlerStop
            try:
                admitted = await admit_update(update, adapter)
            except Exception:
                raise ApplicationHandlerStop from None
            if admitted is not True:
                if mirror is not None:
                    await mirror.handled(update)
                raise ApplicationHandlerStop
            _admitted_message.set(identity)
        handler = TypeHandler(Update, guard)
        app.add_handler(handler, group=-100)
        original = getattr(adapter, '_brai_identity_dispatch', None)
        interactive_original = tuple(getattr(adapter, name, None) for name in (
            '_brai_identity_interactive_admit', '_brai_identity_interactive'))
        try:
            forward = (install(runner, adapter, resolver, redirect=intake.route)
                       if intake else install(runner, adapter, resolver))
        except Exception:
            app.remove_handler(handler, group=-100)
            gate.restore()
            raise
        intake_task = intake.start(intake_socket, intake_uid, intake_gid) if intake else None
        if intake_task is not None:
            def report_intake_failure(task):
                if not task.cancelled() and task.exception() is not None:
                    logging.getLogger(__name__).error('BRAI_IDENTITY_INTAKE_BRIDGE_FAILED')
            intake_task.add_done_callback(report_intake_failure)
        adapter._brai_identity_ingress_ready = True
        original_disconnect = getattr(adapter, 'disconnect', None)
        async def disconnect(*args, **kwargs):
            result = await original_disconnect(*args, **kwargs)
            # Native уничтожает неудачно подключённый adapter без unload plugin.
            # Новый primary допускается только после закрытия прежнего resolver.
            owns_adapter = any(item[0] is adapter and item[-1] is disconnect for item in installed)
            if owns_adapter:
                close()
                if closing:
                    await asyncio.gather(*closing)
            return result
        if callable(original_disconnect):
            adapter.disconnect = disconnect
        installed.append((adapter, original, forward, app, handler, asyncio.get_running_loop(), interactive_original,
                          gate, hooks, originals if hooks else {}, original_disconnect, intake_task, disconnect))

    def close():
        for adapter, original, forward, app, handler, loop, interactive_original, gate, hooks, originals, original_disconnect, intake_task, disconnect in reversed(installed):
            if intake_task is not None:
                async def close_intake(task=intake_task):
                    task.cancel()
                    await asyncio.gather(task, return_exceptions=True)
                schedule_close(close_intake, loop)
            if getattr(adapter, 'disconnect', None) is disconnect:
                adapter.disconnect = original_disconnect
            for name, value in hooks.items():
                if getattr(adapter, name, None) is value:
                    existed, prior = originals[name]
                    if existed:
                        setattr(adapter, name, prior)
                    else:
                        delattr(adapter, name)
            gate.restore()
            app.remove_handler(handler, group=-100)
            if getattr(adapter, '_brai_identity_dispatch', None) is forward:
                adapter._brai_identity_dispatch = original
                adapter._brai_identity_ingress_ready = False
                for name, value in zip(('_brai_identity_interactive_admit', '_brai_identity_interactive'), interactive_original):
                    setattr(adapter, name, value)
            forward._brai_restore_authorize()
            retire_resolver = getattr(forward, '_brai_retire_resolver', None)
            if callable(retire_resolver):
                retire_resolver()
            close_resolver = getattr(forward, '_brai_close_resolver', None)
            if callable(close_resolver):
                schedule_close(close_resolver, loop)
        installed.clear()

    ctx.register_telegram_handler(factory)
    ctx.on_unload(close)
