# ABOUTME: Доставляет и проверяет записи памяти через ограниченный API MemOS.
# ABOUTME: Длинные сообщения сохраняются частями без потери исходного диалога.
"""MemOS product API; all reads and writes explicitly select one configured cube."""

import hashlib
from contextlib import contextmanager
from contextvars import ContextVar, copy_context
import http.client
import json
import re
import socket
import time
import urllib.error
import urllib.parse
import urllib.request


MAX_MEMORY_PART_BYTES = 768
# Reuse the gateway's single-result budget when estimating a repeated source.
VERIFY_WINDOW_BYTES = 128 * 1024 * 1024


class MemOSError(RuntimeError):
    """Ошибка доставки; только структурированный HTTP/API status задаёт постоянный отказ."""

    def __init__(self, message, *, status=None):
        super().__init__(message)
        self.status = status
        self.permanent = (type(status) is int and 400 <= status < 500
                          and status not in (408, 409, 425, 429))


# AIDEV-NOTE: Срок принадлежит одному поиску, а не общему экземпляру provider.
# Отдельная context copy передаёт тот же срок каждому параллельному пакету.
_RECALL_DEADLINE = ContextVar("memos_recall_deadline", default=None)


@contextmanager
def recall_budget(seconds):
    """Ограничить весь поиск одним сроком; вложенный вызов не продлевает его."""
    deadline = time.monotonic() + seconds
    previous = _RECALL_DEADLINE.get()
    token = _RECALL_DEADLINE.set(min(deadline, previous) if previous is not None else deadline)
    try:
        yield
        remaining_timeout(seconds)
    finally:
        _RECALL_DEADLINE.reset(token)


def remaining_timeout(cap):
    """Вернуть оставшиеся секунды до общего срока, не превышая лимит операции."""
    deadline = _RECALL_DEADLINE.get()
    remaining = min(float(cap), deadline - time.monotonic()) if deadline is not None else float(cap)
    if remaining <= 0:
        raise MemOSError("Memory search deadline exceeded")
    return remaining


def context_map(executor, function, items):
    """Передать срок поиска каждому worker, сохранив порядок и ошибки map."""
    work = [(copy_context(), item) for item in items]
    return executor.map(lambda pair: pair[0].run(function, pair[1]), work)


def memory_rows(response):
    data = response.get("data", {})
    if not isinstance(data, dict):
        raise MemOSError("MemOS returned an invalid memory result")
    rows = []
    for category in ("text_mem", "pref_mem", "tool_mem", "skill_mem"):
        for group in data.get(category, []) or []:
            rows.extend({**row, "_cube_id": group.get("cube_id")} for row in group.get("memories", []) or [])
    return rows


def business_private(row):
    info = (row.get('metadata') or {}).get('info') or {}
    return info.get('hermes_visibility') == 'business_private' or info.get('hermes_business_scope') is not None


def stored_text(value):
    """Снять только служебный префикс SimpleStruct, сохранив само содержимое."""
    return re.sub(r'^(?:user|assistant): \[[^\]\n]+\]:[ \t]*', '', str(value)).rstrip('\n')


def fact_fields(content):
    """Закрепить отдельный текст факта и его SHA-256; цитата хранится независимо."""
    return {'hermes_fact_text': content,
            'hermes_fact_sha256': hashlib.sha256(content.encode('utf-8')).hexdigest()}


def document_references(text):
    """Найти реальные файловые ссылки без угадывания темы документа."""
    paths = re.findall(
        r'''(?<![^\s<>"'`])[^\s<>"'`]+\.(?:pdf|docx?|odt|md|txt|html|xlsx?|csv)(?:\?[^\s<>"'`]*)?''',
        text, re.IGNORECASE)
    identifiers = re.findall(r'''(?:artifact:/{0,2}|\[artifactId=|"artifactId"\s*:\s*")([0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12})''', text)
    return list(dict.fromkeys([*paths, *('artifact:' + value.lower() for value in identifiers)]))


