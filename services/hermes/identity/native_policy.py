# ABOUTME: Ограничивает native каталог и фактический dispatch по актуальному Auth.
# ABOUTME: Гостевой config и плагины берутся только из неизменяемой поставки.
"""Политика устанавливается до импорта GatewayRunner и plugin discovery."""
from copy import deepcopy
from contextvars import ContextVar
import json
import hashlib
from threading import Lock, local
import os
from pathlib import Path
import stat

from .tool_client import broker_call

_installed = False
_managed_stt = False
_guest = False
_role = None
_suspended = False
_startup_state = None
_execution_state = ContextVar('brai_native_invocation', default=None)
bug_hunt_turn = ContextVar('brai_bug_hunt_turn', default=None)
_tool_invocation = ContextVar('brai_native_tool', default=None)


def worker_loop_tick_socket_path(home=None, pid=None):
    """Короткий AF_UNIX путь в существующем PrivateTmp личного worker."""
    pid = int(pid if pid is not None else os.getpid())
    return Path('/tmp/brai-loop-tick') / f'gateway.loop-tick.{pid}.sock'


def install_worker_watchdog():
    """Настроить native reader до импорта GatewayRunner в этом процессе."""
    if os.environ.get('BRAI_IDENTITY_MODE') != 'worker':
        return
    from gateway import shutdown_watchdog
    shutdown_watchdog.get_loop_tick_socket_path = worker_loop_tick_socket_path


def guest_mode():
    """Вернуть режим, подтверждённый Auth при запуске этого процесса."""
    return _guest


def backgrounds_suspended():
    """Не возобновлять старые задания после обратного повышения роли."""
    return _suspended


def role_state():
    """Вернуть подтверждённую при bootstrap роль для health."""
    return _role


def principal():
    """Перепроверить текущую роль; ошибка Auth не даёт прежние разрешения."""
    value = broker_call('permissions.get', {})
    if not isinstance(value, dict) or value.get('role') not in ('creator','admin','user','guest'):
        raise PermissionError('Доступ не подтверждён')
    return value


def bootstrap_state():
    try:
        return broker_call('permissions.bootstrap', {'capabilities': True})
    except ConnectionError as error:
        if getattr(error, 'rpc_code', None) != -32602:
            raise
        return broker_call('permissions.bootstrap', {})


def native_params(name, *, catalog=False):
    if not catalog and name == 'mcp__brai__notification_preferences':
        from .scope import delivery_scope
        from .watcher_runtime import notice
        turn = delivery_scope.get()
        if turn and notice.get() is None:
            return {'name':name, 'notificationTurn':turn}
    if name in ('terminal','process_manage') and project_isolation():
        return {'name': name, 'productSkillOnly': True}
    return {'name': name}


def permitted(name):
    """Проверить точное native/MCP имя до вызова обработчика."""
    try:
        return broker_call('native.authorize', native_params(name)).get('allowed') is True
    except Exception:
        return False


def protected_config(path):
    """Прочитать root-owned конфигурацию из закреплённого readonly mount."""
    path = Path(path)
    for item in (path, *path.parents):
        info = item.lstat()
        if info.st_uid != 0 or info.st_mode & 0o022 or stat.S_ISLNK(info.st_mode):
            raise PermissionError('Недоверенная конфигурация')
    if not path.is_file() or path.stat().st_size > 1024 * 1024:
        raise PermissionError('Недоверенная конфигурация')
    value = json.loads(path.read_text())
    if not isinstance(value, dict):
        raise PermissionError('Недоверенная конфигурация')
    return value


def install_managed_stt(path):
    """Select the admitted command provider and report whether it enabled STT."""
    if not path.is_file():
        return False
    stt = protected_config(path).get('stt', {})
    provider = stt.get('providers', {}).get('brai_local_ai', {})
    if (stt.get('enabled') is True and stt.get('provider') == 'brai_local_ai'
            and provider.get('type') == 'command'):
        from speech.transcription import transcriber as transcription_tools
        from .audio_parts import PREPARE_TIMEOUT
        managed = deepcopy(stt)
        # AIDEV-NOTE: Внешний idle timeout должен покрывать декодирование
        # Дневника. Каждая часть по-прежнему имеет собственный срок invoke.
        managed['providers']['brai_local_ai']['timeout'] = PREPARE_TIMEOUT + 20
        transcription_tools._load_stt_config = lambda: deepcopy(managed)
        # AIDEV-NOTE: Native voice пробует локальный Whisper после отказа command.
        # У управляемого профиля модель выбирает сервис; отказ не меняет маршрут.
        transcription_tools.transcribe_audio_local_fallback = lambda *_args, **_kwargs: {
            'success': False, 'error': 'TRANSCRIPTION_UNAVAILABLE',
        }
        return True
    return False


