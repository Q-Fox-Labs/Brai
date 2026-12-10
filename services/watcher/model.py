# ABOUTME: Вызывает модель только через существующий loopback relay личного профиля.
# ABOUTME: Ответ для Watcher не включает инструменты произвольного исполнения или внешней записи.
"""Персональный Responses transport. Ключ подписки остаётся у штатного egress."""
import http.client
import json
from .context import CONTEXT_LIMIT, INSTRUCTIONS, encoded


class Model:
    def __init__(self, name, reserve, limit=CONTEXT_LIMIT):
        if not name or not 0 < reserve < limit <= CONTEXT_LIMIT:
            raise ValueError("invalid model context policy")
        self.name, self.reserve, self.limit = name, reserve, limit
        try:
            import tiktoken
            self.encoding = tiktoken.encoding_for_model(name)
        except (KeyError, ImportError):
            self.encoding = None

    def count(self, messages):
        data = encoded(messages)
        if self.encoding is None:
            return len(data.encode("utf-8"))
        return len(self.encoding.encode(data, disallowed_special=())) + len(messages) * 8

    def state_fits(self, state):
        return self.count([{"role":"system","content":INSTRUCTIONS},
                           {"role":"user","content":"Текущий рабочий файл:\n" + state}]) + self.reserve < self.limit

    def request(self, messages):
        if self.count(messages) + self.reserve > self.limit:
            raise ValueError("watcher model input exceeds context")
        payload = {"model": self.name, "instructions": messages[0]["content"],
                   "input": messages[1:], "store": False, "stream": True}
        # Сервер подписки может не принимать max_output_tokens; контекст зарезервирован до запроса.
        conn = http.client.HTTPConnection("127.0.0.1", 18080)
        try:
            conn.request("POST", "/model/v1/responses", encoded(payload).encode(),
                         {"Content-Type":"application/json", "Accept":"text/event-stream"})
            resp = conn.getresponse()
            if resp.status != 200:
                raise ConnectionError("profile model refused Watcher")
            used_input = self.count(messages)
            generated = ""
            for raw in resp:
                if not raw.startswith(b"data:"):
                    continue
                raw = raw[5:].strip()
                if raw == b"[DONE]":
                    break
                event = json.loads(raw)
                if event.get("type") == "response.output_text.delta":
                    generated += event["delta"]
                    if used_input + self.count([{"role":"assistant","content":generated}]) > self.limit:
                        raise ValueError("watcher response exceeds remaining context")
                if event.get("type") == "response.completed":
                    output = event["response"]["output"]
                    return "".join(part["text"] for item in output if item.get("type") == "message"
                                   for part in item["content"] if part.get("type") == "output_text")
                if event.get("type") in ("response.failed", "response.incomplete", "error"):
                    raise RuntimeError("profile model failed")
            raise ConnectionError("model response incomplete")
        finally:
            conn.close()
