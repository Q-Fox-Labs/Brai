# ABOUTME: Вызывает локальный Timeline и Дневник из удостоверенного личного хода Hermes.
# ABOUTME: Endpoint и bearer читает корневой broker, аргументы агента содержат только данные инструмента.
"""Персональный маршрут инструментов дат и первоисточников."""
from http.client import HTTPConnection
import json
from urllib.parse import urlsplit

TIMELINE = frozenset(('timeline_turn', 'timeline_record', 'timeline_get', 'timeline_search', 'timeline_search_time'))
DIARY = frozenset(('diary_get', 'diary_list', 'diary_create_text'))
PERSONAL = TIMELINE | DIARY


def binding(config, read, profile):
    """Выбрать настроенную личность по актуальному ответу Auth."""
    path = config.get('timelineConfigPath')
    if not path or profile.get('role') not in ('user', 'admin', 'creator'):
        return None
    cfg = read(path)
    return next((b for b in cfg['bindings'] if b['owner'] == profile['userId']
                 and b['profile'] == profile['profileId']), None)


def call(b, name, args, context, maximum):
    """Послать MCP-запрос на фиксированный loopback без переадресации и токена в результате."""
    if name not in PERSONAL:
        raise ValueError('Unknown personal tool')
    endpoint = b['timeline' if name in TIMELINE else 'diary']
    url = urlsplit(endpoint['url'])
    if (url.scheme != 'http' or url.hostname not in ('127.0.0.1', '::1') or url.path != '/mcp'
            or url.username or url.password or url.query or url.fragment):
        raise PermissionError('Unsafe personal endpoint')
    request = {'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
               'params': {'name': name, 'arguments': args, '_meta': {'brai_timeline': context}}}
    conn = HTTPConnection(url.hostname, url.port, timeout=120)
    try:
        conn.request('POST', url.path, json.dumps(request).encode(), {'Content-Type': 'application/json',
                     'Accept': 'application/json, text/event-stream', 'Authorization': 'Bearer ' + endpoint['token']})
        response = conn.getresponse()
        if response.status != 200:
            raise ConnectionError('Personal service unavailable')
        body = response.read(maximum + 1)
        if len(body) > maximum:
            raise ValueError('Personal response too large')
        msg = json.loads(body)
        if msg.get('id') != 1 or not isinstance(msg.get('result', {}).get('content'), list):
            raise ValueError('Invalid personal response')
        return msg['result']
    finally:
        conn.close()
