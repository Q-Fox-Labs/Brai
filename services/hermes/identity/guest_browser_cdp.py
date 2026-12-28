# ABOUTME: Реализует закрытый набор гостевых действий через соединение Hermes с личным Chromium.
# ABOUTME: Метод CDP, адрес браузера, выражения и пути к файлам не принимаются от модели.
"""Гостевой браузер Hermes 1. Сетевые переходы дополнительно ограничивает Root egress."""
import base64
from functools import partial
from http.client import HTTPConnection
import io
import json
import re
from threading import RLock
from urllib.parse import urlsplit
from weakref import WeakKeyDictionary

from .guest_browser import CDP_URL, public_url
from .guest_tools import FIELDS, KEYS, validate

ACTIONS = {
    'browser_navigate': 'Открыть публичную веб-страницу по адресу URL.',
    'browser_snapshot': 'Прочитать страницу и получить ссылки e1, e2… для действий.',
    'browser_click': 'Нажать элемент по ссылке из последнего снимка.',
    'browser_type': 'Заменить содержимое поля из последнего снимка указанным текстом.',
    'browser_scroll': 'Прокрутить страницу вверх или вниз.',
    'browser_back': 'Вернуться к предыдущей публичной странице.',
    'browser_press': 'Нажать клавишу.',
    'browser_get_images': 'Получить адреса и описания изображений страницы.',
    'browser_vision': 'Сделать снимок страницы и ответить на вопрос о нём.',
    'browser_dialog': 'Ответить на открытое диалоговое окно страницы.',
}
_ENUMS = {'direction': ['up', 'down'], 'key': sorted(KEYS), 'action': ['accept', 'dismiss']}
_ROLES = {'button', 'checkbox', 'combobox', 'link', 'menuitem', 'option', 'radio',
          'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox', 'treeitem'}
_LOCK = RLock()
_SNAPSHOTS = WeakKeyDictionary()


def _endpoint():
    # Не следовать редиректам, прокси или адресу другого браузера из ответа.
    address = urlsplit(CDP_URL)
    conn = HTTPConnection(address.hostname, address.port)
    try:
        conn.request('GET', '/json/version')
        response = conn.getresponse()
        if response.status != 200:
            raise PermissionError
        endpoint = json.load(response)['webSocketDebuggerUrl']
        if not re.fullmatch(r'ws://' + re.escape(address.netloc) + r'/devtools/browser/[a-fA-F0-9-]+', endpoint):
            raise PermissionError
        return endpoint
    finally:
        conn.close()


def _session(key):
    """Привязать подключение к обычной очистке задачи, включая таймер бездействия."""
    from browser import session, session_lifecycle
    from browser.supervisor import SUPERVISOR_REGISTRY

    if session.is_local_sidecar_key(key):
        raise PermissionError
    info = session.get_session_info(key)
    if info.get('features') != {'cdp_override': True}:
        raise PermissionError
    owner = SUPERVISOR_REGISTRY.get(key)
    if owner is None or owner.cdp_url != info['cdp_url'] or owner.cdp_url != _endpoint():
        session_lifecycle.cleanup_single_session(key)
        raise PermissionError
    return owner, SUPERVISOR_REGISTRY.capture(key)


def _public_page(call):
    frame = call('Page.getFrameTree')['frameTree']['frame']
    if not public_url(frame['url']):
        raise PermissionError
    return frame['loaderId']


def _field_descendants(nodes):
    # Chrome повторяет value в именах дочерних StaticText и InlineTextBox.
    # Между полем и текстом бывают игнорируемые узлы. Порядок обхода CDP не важен.
    children, fields = {}, []
    for node in nodes:
        key = node.get('nodeId')
        if key is None:
            continue
        if 'parentId' in node:
            children.setdefault(node['parentId'], set()).add(key)
        children.setdefault(key, set()).update(node.get('childIds', ()))
        role = node.get('role', {}).get('value')
        if role in ('textbox', 'searchbox', 'spinbutton') or any(
                prop['name'] == 'editable' for prop in node.get('properties', ())):
            fields.append(key)

    hidden = set()
    while fields:
        for child in children.get(fields.pop(), ()):
            if child not in hidden:
                hidden.add(child)
                fields.append(child)
    return hidden