def install_telegram_audio_input(runner, telegram_platform):
    """Направить Telegram audio и аудиодокументы в штатный STT личного worker."""
    classify = runner._classify_inbound_media
    pending_paths = runner._pending_event_audio_paths

    def from_telegram(event):
        return getattr(getattr(event, 'source', None), 'platform', None) == telegram_platform

    def classify_media(event, prepared):
        images, voice, audio, videos = classify(event, prepared)
        if not from_telegram(event):
            return images, voice, audio, videos
        original_audio = getattr(event, '_brai_audio_paths', set())
        candidates = set(voice) | set(audio) | original_audio
        selected = [path for path in (event.media_urls or []) if path in candidates] if not prepared else []
        return images, selected, [], [path for path in videos if path not in original_audio]

    def pending_media(event):
        if from_telegram(event):
            return classify_media(event, False)[1]
        return pending_paths(event)

    # AIDEV-NOTE: Native foreground классифицирует AUDIO/DOCUMENT как файлы,
    # а очередь использует другой helper. Оба пути должны выбрать один STT.
    runner._classify_inbound_media = classify_media
    runner._pending_event_audio_paths = pending_media


def project_isolation():
    return (_startup_state or {}).get('isolatedProjectExecution') is True


def personal_code_enabled():
    return not project_isolation() and active_configuration()


def chat_defaults(config):
    """Политика этой версии действует и при чтении профиля прежнего выпуска."""
    result = deepcopy(config)
    result.setdefault('model', {})['default'] = 'gpt-6.2-sol'
    result.setdefault('agent', {})['reasoning_effort'] = 'high'
    return result


def protect_config_readers(config, accepted):
    """Закрепить обычные и raw readers SDK за одним доверенным guest/staged config."""
    for name in ('load_config', 'load_config_readonly', 'read_raw_config',
                 'read_raw_config_readonly', 'read_user_config_raw'):
        original = getattr(config, name, None)
        if original is not None:
            def reader(*args, original=original, **kwargs):
                return original(*args, **kwargs) if personal_code_enabled() else deepcopy(accepted)
            setattr(config, name, reader)


def restrict_exclusive_plugins(product):
    """Привязать независимые loader-ы к bundled коду до загрузки пользовательских модулей."""
    import importlib
    from plugins import plugin_loader
    import providers
    original_user = plugin_loader.user_plugins_dir
    plugin_loader.user_plugins_dir = lambda: original_user() if personal_code_enabled() else None
    for name in ('_user_plugins_dir', '_installed_plugins_dir'):
        original = getattr(providers, name)
        setattr(providers, name, lambda original=original: original() if personal_code_enabled() else None)
    original_entrypoints = providers._discover_entry_point_providers
    providers._discover_entry_point_providers = lambda: original_entrypoints() if personal_code_enabled() else None
    for group, iterator_name in (('memory', '_iter_provider_dirs'), ('context_engine', '_iter_engine_dirs'),
                                 ('cron_providers', '_iter_provider_dirs'), ('computer_use', '_iter_provider_dirs')):
        module = importlib.import_module('plugins.' + group)
        bundled = Path(module.__file__).resolve().parent
        original = getattr(module, iterator_name)
        def directories(original=original, bundled=bundled, group=group):
            if personal_code_enabled():
                return original()
            # Вернуть canonical readonly путь: HOME symlink не должен пережить проверку.
            rows = [(name, Path(path).resolve()) for name, path in original()
                    if Path(path).resolve().is_relative_to(bundled)]
            if group == 'memory':
                rows.append(('memos-rest', product / 'extensions/plugins/memos-rest'))
            return rows
        setattr(module, iterator_name, directories)
        if group == 'memory':
            original_alias, original_points = module._get_user_plugins_dir, module._iter_entry_points
            original_find = module.find_provider_dir
            module._get_user_plugins_dir = lambda: original_alias() if personal_code_enabled() else None
            module._iter_entry_points = lambda: original_points() if personal_code_enabled() else []
            def find(name, original_find=original_find, directories=directories):
                if personal_code_enabled():
                    return original_find(name)
                return next((path for candidate, path in directories() if candidate == name), None)
            module.find_provider_dir = find


