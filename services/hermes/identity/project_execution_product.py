# ABOUTME: Вызывает программы поставляемых навыков без shell под идентичностью Hermes.
# ABOUTME: Собственный код пользователя отправляется только через брокер личных проектов.
import selectors
import subprocess
import time
import json
import os
from pathlib import Path
import shlex
import signal
import sys

ROOT = Path('/opt/brai-profile/instructions/skill-scripts')
SCRIPTS = frozenset((
    'media/youtube-content/scripts/video_workflow.py',
    'media/youtube-content/scripts/fetch_transcript.py',
    'office/spreadsheets/scripts/xlsx.py',
    'note-taking/memos-memory/scripts/memos_client.py',
))
HINT = ('Для своего кода, сборки и исполняемого навыка используйте personal_project с именем '
        'проекта, argv и requestId. В текущем профиле доступны установленные программы навыков.')


def _gif_arguments(args):
    """Привязать настройку к владельцу Telegram. Указание движка доступно только вне worker."""
    from gateway.session_context import bound_session_env
    owner = os.environ.get('BRAI_IDENTITY_TELEGRAM_ID', '')
    # В ходе с сообщениями разных авторов остаётся владелец, но нет единственного отправителя.
    if (not owner.isascii() or not owner.isdecimal() or int(owner) <= 0 or
            bound_session_env('HERMES_SESSION_PLATFORM') != 'telegram' or
            bound_session_env('HERMES_SESSION_USER_ID') != owner or
            bound_session_env('HERMES_SESSION_ACTOR_ID') != owner):
        raise ValueError('Не удалось подтвердить собеседника Telegram для GIF.')
    scope = 'telegram:user:' + owner
    if len(args) not in (3, 5) or args[0] not in ('status', 'rare', 'off', 'once', 'auto'):
        raise ValueError('Проверьте команду GIF и укажите --scope current.')
    generate = args[0] in ('once', 'auto')
    options = dict(zip(args[1::2], args[2::2]))
    if (len(args) != (5 if generate else 3) or options.get('--scope') not in ('current', scope)
            or (generate and '--prompt' not in options)):
        raise ValueError('Укажите --scope current и добавьте --prompt только для создания GIF.')
    result = [args[0], '--scope', scope]
    if generate:
        result.append('--prompt=' + options['--prompt'])
    return result


def product_command(args):
    if not isinstance(args, dict) or set(args) - {'command', 'workdir', 'timeout', 'background', 'notify_on_complete'}:
        raise ValueError(HINT)
    argv = shlex.split(args.get('command') or '')
    # Existing media skill documentation spells out this invocation in full.
    legacy = ['HERMES_HOME=${HERMES_HOME:-$HOME}', 'BRAI_IDENTITY_BROKER=/run/brai-profile/control.sock',
              'PYTHONPATH=/opt/brai-profile/runtime/services/hermes', '/opt/brai-profile/python/bin/python3',
              '-s', '-P', '-B', '-m', 'identity.transcribe']
    if argv[:len(legacy)] == legacy:
        argv = ['python3', '-m', 'identity.transcribe', *argv[len(legacy):]]
    if argv[:3] in (['python', '-m', 'identity.transcribe'], ['python3', '-m', 'identity.transcribe']):
        entry = ("import runpy,sys;sys.path.insert(0,'/opt/brai-profile/runtime/services/hermes');"
                 "runpy.run_module('identity.transcribe',run_name='__main__')")
        return [sys.executable, '-I', '-B', '-c', entry, *argv[3:]]
    if (len(argv) < 2 or argv[0] not in ('python', 'python3', '/usr/bin/python3', '/opt/brai-profile/python/bin/python3')
            or any('\x00' in value for value in argv)):
        raise ValueError(HINT)
    path = argv[1]
    for prefix in ('${HERMESCUSTOM_ROOT}/', '$HERMESCUSTOM_ROOT/'):
        if path.startswith(prefix):
            path = str(ROOT.parent) + '/' + path.removeprefix(prefix)
            break
    options = argv[2:]
    if path == str(ROOT.parent / 'scripts/context_gif.py'):
        options = _gif_arguments(options)
    elif (path != str(ROOT.parent / 'scripts/instagram_content.py') and
          path not in {str(ROOT / filename) for filename in SCRIPTS}):
        raise ValueError(HINT)
    return [sys.executable, '-I', '-B', path, *options]