def _snapshot(call, full):
    rows, refs = [], {}
    nodes = call('Accessibility.getFullAXTree')['nodes']
    hidden = _field_descendants(nodes)
    for node in nodes:
        if node.get('ignored') or node.get('nodeId') in hidden:
            continue
        role = node.get('role', {}).get('value')
        name = node.get('name', {}).get('value', '')
        row = {'role': role, 'name': name}
        if role in _ROLES and node.get('backendDOMNodeId'):
            ref = 'e' + str(len(refs) + 1)
            refs[ref] = (node['backendDOMNodeId'], role)
            row['ref'] = ref
        elif not full and (not name or role == 'InlineTextBox'):
            continue
        rows.append(row)
    return rows, refs


def _annotate(raw, refs, call):
    from PIL import Image, ImageDraw
    with Image.open(io.BytesIO(raw)) as image:
        draw = ImageDraw.Draw(image)
        for ref, (node, _) in refs.items():
            try:
                x, y = call('DOM.getBoxModel', backendNodeId=node)['model']['border'][:2]
            except RuntimeError:
                continue  # Элемент уже исчез или не виден.
            draw.rectangle(draw.textbbox((x, y), ref), fill='black')
            draw.text((x, y), ref, fill='white')
        out = io.BytesIO()
        image.save(out, format='PNG')
        return out.getvalue()


def _press(call, key):
    codes = {'Backspace': 8, 'Tab': 9, 'Enter': 13, 'Escape': 27, 'Space': 32,
             'PageUp': 33, 'PageDown': 34, 'End': 35, 'Home': 36, 'ArrowLeft': 37,
             'ArrowUp': 38, 'ArrowRight': 39, 'ArrowDown': 40, 'Delete': 46}
    for phase in ('keyDown', 'keyUp'):
        call('Input.dispatchKeyEvent', type=phase, key=' ' if key == 'Space' else key,
             code=key, windowsVirtualKeyCode=codes[key])


def _perform(supervisor, handle, name, args):
    if not handle.page_session_id or handle.cdp_url != supervisor.cdp_url:
        raise PermissionError

    def call(method, **params):
        return handle.call(method, params, session_id=handle.page_session_id)['result']

    if name == 'browser_dialog':
        reply = supervisor.respond_to_dialog(**args)
        if not reply.get('ok'):
            raise PermissionError
        return {'action': args['action']}
    if name == 'browser_navigate':
        _SNAPSHOTS.pop(supervisor, None)
        reply = call('Page.navigate', url=args['url'])
        if reply.get('errorText') or reply.get('isDownload'):
            raise PermissionError
        return {'url': args['url']}
    if name == 'browser_back':
        history = call('Page.getNavigationHistory')
        if history['currentIndex'] <= 0:
            raise PermissionError
        previous = history['entries'][history['currentIndex'] - 1]
        if not public_url(previous['url']):
            raise PermissionError
        _SNAPSHOTS.pop(supervisor, None)
        call('Page.navigateToHistoryEntry', entryId=previous['id'])
        return {'url': previous['url']}
    pending = supervisor.snapshot().pending_dialogs
    if pending:
        return {'pending_dialogs': [item.to_dict() for item in pending]}
    document = _public_page(call)
    if name == 'browser_snapshot':
        rows, refs = _snapshot(call, args.get('full', False))
        _SNAPSHOTS[supervisor] = (handle.page_session_id, document, refs)
        return {'snapshot': rows}
    if name == 'browser_vision':
        raw = base64.b64decode(call('Page.captureScreenshot', format='png')['data'], validate=True)
        if document != _public_page(call):
            raise PermissionError
        if args.get('annotate'):
            session, loader, refs = _SNAPSHOTS.get(supervisor, (None, None, {}))
            if (session, loader) == (handle.page_session_id, document):
                return _annotate(raw, refs, call)
        return raw
    if name in ('browser_click', 'browser_type'):
        session, loader, refs = _SNAPSHOTS[supervisor]
        if session != handle.page_session_id or loader != document:
            raise PermissionError
        node, role = refs[args['ref'].removeprefix('@')]
        if name == 'browser_click':
            call('DOM.scrollIntoViewIfNeeded', backendNodeId=node)
            quad = call('DOM.getBoxModel', backendNodeId=node)['model']['content']
            x, y = sum(quad[::2]) / 4, sum(quad[1::2]) / 4
            for phase in ('mousePressed', 'mouseReleased'):
                call('Input.dispatchMouseEvent', type=phase, x=x, y=y, button='left', clickCount=1)
        else:
            if role not in ('textbox', 'searchbox', 'combobox', 'spinbutton'):
                raise PermissionError
            call('DOM.focus', backendNodeId=node)
            call('Input.dispatchKeyEvent', type='rawKeyDown', key='a', modifiers=2, commands=['selectAll'])
            call('Input.dispatchKeyEvent', type='keyUp', key='a', modifiers=2)
            if args['text']:
                call('Input.insertText', text=args['text'])
            else:
                _press(call, 'Backspace')
    elif name == 'browser_scroll':
        _press(call, 'PageUp' if args['direction'] == 'up' else 'PageDown')
    elif name == 'browser_press':
        _press(call, args['key'])
    elif name == 'browser_get_images':
        # Только фиксированное выражение, без интерполяции аргументов или текста страницы.
        reply = call('Runtime.evaluate', returnByValue=True, expression=(
            'Array.from(document.images, i => ({src:i.currentSrc||i.src,alt:i.alt,'
            'width:i.naturalWidth,height:i.naturalHeight}))'))
        images = [i for i in reply['result']['value'] if public_url(i['src'])]
        return {'images': images, 'count': len(images)}
    else:
        raise PermissionError
    return {}