def pin_telegram_plugin():
    """Подключить Telegram-плагин из загруженного принятого runtime."""
    from hermes_cli.plugins import PluginManager, parse_manifest_file
    from hermes_cli.plugins_manifest import manifest_key

    path = Path('/opt/brai-profile/runtime/services/hermes/telegram')
    name = 'brai-telegram'
    manifest = parse_manifest_file(path / 'plugin.yaml', path, 'bundled', '')
    if manifest is None or manifest.name != name or manifest_key(manifest) != name:
        raise RuntimeError('Trusted Telegram plugin unavailable')
    original = PluginManager._collect_directory_manifests
    # Native loader maps hyphens to underscores in the module name.
    module_slug = name.replace('-', '_')

    def collect(self):
        other_plugins = [item for item in original(self)
                         if item.name != name and manifest_key(item) not in (name, module_slug)]
        return [*other_plugins, manifest]

    PluginManager._collect_directory_manifests = collect


class _BlockedInvocation(Exception):
    """Прервать выполнение до post hooks и вернуть только безопасное сообщение."""

    def response(self):
        return json.dumps({'error': self.args[0]}, ensure_ascii=False)


_DENIED = 'Это действие недоступно для вашей роли.'
_CHANGED = 'Права доступа изменились. Результат не выдан.'
_UNAVAILABLE = 'Не удалось проверить права доступа. Действие не запущено.'
_UNVERIFIED = ('Не удалось повторно проверить права доступа. Результат скрыт. '
               'Действие могло выполниться. Не повторяйте его без проверки.')


# Синхронная цепочка common → invoke → registry. Не наследуется новыми задачами
# после возврата из SDK. Внешний слой не должен проверять сам текст ошибки.
_forward = local()


class _StopDispatch(BaseException):
    """Пройти сквозь except Exception в SDK до ближайшей границы этого вызова."""


def _blocked_response(layer, name, failure):
    target = getattr(_forward, 'target', None)
    if target is not None and name == target[0] and layer in target[1]:
        raise _StopDispatch(failure) from None
    return failure.response()


def _call_sdk(name, send, *layers):
    previous = getattr(_forward, 'target', None)
    _forward.target = (name, layers)
    try:
        return send()
    except _StopDispatch as stop:
        raise stop.args[0] from None
    finally:
        _forward.target = previous


def _valid_generation(value):
    generation = value.get('generation')
    return type(generation) is int and generation >= 0


def execution_grant(name):
    """Отличить отказ Auth от отсутствия достоверного ответа."""
    if not isinstance(name, str):
        return None
    try:
        grant = broker_call('native.authorize', native_params(name))
        if grant.get('allowed') is False:
            return None
        before = principal()
        if (grant.get('allowed') is not True or grant.get('role') not in ('creator', 'admin', 'user', 'guest')
                or not _valid_generation(grant) or not _valid_generation(before)):
            raise ValueError('Invalid authorization response')
    except Exception as error:
        raise _BlockedInvocation(_UNAVAILABLE) from error
    expected = _execution_state.get()
    if ((expected is not None and expected != before)
            or any(grant[key] != before[key] for key in ('role', 'generation'))):
        raise _BlockedInvocation(_CHANGED)
    return before


def _check_result(before, *, blocked=False):
    """Не выдавать результат без актуального подтверждения роли и поколения."""
    try:
        after = principal()
        if not _valid_generation(after):
            raise ValueError('Invalid generation')
    except Exception as error:
        raise _BlockedInvocation(_UNAVAILABLE if blocked else _UNVERIFIED) from error
    if after != before:
        raise _BlockedInvocation(_CHANGED)


def _authorize(name, args):
    before = execution_grant(name)
    if before is None or not arguments_permitted(name, args, before):
        raise _BlockedInvocation(_DENIED)
    return before


def current_tool():
    """Фактический разрешённый producer в текущем потоке исполнения."""
    return _tool_invocation.get()


def arguments_permitted(name, args, state):
    """Проверить реальные аргументы перед эффектом."""
    if project_isolation() and name == 'cronjob_manage':
        return isinstance(args, dict) and not any(args.get(key) for key in ('script', 'monitor_script', 'no_agent'))
    if state.get('role') != 'guest':
        return True
    from .guest_tools import validate
    return validate(name,args)


def dialogues_result(content):
    """Извлечь поля квитанции из обычного или обёрнутого ответа native MCP."""
    try:
        if isinstance(content, str):
            if content.startswith('<untrusted_tool_result source="mcp__brai__dialogues_exchange">'):
                content = content[content.index('\n{') + 1:content.rindex('\n</untrusted_tool_result>')]
            content = json.loads(content)
        if isinstance(content, dict):
            value = content.get('structuredContent', content.get('result', content))
            if not isinstance(value, dict):
                return {}
            error = value.get('error')
            if isinstance(error, str) and error.startswith('{'):
                rejected = json.loads(error)
                if isinstance(rejected, dict) and isinstance(rejected.get('code'), str) and rejected.get('applied') is False:
                    return rejected
            return value
    except (TypeError, ValueError):
        pass
    return {}


