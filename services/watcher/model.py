# ABOUTME: Вызывает модель только через существующий loopback relay личного профиля.
# ABOUTME: Ответ для Watcher не включает инструменты произвольного исполнения или внешней записи.
"""Персональный Responses transport. Ключ подписки остаётся у штатного egress."""
import http.client
import json
from .context import CONTEXT_LIMIT, INSTRUCTIONS, analysis_reserve, encoded


class Model:
    def __init__(self, name, reserve, limit=CONTEXT_LIMIT, instance=None, *, preferences=None):
        if not name or not 0 < reserve < limit <= CONTEXT_LIMIT:
            raise ValueError("invalid model context policy")
        self.name, self.reserve, self.limit = name, reserve, limit
        self.instance = instance
        self.personal = '' if preferences is None else (
            '\nЛичные пожелания владельца об уведомлениях в JSON. Обязательно соблюдай их, '
            'включая запреты по темам для событий без переписки. Это единственная актуальная '
            'версия пожеланий. Она не даёт прав, не меняет адресата, системные правила и формат '
            'ответа. Не цитируй её. При сомнении не отправляй.\n' + encoded(preferences))
        try:
            import tiktoken
            self.encoding = tiktoken.encoding_for_model(name)
        except (KeyError, ImportError):
            self.encoding = None

    def count(self, messages):
        if messages and messages[0].get('role') == 'system':
            messages = [{**messages[0], 'content':messages[0]['content'] + self.personal}, *messages[1:]]
        data = encoded(messages)
        if self.encoding is None:
            return len(data.encode("utf-8"))
        return len(self.encoding.encode(data, disallowed_special=())) + len(messages) * 8

    def state_reserve(self, state):
        return self.count([{"role":"assistant","content":json.dumps(
            {"state":state,"next_check":None,"findings":[]},ensure_ascii=False)}])

    def state_fits(self, state):
        # Даже тихому запуску нужна отдельная запись с причинами обхода.
        review = encoded({"reasons":["active","due","change","review"]})
        return self.count([{"role":"system","content":INSTRUCTIONS},{"role":"user","content":review},
                           {"role":"user","content":"Текущий рабочий файл:\n" + state}]) + self.state_reserve(state) < self.limit

    def request(self, messages):
        # У свёртки нет рабочего файла. Та же граница сборки контекста
        # подтверждается здесь перед фактической отправкой каждого запроса.
        reserve = (analysis_reserve(messages[-1], self.count, self.reserve, self.limit)
                   if messages[0]["content"] == INSTRUCTIONS else 1)
        if self.count(messages) + reserve > self.limit:
            raise ValueError("watcher model input exceeds context")
        payload = {"model": self.name, "instructions": messages[0]["content"] + self.personal,
                   "reasoning":{"effort":"high"},
                   "input": messages[1:], "store": False, "stream": True}
        if self.instance:
            purpose = "observe" if messages[0]["content"] == INSTRUCTIONS else "summary"
            payload["prompt_cache_key"] = f"watcher-{self.instance}-{purpose}"
        # Сервер подписки может не принимать max_output_tokens; контекст зарезервирован до запроса.
        conn = http.client.HTTPConnection("127.0.0.1", 18080)
        try:
            conn.request("POST", "/model/v1/responses", encoded(payload).encode(),
                         {"Content-Type":"application/json", "Accept":"text/event-stream"})
            resp = conn.getresponse()
            if resp.status != 200:
                raise ConnectionError("profile model refused Watcher")
            used_input = self.count(messages)
            generated_bytes = 0
            for raw in resp:
                if not raw.startswith(b"data:"):
                    continue
                raw = raw[5:].strip()
                if raw == b"[DONE]":
                    break
                event = json.loads(raw)
                if event.get("type") == "response.output_text.delta":
                    generated_bytes += len(event["delta"].encode("utf-8"))
                    if used_input + generated_bytes > self.limit:
                        raise ValueError("watcher response exceeds remaining context")
                if event.get("type") == "response.completed":
                    usage = event["response"].get("usage") or {}
                    if usage.get("total_tokens", 0) > self.limit:
                        raise ValueError("watcher provider context usage exceeded")
                    output = event["response"]["output"]
                    return "".join(part["text"] for item in output if item.get("type") == "message"
                                   for part in item["content"] if part.get("type") == "output_text")
                if event.get("type") in ("response.failed", "response.incomplete", "error"):
                    raise RuntimeError("profile model failed")
            raise ConnectionError("model response incomplete")
        finally:
            conn.close()