def _vision(path, question, task_id):
    """Сохранить путь брокера при обоих штатных способах анализа изображения."""
    from tools.context import run_async
    from tools.vision_tools import _handle_vision_analyze
    from agent.redact import redact_sensitive_text

    result = run_async(_handle_vision_analyze({'image_url': str(path), 'question': question}, task_id=task_id))
    if isinstance(result, dict) and result.get('_multimodal'):
        result.setdefault('meta', {})['screenshot_path'] = str(path)
        result['text_summary'] = f"{result.get('text_summary', '')} Снимок экрана: {path}".strip()
        return result
    response = json.loads(result) if isinstance(result, str) else result
    if response.get('success') is True and isinstance(response.get('analysis'), str):
        return {'success': True, 'analysis': redact_sensitive_text(response['analysis'], force=True),
                'screenshot_path': str(path)}
    return {'success': False, 'error': 'Снимок сохранён, но анализ не завершён.', 'screenshot_path': str(path)}


def _dispatch(name, allowed, save, args, *, task_id=None, **kwargs):
    from agent.redact import redact_sensitive_text
    try:
        if name not in ACTIONS or not allowed(name) or not validate(name, args):
            raise PermissionError
        key = task_id or 'default'
        with _LOCK:
            owner, handle = _session(key)
            result = _perform(owner, handle, name, args)
        if isinstance(result, bytes):
            result = _vision(save(result), args['question'], key)
            if result.get('_multimodal'):
                return result
        return redact_sensitive_text(json.dumps({'success': True, **result}, ensure_ascii=False), force=True)
    except Exception:
        return json.dumps({'success': False, 'error': 'Не удалось выполнить действие в гостевом браузере.'},
                          ensure_ascii=False)


def install(allowed, save):
    """Зарегистрировать только действия гостя в отдельном процессе его профиля."""
    from browser import session_cdp
    from tools import browser_dialog_tool  # Сначала регистрируется штатный обработчик Hermes.
    from tools.registry import registry
    # Применяется ко всему гостевому worker. Ошибка адреса исключает запуск запасного браузера.
    session_cdp.get_cdp_override = _endpoint
    for name, description in ACTIONS.items():
        required, optional = FIELDS[name]
        fields = {}
        for field in sorted(required | optional):
            fields[field] = {'type': 'boolean' if field in ('annotate', 'full') else 'string'}
            if field in _ENUMS:
                fields[field]['enum'] = _ENUMS[field]
        schema = {'name': name, 'description': description, 'parameters': {
            'type': 'object', 'properties': fields, 'required': sorted(required), 'additionalProperties': False}}
        registry.register(name=name, toolset='browser', schema=schema,
                          handler=partial(_dispatch, name, allowed, save), override=name == 'browser_dialog')