def install_dialogues_result_budget(tool_executor):
    """Передать компактный индекс целиком в пределах штатного бюджета хода."""
    persist = tool_executor.maybe_persist_tool_result
    def preserve_context(content, tool_name, tool_use_id, env=None, config=None):
        if tool_name == 'mcp__brai__dialogues_exchange' and config is not None:
            result = dialogues_result(content)
            archive = ('messages' in result and 'continuation_cursor' in result or
                       'dialogues' in result and 'topic_id' in result or
                       'items' in result and str(result.get('dialogue_id', '')).startswith('D'))
            if isinstance(result.get('context'), str) or archive:
                return persist(content, tool_name, tool_use_id, env=env, config=config, threshold=config.turn_budget)
        options = {} if config is None else {'config': config}
        return persist(content, tool_name, tool_use_id, env=env, **options)
    tool_executor.maybe_persist_tool_result = preserve_context


def bug_hunt_payload(name, result):
    """Прочитать только машинный ответ фактически вызванного инструмента."""
    if isinstance(result, str):
        prefix = f'<untrusted_tool_result source="{name}">\n'
        suffix = '\n</untrusted_tool_result>'
        if result.startswith(prefix) and result.endswith(suffix):
            result = result[len(prefix):-len(suffix)]
        try:
            result = json.loads(result)
        except ValueError:
            return {}
    if not isinstance(result, dict):
        return {}
    wrapped = result.get('structuredContent', result.get('result', result))
    if isinstance(wrapped, str):
        try:
            wrapped = json.loads(wrapped)
        except ValueError:
            return {}
    if isinstance(wrapped, dict) and isinstance(wrapped.get('content'), list):
        parts = wrapped['content']
        if len(parts) == 1 and isinstance(parts[0], dict) and parts[0].get('type') == 'text':
            try:
                wrapped = json.loads(parts[0]['text'])
            except (KeyError, TypeError, ValueError):
                return {}
    if isinstance(wrapped,dict) and isinstance(wrapped.get('error'),str):
        try:
            nested=json.loads(wrapped['error'])
            if isinstance(nested,dict):
                return nested
        except ValueError:
            pass
    return wrapped if isinstance(wrapped, dict) else {}


def new_bug_hunt_turn():
    """Один набор адресных остановок для всех вызовов текущего входящего поручения."""
    return {'attempts': {}, 'stopped': set(), 'lock': Lock()}


def bug_hunt_dispatch(state, name, args, send):
    """Остановить повтор конкретной операции по проверенному ответу Bug Hunt в том же ходе."""
    if state is None or not isinstance(name,str) or not name.startswith('mcp__brai__'):
        return send()
    if isinstance(args,str):
        try:
            args=json.loads(args)
        except ValueError:
            return send()
    if not isinstance(args,dict):
        return send()
    wire_args = args.get('arguments') if name == 'mcp__brai__dialogues_exchange' else args
    request_id = wire_args.get('request_id') if isinstance(wire_args,dict) else None
    finding_tool = name in ('mcp__brai__bug_hunt_report','mcp__brai__bug_hunt_get')
    if not finding_tool and not isinstance(request_id, str):
        return send()
    try:
        key = (name, hashlib.sha256(json.dumps(args, ensure_ascii=True, sort_keys=True,
                                              separators=(',', ':')).encode()).hexdigest())
    except (TypeError, ValueError):
        return send()
    with state['lock']:
        if key in state['stopped']:
            return json.dumps({'code':'BUG_HUNT_OPERATION_PAUSED','applied':False,'outcome':'not_accepted',
                               'error':'Bug Hunt приостановил повтор этой операции с теми же параметрами до конца текущего поручения.'},ensure_ascii=False)
    result = send()
    value = bug_hunt_payload(name, result)
    with state['lock']:
        if finding_tool:
            if name == 'mcp__brai__bug_hunt_get':
                card, report = value.get('case'), value.get('report')
                if not isinstance(card,dict) or not args.get('case_id') or card.get('id') != args['case_id'] or not isinstance(report,dict):
                    return result
                obs = report.get('observation')
            else:
                obs = args.get('observation')
            finding = value.get('investigation')
            if not isinstance(obs,dict) or not isinstance(finding,dict):
                return result
            diagnosis = finding.get('result')
            if not isinstance(diagnosis,dict) or finding.get('applicability') not in ('investigated','exact'):
                return result
            advice, scope = diagnosis.get('advice'), diagnosis.get('scope')
            if (diagnosis.get('verdict') != 'confirmed' or not diagnosis.get('evidence')
                    or not isinstance(advice,dict) or advice.get('kind') != 'stop' or not isinstance(scope,dict)):
                return result
            versions = {k:obs[k] for k in ('component_version','commit_sha','deployment_revision')
                        if isinstance(obs.get(k),str) and obs[k].strip().lower() not in ('','unknown')}
            if not versions or any(scope.get(k) != v for k,v in versions.items()):
                return result
            signature = (obs.get('operation'),obs.get('run_id'),obs.get('error_code'))
            if not all(isinstance(v,str) for v in signature):
                return result
            matches = state['attempts'].get(signature,set())
            if len(matches) == 1:
                state['stopped'].update(matches)
        elif not name.startswith('mcp__brai__bug_hunt_'):
            # ID берём из фактического вызова. При наличии ID в ответе сверяем его.
            code = value.get('code')
            if name == 'mcp__brai__dialogues_exchange' and args.get('action') == 'finish' and code == 'STEER_PENDING':
                return result
            if (isinstance(code,str) and (value.get('outcome') == 'not_accepted' or value.get('applied') is False)
                    and isinstance(request_id,str) and request_id == value.get('request_id',request_id)):
                state['attempts'].setdefault((name,request_id,code),set()).add(key)
    return result