_RESUME = re.compile(
    r"^\[System note: The previous turn was interrupted by a gateway "
    r"(?:restart|shutdown|interruption); the gateway is now back online\. "
    r"Any restart/shutdown command in the history has already run — do NOT re-execute or verify it\. "
    r"(?:Review the conversation history and CONTINUE|No user is present on this non-interactive platform"
    r"|Address the user's NEW message).*?\](?:\n\n|\Z)", re.DOTALL)


def resume_text(text):
    """Отделить служебную оболочку Hermes от нового сообщения, если оно есть."""
    match = _RESUME.match(text)
    return text[match.end():] if match else text


def internal_dialogue(messages):
    """Распознать протокол фонового результата Hermes, а не слова о делегировании."""
    users = [m.get('content', '') for m in messages or [] if m.get('role') == 'user']
    return bool(users) and all(isinstance(text, str) and re.match(
        r'^(?:\[[^\]\n]+\]\s*)?\[ASYNC DELEGATION BATCH COMPLETE[^\n]*\]\s*'
        r'A background fan-out unit you dispatched earlier', text) for text in users)


def memory_text(row):
    """Прочитать факт без подмены источником и проверить новое каноническое поле."""
    info = (row.get('metadata') or {}).get('info') or {}
    if info.get('hermes_kind') != 'fact':
        return row.get('memory', '')
    text = info.get('hermes_fact_text')
    if text is None:
        return stored_text(row.get('memory', ''))
    if not isinstance(text, str) or fact_fields(text)['hermes_fact_sha256'] != info.get('hermes_fact_sha256'):
        raise MemOSError('Fact text checksum mismatch')
    expected = text
    if 'hermes_chunk_index' in info:
        parts = dialogue_parts([{'role': 'user', 'content': text}])
        index = info['hermes_chunk_index']
        if type(index) is not int or not 0 <= index < len(parts) or len(parts) != info.get('hermes_chunk_count'):
            raise MemOSError('Fact text part identity mismatch')
        expected = parts[index]['content']
    if stored_text(row.get('memory', '')) != expected.rstrip('\n'):
        raise MemOSError('Stored fact content differs from canonical text')
    return text


def public_memory(row):
    meta = row.get("metadata") or {}
    info = meta.get("info") or {}
    return {
        "id": row.get("id"), "content": memory_text(row),
        "document_refs": document_references(memory_text(row)),
        "document_metadata": row.get('_document_metadata', []),
        "session_id": meta.get("session_id"), "created_at": meta.get("created_at"),
        "source_date": row.get('_source_date'),
        "relevance": (1.0 if row.get('_relevance') == 'direct' else .5
                      if row.get('_relevance') == 'supporting' else meta.get("relativity")),
        "relevance_kind": row.get('_relevance'), "relevance_reason": row.get('_relevance_reason'),
        "author_id": info.get("hermes_author_id"),
        "author_name": info.get("hermes_author_name"),
        "kind": info.get("hermes_kind"),
        "logical_id": info.get("hermes_logical_id"),
        "cube_id": row.get("_cube_id"), "memberships": info.get("hermes_memberships", []),
        "subject_id": info.get("hermes_subject_id"), "projects": info.get("hermes_projects", []),
        "status": info.get("hermes_status"), "source_event": info.get("hermes_source_event"),
        "source_ids": info.get("hermes_source_ids", []), "source": info.get("hermes_source"),
        "deployment_phase": info.get("hermes_deployment_phase"), "memory_epoch": info.get("hermes_memory_epoch"),
        "classification": row.get("_classification", info.get("hermes_classification")),
    }


def dialogue_parts(messages, limit=MAX_MEMORY_PART_BYTES):
    """Разделить текст на части по UTF-8 без потери символов и порядка ролей."""
    parts = []
    for message in messages:
        text = message['content']
        start = 0
        size = 0
        for index, char in enumerate(text):
            width = len(char.encode('utf-8'))
            if size + width > limit:
                parts.append({**message, 'content': text[start:index]})
                start, size = index, 0
            size += width
        if start < len(text):
            parts.append({**message, 'content': text[start:]})
    return parts


