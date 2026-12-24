# ABOUTME: Исполняет отдельный процесс Наблюдателя внутри личного пространства пользователя.
# ABOUTME: API источников и модель используют действующие персональные шлюзы Brai.
"""Один вызов процесса обрабатывает один идемпотентный сигнал планировщика."""
import datetime as dt
import json
import os
from pathlib import Path
import sys

# У нативного gateway окружение меняется после первого хода. Дочерний
# интерпретатор в изолированном режиме получает модули из поставки профиля.
services = Path(__file__).resolve().parents[1]
sys.path[:0] = ["/opt/brai-profile/site-packages", "/opt/brai-profile/engine",
                str(services), str(services / "hermes")]
from watcher.context import CONTEXT_LIMIT
from watcher.model import Model
from watcher.observe import observe, reserve_current
from watcher.sources import Sources, same_calendar_event
from watcher.store import Store


class Ports:
    def __init__(self, catalog, transport, model):
        self.catalog = catalog
        self.read = transport.read
        self.detail = transport.detail
        self.count = model.count
        self.reserve = model.reserve
        self.limit = model.limit
        self.analyze = self.summarize = model.request
        self.state_fits = model.state_fits

    def sources(self):
        return self.catalog


def main():
    from identity.tool_client import broker_call
    request = json.load(sys.stdin)
    root = Path(os.environ["HERMES_HOME"]) / "watcher"
    os.umask(0o077)
    from identity import watcher_preferences as rules
    store = Store(root, preference_revision=rules.revision)
    if request["operation"] == "receipt":
        store.receipt(request["id"], request["receipt"])
        return {"status":"recorded"}
    if request["operation"] == "begin":
        lookup = {item["id"]:item for item in request["catalog"]}
        transport = Sources(broker_call, store.instance, request["id"])
        finding = reserve_current(store, request["id"], lookup, transport.read)
        if finding is None:
            return {"reserved":False}
        evidence = store.evidence(finding)
        if not evidence:
            return {"reserved":False}
        for item in evidence:
            source, ref, version = item["source"], item["ref"], item["version"]
            latest = store.db.execute("SELECT version,entry FROM observations WHERE source=? AND ref=? ORDER BY seq DESC LIMIT 1",
                                      (source,ref)).fetchone()
            if source not in lookup or not latest or latest[0] != version:
                with store.db:
                    store.db.execute("UPDATE findings SET status='withdrawn' WHERE id=? AND status='pending'", (request["id"],))
                return {"reserved":False}
            detail = transport.detail(lookup[source], ref)
            if source == "timeline" and not same_calendar_event(
                    json.loads(latest[1]), detail, dt.datetime.now(dt.timezone.utc)):
                with store.db:
                    store.db.execute("UPDATE findings SET status='withdrawn' WHERE id=? AND status='pending'", (request["id"],))
                return {"reserved":False}
        return {"reserved":store.begin_delivery(request["id"])}
    if request["operation"] != "tick":
        raise ValueError("invalid operation")
    catalog = request["catalog"]
    if not {"dialogues","timeline"} <= {s["id"] for s in catalog}:
        raise ValueError("mandatory source not connected")
    from identity.native_policy import chat_defaults, protected_config
    cfg = chat_defaults(protected_config('/opt/brai-profile/profile-config.json'))
    name = cfg["model"]["default"]
    preferences = rules.read()
    from agent.model_metadata import get_model_context_length
    window = min(CONTEXT_LIMIT, get_model_context_length(name, base_url="http://127.0.0.1:18080/model/v1",
                 config_context_length=cfg["model"].get("context_length")))
    model = Model(name, 1, window, store.instance, preferences=preferences["text"])
    # Резерв масштабируется по фактическому полному файлу, который надо вернуть в JSON.
    model.reserve = model.state_reserve(store.checkpoint())
    now = dt.datetime.now(dt.timezone.utc).timestamp()
    transport = Sources(broker_call, store.instance, request["slot"])
    ports = Ports(catalog, transport, model)
    ports.preference_revision = preferences["revision"]
    result = observe(store, ports, now, request["slot"], request["timezone"], request["last_human"])
    if result["status"] not in ("source_unavailable", "busy"):
        result["outgoing"] = store.ready()
        result["uncertain"] = [r[0] for r in store.db.execute("SELECT id FROM findings WHERE status='transferring'")]
    return result


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except Exception as error:
        # Модель, ссылки, данные и параметры подключения не попадают в журнал процесса.
        print(json.dumps({"status":"failed","error":type(error).__name__}))
        sys.exit(1)