def install_project_worker_policy():
    from agent import skill_preprocessing
    from cron import scheduler_script
    from gateway.hooks import HookRegistry
    # Both skill_view and slash commands call expand_inline_shell in this module.
    skill_preprocessing.expand_inline_shell = lambda content, *_args, **_kwargs: content
    # В Hermes 1 этот метод загружает только исполняемые файлы из личного профиля.
    HookRegistry.discover_and_load = lambda self: None
    # Existing scheduled scripts use the same call as manual runs and monitors.
    scheduler_script._run_job_script = lambda *_args, **_kwargs: (
        False, 'Запускайте личный скрипт через personal_project в поручении по расписанию.')


def project_terminal(name, args, send, task_id=None):
    if project_isolation() and name == 'terminal':
        from .project_execution_product import execute
        return execute(args, task_id)
    if project_isolation() and name == 'process_manage':
        from .project_execution_product import tracked_process
        return tracked_process(args, send, task_id)
    return send()


def install_executor_guard():
    """Закрыть общий executor и direct API, включая inline/delegation до Registry."""
    from agent import tool_executor, agent_runtime_helpers, inline_tool_executors
    if os.environ.get('BRAI_DIALOGUES_REQUIRED') == '1':
        install_dialogues_result_budget(tool_executor)
    invocation = _execution_state
    resolve_inline = inline_tool_executors.resolve_invoke_tool_executor
    common = tool_executor._dispatch_authorized_once
    invoke = agent_runtime_helpers.invoke_tool
    repair = agent_runtime_helpers.repair_tool_call
    def dispatch(agent, name, args, send):
        def perform():
            if name == 'mcp__brai__dialogues_exchange' and isinstance(args, dict) and args.get('action') == 'finish':
                from files.native import dialogues_finish
                def can_retry(result):
                    receipt = dialogues_result(result)
                    return receipt.get('applied') is False or receipt.get('status') == 'rejected'
                def finish():
                    try:
                        return send()
                    except _BlockedInvocation as failure:
                        # Передаём только локально подтверждённый отказ до отправки.
                        if failure.args[0] in (_DENIED, _UNAVAILABLE):
                            return failure
                        raise
                def reopen(result):
                    return isinstance(result, _BlockedInvocation) or can_retry(result)
                result = dialogues_finish(agent, finish, reopen)
                if isinstance(result, _BlockedInvocation):
                    raise result
                return result
            return project_terminal(name, args, send, getattr(agent,'task_id',None))
        return bug_hunt_dispatch(bug_hunt_turn.get(),name,args,perform)
    def guarded_common(agent, state, ref, *, execute, scope_block, display_index,
                       begin_execution, authorization_gate, emit_tool_start=True):
        try:
            before = _authorize(ref.name, getattr(ref, 'args', {}))
        except _BlockedInvocation as failure:
            state.blocked = True
            if begin_execution is not None:
                begin_execution()
            # Native blocked helper вызывает plugin post hook; здесь код hooks не разрешён.
            return failure.response()
        def guarded_execute(*args, **kwargs):
            # Hooks, approval и middleware могли ожидать после первоначального grant.
            if execution_grant(ref.name) != before or not arguments_permitted(
                    ref.name, args[0] if args else getattr(ref,'args',{}), before):
                state.blocked = True
                raise _BlockedInvocation(_CHANGED)
            tool_token = _tool_invocation.set(ref.name)
            try:
                def send():
                    # Последовательный executor идёт прямо в registry, пакетный — через invoke.
                    return _call_sdk(ref.name, lambda: execute(*args, **kwargs), 'invoke', 'registry')
                result = dispatch(agent, ref.name, args[0] if args else getattr(ref, 'args', {}), send)
            finally:
                _tool_invocation.reset(tool_token)
            _check_result(before)
            return result
        token = invocation.set(before)
        try:
            result = common(agent, state, ref, execute=guarded_execute, scope_block=scope_block,
                            display_index=display_index, begin_execution=begin_execution,
                            authorization_gate=authorization_gate, emit_tool_start=emit_tool_start)
            _check_result(before, blocked=state.blocked)
            return result
        except _BlockedInvocation as failure:
            state.blocked = True
            return failure.response()
        finally:
            invocation.reset(token)
    def guarded_invoke(agent, function_name, function_args, *args, **kwargs):
        try:
            before = _authorize(function_name, function_args)
            token = invocation.set(before)
            try:
                def send():
                    return _call_sdk(function_name,
                                     lambda: invoke(agent, function_name, function_args, *args, **kwargs),
                                     'registry')
                result = dispatch(agent, function_name, function_args, send)
                _check_result(before)
                return result
            finally:
                invocation.reset(token)
        except _BlockedInvocation as failure:
            return _blocked_response('invoke', function_name, failure)
    def guarded_resolve(agent, name):
        before = invocation.get()
        if before is None or execution_grant(name) != before:
            raise _BlockedInvocation(_CHANGED)
        execute = resolve_inline(agent, name)
        if execute is None:
            return None
        def guarded_inline(*args, **kwargs):
            if (before is None or execution_grant(name) != before or not arguments_permitted(
                    name,args[1] if len(args)>1 else kwargs.get('function_args',{}),before)):
                # Не возвращать строку в SDK: иначе он вызовет post hooks после отзыва.
                raise _BlockedInvocation(_CHANGED)
            tool_token = _tool_invocation.set(name)
            try:
                result = dispatch(agent, name, args[1] if len(args)>1 else kwargs.get('function_args', {}), lambda: execute(*args, **kwargs))
            finally:
                _tool_invocation.reset(tool_token)
            _check_result(before)
            return result
        return guarded_inline
    inline_tool_executors.resolve_invoke_tool_executor = guarded_resolve
    # Не превращать неизвестный/запрещённый guest вызов в похожую разрешённую операцию.
    agent_runtime_helpers.repair_tool_call = lambda agent, name: None if guest_mode() else repair(agent, name)
    guarded_common.__wrapped__ = common
    guarded_invoke.__wrapped__ = invoke
    tool_executor._dispatch_authorized_once = guarded_common
    agent_runtime_helpers.invoke_tool = guarded_invoke