class UnixHTTPConnection(http.client.HTTPConnection):
    """Подключить HTTP только к указанному Unix-сокету."""

    def __init__(self, host, *, socket_path, **kwargs):
        super().__init__(host, **kwargs)
        self.socket_path = socket_path

    def connect(self):
        """Открыть локальный сокет с установленным сроком ожидания."""
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.socket_path)


class UnixHTTPHandler(urllib.request.HTTPHandler):
    """Направить HTTP-запросы urllib через локальный Unix-сокет."""

    def __init__(self, socket_path):
        super().__init__()
        self.socket_path = socket_path

    def http_open(self, request):
        """Открыть запрос через заданный сокет без сетевого fallback."""
        return self.do_open(lambda host, **kwargs: UnixHTTPConnection(
            host, socket_path=self.socket_path, **kwargs), request)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """Запретить перенаправления локальных запросов в сеть."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        """Отклонить любой ответ перенаправления."""
        return None


class Client:
    def __init__(self, config):
        socket_path = config.get("socket_path")
        if socket_path == "":
            socket_path = None
        if socket_path is not None and (not isinstance(socket_path, str) or not socket_path.startswith("/") or "\x00" in socket_path):
            raise ValueError("MemOS socket path must be an absolute Unix socket path")
        self.unix_socket = socket_path is not None
        self.base_url = "http://localhost" if socket_path is not None else str(config["base_url"]).rstrip("/")
        parsed = urllib.parse.urlsplit(self.base_url)
        if (parsed.scheme != "http" or parsed.hostname not in ("localhost", "127.0.0.1", "::1")
                or parsed.username or parsed.password or parsed.query or parsed.fragment):
            raise ValueError("MemOS REST URL must be HTTP on loopback (this service has no authentication)")
        self.user_id = str(config["user_id"])
        self.cube_id = str(config["cube_id"])
        self._stream_version = None
        self._index_version = None
        self.timeout = float(config.get("request_timeout", 30))
        # A proxy configured for other providers must never see local memory traffic.
        handlers = [urllib.request.ProxyHandler({})]
        if socket_path is not None:
            handlers.extend((UnixHTTPHandler(socket_path), NoRedirect()))
        self.opener = urllib.request.build_opener(*handlers)

    def request(self, path, body=None, *, timeout=None, allow_missing=False, max_response_bytes=None):
        """Выполнить scoped API без повтора записи при потере ответа."""
        if (path == '/product/get_memory' and isinstance(body, dict)
                and not set(body) - {'mem_cube_id', 'user_id', 'filter', 'include_preference',
                                     'include_tool_memory', 'include_skill_memory'}
                and all(body.get(flag) is False for flag in
                        ('include_preference', 'include_tool_memory', 'include_skill_memory'))):
            return self._memory_read(body, timeout)
        return self._request_json(path, body, timeout=timeout, allow_missing=allow_missing, max_response_bytes=max_response_bytes)

    def _request_json(self, path, body=None, *, timeout=None, allow_missing=False, max_response_bytes=None):
        if max_response_bytes is not None and (type(max_response_bytes) is not int or not 1 <= max_response_bytes <= 1048576):
            raise ValueError('Invalid response byte limit')
        request = urllib.request.Request(
            self.base_url + path,
            data=None if body is None else json.dumps(body, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json", "Accept": "application/json"},
        )
        try:
            with self.opener.open(request, timeout=remaining_timeout(timeout or self.timeout)) as response:
                if max_response_bytes is None:
                    result = json.load(response)
                else:
                    raw = response.read(max_response_bytes + 1)
                    if len(raw) > max_response_bytes:
                        raise MemOSError('MemOS bounded response too large')
                    result = json.loads(raw.decode('utf-8', errors='strict'))
        except urllib.error.HTTPError as exc:
            exc.close()
            if allow_missing and exc.code == 404:
                return None
            raise MemOSError(f"MemOS {path}: HTTP {exc.code}", status=exc.code) from None
        except (urllib.error.URLError, TimeoutError, socket.timeout, OSError, http.client.HTTPException) as exc:
            raise MemOSError(f"MemOS {path}: connection failed ({type(exc).__name__})") from None
        except (ValueError, UnicodeError):
            raise MemOSError(f"MemOS {path}: invalid JSON response") from None
        if not isinstance(result, dict) or result.get("code", 200) != 200:
            code = result.get("code", "unknown") if isinstance(result, dict) else "invalid"
            raise MemOSError(f"MemOS {path}: API error {code}", status=code)
        return result

    def _memory_read(self, body, timeout):
        """Выбрать поток по явной версии; старый API сохраняет полную выдачу."""
        deadline = time.monotonic() + remaining_timeout(timeout or self.timeout)
        if self._stream_version is None:
            capabilities = self._request_json('/product/memory_capabilities', allow_missing=True, timeout=timeout)
            data = (capabilities or {}).get('data', {})
            if not isinstance(data, dict):
                raise MemOSError('MemOS memory capabilities are invalid')
            version = data.get('memory_stream')
            if version is not None and (type(version) is not int or version != 1):
                raise MemOSError('MemOS memory stream version is incompatible')
            self._stream_version = version or False
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise MemOSError('MemOS memory read timed out')
        if self._stream_version is False:
            if self.unix_socket:
                raise MemOSError('Secure MemOS memory stream unavailable')
            return self._request_json('/product/get_memory', body, timeout=remaining)
        rows = list(self.iter_memory(body, deadline, remaining=remaining))
        return {'code': 200, 'data': {'text_mem': [{'cube_id': body['mem_cube_id'], 'memories': rows}]}}

    def _open_memory_stream(self, request, deadline, remaining):
        """Дождаться свободного файла проверки в пределах исходного срока чтения."""
        while remaining > 0:
            try:
                return self.opener.open(request, timeout=remaining)
            except urllib.error.HTTPError as exc:
                # AIDEV-NOTE: Только локальный шлюз сообщает, что ещё не начал чтение.
                # После открытия потока повтор мог бы продублировать выданные записи.
                with exc:
                    if not self.unix_socket or exc.code != 503:
                        raise
                    try:
                        busy = json.load(exc) == {'error': 'SPOOL_BUSY'}
                    except ValueError:
                        busy = False
                    if not busy:
                        raise
            remaining = deadline - time.monotonic()
            if remaining > 0:
                time.sleep(min(0.05, remaining))
                remaining = deadline - time.monotonic()
        raise MemOSError('MemOS memory read timed out')

    def iter_memory(self, body, deadline, *, remaining=None):
        """Передать проверенные записи потока; полная проверка требует дочитать iterator."""
        if remaining is None:
            remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise MemOSError('MemOS memory read timed out')
        request = urllib.request.Request(
            self.base_url + '/product/get_memory_stream',
            data=json.dumps({key: body[key] for key in ('mem_cube_id', 'user_id', 'filter') if key in body},
                            ensure_ascii=False).encode('utf-8'),
            headers={'Content-Type': 'application/json', 'Accept': 'application/x-ndjson'},
        )
        count, ids = 0, set()
        header = ended = False
        try:
            with self._open_memory_stream(request, deadline, remaining) as response:
                if response.headers.get_content_type() != 'application/x-ndjson':
                    raise MemOSError('MemOS memory stream has invalid content type')
                for raw in self._stream_lines(response, deadline):
                    if ended:
                        raise MemOSError('MemOS memory stream is incomplete or invalid')
                    item = json.loads(raw)
                    if not isinstance(item, dict):
                        raise MemOSError('MemOS memory stream has invalid record')
                    if not header:
                        if item != {'type': 'header', 'version': 1,
                                    'cube_id': body['mem_cube_id'], 'user_id': body['user_id']}:
                            raise MemOSError('MemOS memory stream scope mismatch')
                        header = True
                    elif item.get('type') == 'memory' and set(item) == {'type', 'memory'}:
                        row = item['memory']
                        if (not isinstance(row, dict) or not isinstance(row.get('id'), str)
                                or row['id'] in ids or not isinstance(row.get('metadata'), dict)
                                or row['metadata'].get('user_id') != body['user_id']):
                            raise MemOSError('MemOS memory stream has invalid or foreign memory')
                        ids.add(row['id'])
                        count += 1
                        yield {**row, '_cube_id': body['mem_cube_id']}
                    elif item.get('type') == 'end' and set(item) == {'type', 'count'}:
                        if type(item['count']) is not int or item['count'] != count:
                            raise MemOSError('MemOS memory stream count mismatch')
                        ended = True
                    else:
                        raise MemOSError('MemOS memory stream has invalid record')
        except urllib.error.HTTPError as exc:
            exc.close()
            raise MemOSError(f'MemOS memory stream: HTTP {exc.code}', status=exc.code) from None
        except (urllib.error.URLError, TimeoutError, socket.timeout, OSError, http.client.HTTPException) as exc:
            raise MemOSError(f'MemOS memory stream: connection failed ({type(exc).__name__})') from None
        except (ValueError, UnicodeError):
            raise MemOSError('MemOS memory stream has invalid JSON') from None
        if not header or not ended:
            raise MemOSError('MemOS memory stream ended without complete trailer')

    @staticmethod
    def _stream_lines(response, deadline):
        """Читать ограниченные строки; проверять бюджет даже при медленной передаче."""
        pending = bytearray()
        while True:
            if time.monotonic() >= deadline:
                raise TimeoutError()
            chunk = response.read1(65536)
            if not chunk:
                if pending:
                    raise MemOSError('MemOS memory stream has an unfinished record')
                return
            pending.extend(chunk)
            while b'\n' in pending:
                end = pending.index(b'\n') + 1
                if end > 8388608:
                    raise MemOSError('MemOS memory stream record is too large')
                yield bytes(pending[:end])
                del pending[:end]
            if len(pending) > 8388608:
                raise MemOSError('MemOS memory stream record is too large')


    def indexed_search(self, query, *, cubes, scope, author_id, shared_infra=False,
                       project=None, goal='evidence'):
        """Вернуть все индексные совпадения; None означает только старый backend."""
        if self._index_version is None:
            capabilities = self.request('/product/memory_capabilities', allow_missing=True)
            data = (capabilities or {}).get('data', {})
            if not isinstance(data, dict):
                raise MemOSError('MemOS memory capabilities are invalid')
            version = data.get('recall_index')
            if version is not None and (type(version) is not int or version != 1):
                raise MemOSError('MemOS recall index version is incompatible')
            self._index_version = version or False
        if self._index_version is False:
            if self.unix_socket:
                raise MemOSError('Secure MemOS recall index unavailable')
            return None
        response = self.request('/product/recall_index', {
            'query': query, 'cubes': cubes, 'user_id': self.user_id, 'scope': scope,
            'author_id': author_id, 'shared_infra': shared_infra, 'project': project, 'goal': goal})
        data = response.get('data')
        if (not isinstance(data, dict) or type(data.get('version')) is not int or data['version'] != 1
                or data.get('complete') is not True or not isinstance(data.get('memories'), list)
                or any(type(data.get(key)) is not int or data[key] < 0
                       for key in ('physical_count', 'logical_count', 'matched_count'))
                or not len(data['memories']) == data['matched_count'] <= data['logical_count'] <= data['physical_count']):
            raise MemOSError('MemOS recall index result is incomplete or invalid')
        seen = set()
        for row in data['memories']:
            if (not isinstance(row, dict) or not isinstance(row.get('id'), str)
                    or row['id'] in seen or row.get('_cube_id') not in cubes
                    or not isinstance(row.get('metadata'), dict)
                    or row['metadata'].get('user_id') != self.user_id):
                raise MemOSError('MemOS recall index returned invalid or foreign memory')
            seen.add(row['id'])
        return data

    def health(self):
        return self.request("/health", timeout=3)

    def get(self, filter_, *, timeout=None):
        """Прочитать всю область фильтра; при обрыве не возвращать частичную выдачу."""
        server_filter = {("info." + key if key.startswith("hermes_") else key): value
                         for key, value in filter_.items()}
        rows = memory_rows(self.request("/product/get_memory", {
            "mem_cube_id": self.cube_id, "user_id": self.user_id, "filter": server_filter,
            "include_preference": False, "include_tool_memory": False, "include_skill_memory": False,
        }, timeout=timeout))
        # The installed PostgreSQL export_graph ignores REST filter/user_id kwargs.
        # Never trust those as a selection boundary, especially for recovery/deletion.
        def matches(row):
            meta = row.get("metadata") or {}
            info = meta.get("info") or {}
            if meta.get("user_id") != self.user_id:
                return False
            if row.get("_cube_id") not in (None, self.cube_id):
                return False
            for key, value in filter_.items():
                if key.startswith("hermes_"):
                    actual = info.get(key)
                elif key.startswith("info."):
                    actual = info.get(key[5:])
                elif key == "id":
                    actual = row.get("id")
                else:
                    actual = meta.get(key)
                if actual != value:
                    return False
            return True
        return [row for row in rows if matches(row)]

    def read(self, memory_id, *, include_private=False):
        rows = self.get({"id": str(memory_id)})
        return next((row for row in rows if row.get("id") == memory_id
                     and (include_private or not business_private(row))), None)

    def search(self, query, session_id, *, top_k=None, relativity=0.45):
        """Искать без скрытого лимита; None выбирает все хранимые кандидаты."""
        if top_k is None:
            top_k = len(self.get({}))
        if not top_k:
            return []
        result = self.request("/product/search", {
            "user_id": self.user_id, "readable_cube_ids": [self.cube_id],
            "session_id": session_id or None, "query": query, "top_k": top_k,
            # Routed recall deduplicates source/logical IDs after scope checks.
            # MMR over the complete archive is quadratic and removes independent
            # facts before that boundary; no semantic dedup is needed here.
            "mode": "fast", "relativity": relativity, "rerank": True, "dedup": "no",
            "include_preference": False, "search_tool_memory": False, "include_skill_memory": False,
            "internet_search": False, "chat_history": [],
        }, timeout=self.timeout)
        return [row for row in memory_rows(result)
                if (row.get("metadata") or {}).get("user_id") == self.user_id and not business_private(row)]

    def add(self, body):
        body = {**body, "user_id": self.user_id, "writable_cube_ids": [self.cube_id],
                "async_mode": "sync", "mode": "fast", "chat_history": []}
        result = self.request("/product/add", body)
        data = result.get("data")
        if not isinstance(data, list) or not data:
            raise MemOSError("MemOS acknowledged add without committed memory IDs")
        ids = [row.get("memory_id") for row in data if row.get("cube_id") == self.cube_id]
        if len(ids) != len(data) or not all(isinstance(id_, str) and id_ for id_ in ids):
            raise MemOSError("MemOS add returned invalid memory IDs or a different cube")
        return ids

    def _verify_checkpoint_parts(self, job, ids):
        """Re-read every indexed part without assembling the repeated source in one response."""
        body = job["body"]
        parts = dialogue_parts(body["messages"])
        states = job.get("memory_parts")
        if not parts or not isinstance(states, list) or len(states) != len(parts):
            raise MemOSError("Checkpoint part plan does not match the dialogue")
        verified = set()
        for index, (part, state) in enumerate(zip(parts, states)):
            info = {**body["info"], "hermes_chunk_index": index, "hermes_chunk_count": len(parts)}
            unit = {"body": {**body, "info": info, "messages": [part]}}
            expected = state.get("memory_ids") if isinstance(state, dict) else None
            if not isinstance(expected, list) or not expected or not all(isinstance(key, str) and key for key in expected):
                raise MemOSError("Checkpoint part IDs missing")
            present = self.verify(unit, expected)
            if len(present) != len(expected) or verified.intersection(present):
                raise MemOSError("Checkpoint contains a repeated memory ID")
            verified.update(present)
        if len(ids) != len(verified) or set(ids) != verified:
            raise MemOSError("Checkpoint memory IDs do not match its parts")
        return sorted(verified)

    def verify(self, job, ids):
        """Проверить все ожидаемые IDs; часть читает свой индекс, событие — весь архив."""
        info = job["body"]["info"]
        # AIDEV-NOTE: Каждая часть старого checkpoint содержит исходный диалог.
        # Проверка всего события одним GET может превысить даже предел spool.
        if info.get("hermes_kind") == "checkpoint" and "hermes_chunk_index" not in info:
            parts = dialogue_parts(job["body"]["messages"])
            split = len(parts) > 1 and sum(len(row["content"].encode())
                                            for row in job["body"]["messages"]) > MAX_MEMORY_PART_BYTES
            if (split or "memory_parts" in job) and (
                    len(json.dumps(info, ensure_ascii=False).encode()) * len(parts) >= VERIFY_WINDOW_BYTES):
                return self._verify_checkpoint_parts(job, ids)
        filter_ = {"hermes_event_id": info["hermes_event_id"]}
        if "hermes_chunk_index" in info:
            filter_["hermes_chunk_index"] = info["hermes_chunk_index"]
        # AIDEV-NOTE: Итоговый job не имеет chunk_index и всегда проверяет все части.
        rows = self.get(filter_)
        expected = set(ids)
        verified = set()
        mismatches = set()
        expected_text = '\n'.join(message['content'] for message in job['body']['messages'])
        def content_matches(row):
            if info.get("hermes_kind") == "checkpoint" and "hermes_chunk_index" in info:
                role = job["body"]["messages"][0]["role"]
                text = row.get("memory", "")
                prefix = re.match(re.escape(role) + r": \[[^\]\n]+\]:[ \t]?", text)
                return text == expected_text or bool(prefix and
                    text[prefix.end():].rstrip("\n") == expected_text.rstrip("\n"))
            if info.get('hermes_kind') == 'fact':
                expected_part = expected_text
                stored_info = (row.get('metadata') or {}).get('info') or {}
                if 'hermes_chunk_index' not in info and 'hermes_chunk_index' in stored_info:
                    parts = dialogue_parts(job['body']['messages'])
                    index = stored_info['hermes_chunk_index']
                    if (type(index) is not int or not 0 <= index < len(parts)
                            or len(parts) != stored_info.get('hermes_chunk_count')):
                        return False
                    expected_part = parts[index]['content']
                return stored_text(row.get('memory', '')) == expected_part.rstrip('\n')
            return ('hermes_chunk_index' not in info
                    or job['body']['messages'][0]['content'] in row.get('memory', ''))
        for row in rows:
            meta = row.get("metadata") or {}
            stored = meta.get("info") or {}
            if row.get("id") in expected:
                mismatches.update(key for key, value in info.items() if stored.get(key) != value)
                if meta.get("user_id") != self.user_id:
                    mismatches.add("user_id")
                if meta.get("session_id") != job["body"]["session_id"]:
                    mismatches.add("session_id")
                if not content_matches(row):
                    mismatches.add("chunk_content" if 'hermes_chunk_index' in info else "content")
            if (row.get("id") in expected and meta.get("user_id") == self.user_id
                    and meta.get("session_id") == job["body"]["session_id"]
                    and content_matches(row)
                    and all(stored.get(key) == value for key, value in info.items())):
                verified.add(row["id"])
        if info.get('hermes_kind') == 'checkpoint' and 'hermes_chunk_index' not in info:
            committed = [row['metadata']['info'] for row in rows if row.get('id') in verified]
            if "memory_parts" in job or any('hermes_chunk_index' in item for item in committed):
                indices = [item.get('hermes_chunk_index') for item in committed]
                if (any(type(index) is not int for index in indices) or sorted(indices) != list(range(len(parts)))
                        or any(item.get('hermes_chunk_count') != len(parts) for item in committed)):
                    raise MemOSError("Checkpoint archive is incomplete")
        if info.get('hermes_kind') == 'fact' and 'hermes_chunk_index' not in info:
            committed = [row for row in rows if row.get('id') in verified]
            if any('hermes_chunk_index' in row['metadata']['info'] for row in committed):
                indices = [row['metadata']['info'].get('hermes_chunk_index') for row in committed]
                if sorted(indices, key=str) != sorted(range(len(dialogue_parts(job['body']['messages']))), key=str):
                    mismatches.add('incomplete_fact_parts')
                    verified.clear()
        if not expected or verified != expected:
            detail = ", ".join(sorted(mismatches)) if mismatches else "missing memory IDs"
            raise MemOSError("MemOS read-back did not verify the complete dialogue payload: " + detail)
        return sorted(verified)

    def delete(self, ids):
        if not ids:
            return
        self.request("/product/delete_memory", {"writable_cube_ids": [self.cube_id],
                                                "memory_ids": ids, "auto_cleanup_working": False})
        if any(self.read(id_, include_private=True) is not None for id_ in ids):
            raise MemOSError("MemOS did not verify deletion")

    def execute(self, job, checkpoint):
        """Доставить событие с восстановлением подтверждённых частей после сбоя."""
        if job.get("operation") == "delete":
            rows = self.get(job["filter"])
            ids = [row["id"] for row in rows if not job.get("exclude_private") or not business_private(row)]
            self.delete(ids)
            return ids
        ids = job.get("memory_ids", [])
        if ids:
            verified = self.verify(job, ids)
        else:
            body = job["body"]
            parts = dialogue_parts(body["messages"])
            split = len(parts) > 1 and sum(len(row["content"].encode("utf-8")) for row in body["messages"]) > MAX_MEMORY_PART_BYTES
            if split or "memory_parts" in job:
                # AIDEV-NOTE: Запись плана до первого add позволяет восстановить потерянный ответ
                # по event ID и номеру части, не создавая повторную копию.
                if "memory_parts" not in job:
                    existing = self.get({"hermes_event_id": body["info"]["hermes_event_id"]})
                    if existing:
                        ids = [row["id"] for row in existing]
                        verified = self.verify(job, ids)
                        job["memory_ids"] = ids
                        checkpoint(job)
                    else:
                        job["memory_parts"] = [{} for _ in parts]
                        checkpoint(job)
                if "memory_parts" in job:
                    if len(job["memory_parts"]) != len(parts):
                        raise MemOSError("Memory part plan does not match the dialogue")
                    compacted = False
                    for state in job["memory_parts"]:
                        if "body" in state:
                            state.pop("body")
                            compacted = True
                    if compacted:
                        checkpoint(job)
                    ids = []
                    for index, part in enumerate(parts):
                        info = {**body["info"], "hermes_chunk_index": index, "hermes_chunk_count": len(parts)}
                        state = job["memory_parts"][index]
                        # AIDEV-NOTE: Полный источник хранится один раз; journal части
                        # закрепляет только IDs. Это сохраняет recovery без квадратичной копии body.
                        unit = {**state, "body": {**body, "messages": [part], "info": info}}
                        def checkpoint_part(value):
                            state["memory_ids"] = list(value["memory_ids"])
                            checkpoint(job)
                        ids.extend(self._execute_one(unit, checkpoint_part))
                    job["memory_ids"] = ids
                    checkpoint(job)
                    verified = self.verify(job, ids)
            else:
                verified = self._execute_one(job, checkpoint)
                ids = job["memory_ids"]
        if job.get("delete_filter"):
            self.delete([row["id"] for row in self.get(job["delete_filter"]) if row["id"] not in ids])
        return verified

    def _execute_one(self, job, checkpoint):
        ids = job.get("memory_ids", [])
        if not ids:
            info = job["body"]["info"]
            filter_ = {"hermes_event_id": info["hermes_event_id"]}
            if "hermes_chunk_index" in info:
                filter_["hermes_chunk_index"] = info["hermes_chunk_index"]
            rows = self.get(filter_)
            ids = [row["id"] for row in rows]
            if not ids:
                ids = self.add(job["body"])
            job["memory_ids"] = ids
            checkpoint(job)
        return self.verify(job, ids)