def _environment():
    env = {key: value for key, value in os.environ.items() if key in {
        'HOME', 'HERMES_HOME', 'BRAI_IDENTITY_USER_ID', 'BRAI_IDENTITY_TELEGRAM_ID',
        'HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy'}}
    env.update(PATH='/usr/bin:/bin', LANG='C.UTF-8', BRAI_IDENTITY_MODE='worker',
               BRAI_IDENTITY_BROKER='/run/brai-profile/control.sock')
    return env


def terminal_settings():
    from tools import terminal_tool
    return terminal_tool._get_env_config()['timeout'], terminal_tool.FOREGROUND_MAX_TIMEOUT


def session_key(task_id):
    from tools.approval import get_current_session_key
    return get_current_session_key(default='') or task_id or ''


def tracked_process(args, send, task_id):
    from tools.process_registry import process_registry
    if not isinstance(args, dict):
        return json.dumps({'error':HINT}, ensure_ascii=False)
    action = args.get('action')
    key = session_key(task_id)
    def owned(sid):
        session = process_registry.get(sid)
        return (session is not None and session.id == sid and session.session_key == key
                and getattr(session, '_brai_product_skill', False))
    if action == 'list':
        rows = process_registry.list_sessions(session_key=key)
        return json.dumps({'processes':[row for row in rows if owned(row.get('session_id'))]}, ensure_ascii=False)
    sid = args.get('session_id')
    if action not in ('poll','wait','log','kill') or not isinstance(sid, str) or not owned(sid):
        return json.dumps({'error':'Выберите идентификатор процесса программы навыка из этого разговора.'}, ensure_ascii=False)
    return send()


def _background(argv, directory, task_id, notify):
    from gateway.session_context import get_session_env
    from tools.process_registry import process_registry
    from tools.terminal_tool_background import _stamp_gateway_routing, _register_completion_watcher
    key = session_key(task_id)
    # AIDEV-NOTE: Hermes читает поток через stdout.buffer.read1 и декодирует UTF-8
    # по частям. Без текстовой обёртки в журнал попадают bytes вместо строк.
    child = subprocess.Popen(argv, cwd=directory, env=_environment(), start_new_session=True,
                             stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                             encoding='utf-8', errors='replace')
    try:
        session = process_registry.adopt_local(child, command='Brai product skill', cwd=str(directory),
            task_id=task_id or '', owner_task_id=task_id or '', session_key=key, notify_on_complete=notify)
        session._brai_product_skill = True
        _stamp_gateway_routing(session, get_session_env)
        if notify and session.watcher_platform:
            _register_completion_watcher(process_registry, session, key)
        return {'status':'running','session_id':session.id,'notify_on_complete':bool(notify and session.watcher_platform)}
    except BaseException:
        if child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        child.wait()
        raise


def _execute(argv, workdir, timeout):
    from .ipc import MAX_FRAME
    deadline = time.monotonic() + timeout
    output, truncated = bytearray(), False
    with subprocess.Popen(argv, cwd=workdir, env=_environment(), start_new_session=True, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as child, selectors.DefaultSelector() as reader:
        reader.register(child.stdout, selectors.EVENT_READ)
        try:
            while True:
                if not reader.select(max(0, deadline - time.monotonic())) or time.monotonic() > deadline:
                    raise TimeoutError('Истекло время программы навыка.')
                data = os.read(child.stdout.fileno(), 65536)
                if not data:
                    break
                room = MAX_FRAME // 16 - len(output)
                output.extend(data[:room])
                truncated |= len(data) > room
            code = child.wait(timeout=max(0, deadline - time.monotonic()))
        finally:
            if child.poll() is None:
                try:
                    os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
    return {'output':output.decode('utf-8', 'replace'), 'exit_code':code, 'truncated':truncated}


def execute(args, task_id=None):
    try:
        argv = product_command(args)
        workspace = Path(os.environ['HERMES_HOME']) / 'workspace'
        directory = workspace / (args.get('workdir') or '.')
        if not workspace.is_absolute() or directory.resolve() != directory or not directory.is_relative_to(workspace):
            raise ValueError('Выберите каталог внутри workspace текущего профиля.')
        default_timeout, foreground_limit = terminal_settings()
        timeout = args.get('timeout') or default_timeout
        if type(timeout) is not int or timeout <= 0:
            raise ValueError('Задайте положительное время ожидания в секундах.')
        promoted = args.get('timeout') is not None and timeout > foreground_limit
        if args.get('background') or promoted:
            result = _background(argv, directory, task_id, bool(args.get('notify_on_complete') or promoted))
        else:
            result = _execute(argv, directory, timeout)
    except (OSError, ValueError, TypeError, subprocess.TimeoutExpired) as error:
        result = {'error': str(error) or 'Не удалось завершить программу навыка.'}
    return json.dumps(result, ensure_ascii=False)