def install(*, cold_start=False):
    """Закрепить гостевой startup и общий guard registry до обнаружения инструментов."""
    global _installed, _guest, _role, _suspended, _startup_state, _managed_stt
    state = bootstrap_state()
    if _installed:
        if state.get('role') != _role:
            raise PermissionError('Runtime role changed')
        _startup_state = state
        return _managed_stt
    _startup_state = state
    if state.get('role') not in ('creator','admin','user','guest'):
        raise PermissionError('Доступ не подтверждён')
    _role = state['role']
    _guest = _role == 'guest'
    _suspended = _guest or state.get('backgroundsSuspended') is True
    install_worker_watchdog()
    identity_worker = os.environ.get('BRAI_IDENTITY_MODE') == 'worker'
    if identity_worker:
        _managed_stt = install_managed_stt(Path('/opt/brai-profile/profile-config.json'))
        if not _guest:
            from . import watcher_preferences
            try:
                watcher_preferences.initialize()
            except (OSError, UnicodeError):
                # Повреждение личной инструкции блокирует уведомления, но не обычный чат.
                import logging
                logging.getLogger(__name__).error('WATCHER_PREFERENCES_UNAVAILABLE')
    if _guest or state.get('staged') is True or project_isolation():
        product = Path(__file__).resolve().parents[1]
        restrict_exclusive_plugins(product)
        import hermes_cli.config as config
        accepted = chat_defaults(protected_config('/opt/brai-profile/profile-config.json'))
        # AIDEV-NOTE: Не читаем прежний личный config: он мог сохранить hooks, MCP и исполняемые плагины.
        protect_config_readers(config, accepted)
        # Gateway turn/startup readers имеют отдельные raw YAML/legacy пути.
        from hermes_cli import config_effective
        from gateway import config_loader
        original_effective = config_effective.load_user_config_effective
        original_yaml = config_loader.read_yaml_layers
        original_legacy = config_loader.load_legacy_gateway_json
        config_effective.load_user_config_effective = lambda *args, **kwargs: (
            original_effective(*args, **kwargs) if personal_code_enabled() else deepcopy(accepted))
        config_loader.read_yaml_layers = lambda *args, **kwargs: (
            original_yaml(*args, **kwargs) if personal_code_enabled() else deepcopy(accepted))
        config_loader.load_legacy_gateway_json = lambda *args, **kwargs: (
            original_legacy(*args, **kwargs) if personal_code_enabled() else {})
        import sys
        tools_config = sys.modules.get('hermes_cli.tools_config')
        if tools_config is not None:
            tools_config.load_config = config.load_config
        import hermes_cli.plugins as plugins
        from hermes_cli.plugins_discovery import scan_directory
        product = Path(__file__).resolve().parents[1]
        bundled = plugins.get_bundled_plugins_dir()
        original_manifests, original_entrypoints = plugins.PluginManager._collect_directory_manifests, plugins.PluginManager._scan_entry_points
        def manifests(self):
            if personal_code_enabled():
                return original_manifests(self)
            return (scan_directory(product / 'extensions/plugins', 'bundled')
                    + scan_directory(product, 'bundled')
                    + scan_directory(bundled, 'bundled', skip_names={
                        'memory','context_engine','model-providers','cron_providers','computer_use'}))
        plugins.PluginManager._collect_directory_manifests = manifests
        plugins.PluginManager._scan_entry_points = lambda self: original_entrypoints(self) if personal_code_enabled() else []
    if project_isolation():
        install_project_worker_policy()
    if identity_worker:
        pin_telegram_plugin()
    if _guest:
        # Config/provider discovery уже закреплены до импорта браузера и producer-модулей.
        from .guest_browser import install as install_browser
        install_browser()
    from tools.registry import ToolRegistry
    definitions, dispatch = ToolRegistry.get_definitions, ToolRegistry.dispatch
    def guarded_definitions(self, tool_names, quiet=False):
        rows = definitions(self, {name for name in tool_names if catalog_permitted(name)}, quiet=quiet)
        if guest_mode():
            from .guest_tools import definitions as guest_definitions
            return guest_definitions(rows)
        if project_isolation():
            from .project_execution_product import HINT
            rows = deepcopy(rows)
            for row in rows:
                definition = row.get('function', row) if isinstance(row, dict) else {}
                name = definition.get('name')
                parameters = definition.get('parameters', {})
                if name == 'terminal':
                    definition['description'] = HINT
                    parameters['properties'] = {key:value for key,value in parameters.get('properties', {}).items()
                                                if key in ('command','timeout','workdir','background','notify_on_complete')}
                elif name == 'process_manage':
                    action = parameters.get('properties', {}).get('action', {})
                    action['enum'] = ['list','poll','log','wait','kill']
        return rows
    def guarded_dispatch(self, name, args, **kwargs):
        try:
            before = _authorize(name, args)
            token = _tool_invocation.set(name)
            try:
                result = project_terminal(name, args, lambda: dispatch(self,name,args,**kwargs), kwargs.get('task_id'))
            finally:
                _tool_invocation.reset(token)
            _check_result(before)
            return result
        except _BlockedInvocation as failure:
            return _blocked_response('registry', name, failure)
    ToolRegistry.get_definitions, ToolRegistry.dispatch = guarded_definitions, guarded_dispatch
    install_executor_guard()
    if _guest:
        import brai_files
        from .guest_generation import install as install_generation, trusted_silero
        install_generation(role=lambda: _role, allowed=lambda name: current_tool() == name,
            operation=lambda: brai_files.operation_for({}), broker_call=broker_call,
            resolve_artifact=brai_files.resolve_artifact, title=brai_files.current_generated_title,
            trusted_tts=trusted_silero('/opt/brai-profile/runtime'))

    _installed = True
    if _suspended or state.get('staged') is True or cold_start:
        from gateway.run import GatewayRunner
        recovery = GatewayRunner._start_recover_previous_run
        finish = GatewayRunner._start_finish_wiring
        watchers = GatewayRunner._start_spawn_background_watchers
        def defer(runner, callback, *args):
            pending = getattr(runner, '_brai_deferred_startup', None)
            if pending is None:
                pending = runner._brai_deferred_startup = []
            pending.append((callback, args))
        async def prepared_recovery(self):
            if not _suspended and active_configuration() and not getattr(self, '_brai_release_cold', False):
                return await recovery(self)
            # Только trusted discovery нужен admission health/human bridge.
            from hermes_cli.plugins import get_plugin_manager
            get_plugin_manager().discover_and_load()
            if not _suspended:
                defer(self, recovery)
        async def prepared_finish(self, connected_count):
            if not _suspended and active_configuration() and not getattr(self, '_brai_release_cold', False):
                return await finish(self, connected_count)
            self._startup_restore_in_progress = False
            if not _suspended:
                defer(self, finish, connected_count)
        def prepared_watchers(self):
            if not _suspended and active_configuration() and not getattr(self, '_brai_release_cold', False):
                return watchers(self)
            if _suspended:
                self._spawn_reconnect_watcher()
            else:
                defer(self, watchers)
        GatewayRunner._start_recover_previous_run = prepared_recovery
        GatewayRunner._start_finish_wiring = prepared_finish
        GatewayRunner._start_spawn_background_watchers = prepared_watchers
    return _managed_stt


def prepared_principal():
    """Ожидаемая личность, чьи trusted assets прошли bootstrap этого процесса."""
    return {'role': _role, 'generation': (_startup_state or {}).get('generation')}


def started_in_provisioning():
    """Отличить старт подготовки профиля от перезапуска действующего worker."""
    return (_startup_state or {}).get('staged') is True


def has_deferred_startup(runner):
    """Health готовит каталог; исполнение старых работ отдельно ждёт Auth active."""
    return bool(getattr(runner, '_brai_deferred_startup', ()))


async def activate_deferred_startup(runner, adapter, check, *, release_open=None):
    """Однократно вернуть ordinary user startup после fresh active generation."""
    from hermes_cli.plugins import get_plugin_manager
    import inspect
    import sys
    await check()
    pending = getattr(runner, '_brai_deferred_startup', [])
    if not pending:
        return
    runner._brai_deferred_startup = []
    manager = get_plugin_manager()
    # Sync import не оставляет неотменяемый discovery thread после stop_runtime.
    manager.discover_and_load(force=True)
    await check()
    runner._subscribe_plugin_rewire(manager)
    runner._rewire_plugin_handlers()
    human = sys.modules.get('_brai_identity_human')
    attach = getattr(human, 'attach', None)
    if not callable(attach):
        raise PermissionError('Worker human plugin unavailable')
    await attach(adapter)
    await check()
    async def restore():
        if release_open is not None:
            await release_open.wait()
        await check()
        runner._startup_restore_in_progress = True
        try:
            for callback, args in pending:
                await check()
                result = callback(runner, *args)
                if inspect.isawaitable(result):
                    await result
                await check()
        finally:
            runner._startup_restore_in_progress = False

    if release_open is not None:
        # Auth and attachment are settled; source recovery remains held and durable.
        import asyncio
        return asyncio.create_task(restore())
    await restore()



def revalidate_startup():
    """Закрыть восстановление, если роль/поколение изменились во время plugin discovery."""
    if bootstrap_state() != _startup_state:
        raise PermissionError('Runtime preparation changed')


def catalog_permitted(name):
    """Разрешить только discovery подготовленного каталога; это не grant исполнения."""
    try:
        if broker_call('native.catalog', native_params(name, catalog=True)).get('allowed') is not True:
            return False
        if name != 'web_extract':
            return True
        # AIDEV-NOTE: Общую проверку SDK проходит и codex-cli с одним поиском.
        # Для чтения страниц повторяем выбор провайдера из web_extract_tool.
        from tools import web_tools
        web_tools._ensure_web_plugins_loaded()
        provider, error = web_tools._resolve_extract_provider(web_tools._get_extract_backend())
        return error is None and provider is not None and web_tools._provider_is_ready(provider)
    except Exception:
        return False


def active_configuration():
    """Личный конфиг user/admin читается только после подтверждённого применения."""
    if _guest or _suspended:
        return False
    try:
        return principal().get('role') == _role
    except Exception:
        return False


def scheduler_permitted():
    """Не запускать задания до active и при отказе Auth; гостю они закрыты."""
    try:
        return principal().get('role') in ('creator', 'admin', 'user')
    except Exception:
        return False


def staging_mode():
    """Не читать прежний dotenv во время подтверждаемой подготовки."""
    return _guest or not personal_code_enabled()
