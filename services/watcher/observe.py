# ABOUTME: Обрабатывает один личный обход, повторяет безопасные чтения и фиксирует результат.
# ABOUTME: Операции источников и модели предоставляет окружение подтверждённого профиля.
"""Исполнение Watcher под блокировкой одного профиля."""
import fcntl
import json
from datetime import datetime

from .context import build_context, encoded
from .schedule import review_window, wake_reasons


def reference(entry):
    return encoded([entry["source"], entry["ref"], entry["version"]])


def parse_result(raw, known, now):
    value = json.loads(raw)
    if not isinstance(value, dict) or not isinstance(value.get("state"), str) or not isinstance(value.get("findings"), list):
        raise ValueError("invalid watcher decision")
    due = value.get("next_check")
    if due is not None:
        stamp = datetime.fromisoformat(due)
        if stamp.tzinfo is None or stamp.timestamp() <= now:
            raise ValueError("invalid next wake time")
        due = stamp.timestamp()
    for finding in value["findings"]:
        if not isinstance(finding, dict) or not isinstance(finding.get("text"), str) or not finding["text"].strip():
            raise ValueError("empty finding")
        refs = finding.get("refs")
        if not isinstance(refs, list) or not refs or any(not isinstance(ref, str) or not known(ref) for ref in refs):
            raise ValueError("unknown finding references")
        if finding.get("related") is not None and not isinstance(finding["related"], str):
            raise ValueError("invalid related finding")
    return value["state"], due, value["findings"]


def collect(store, sources, read):
    """Сбой конкретного источника оставляет его курсор и не отменяет успешные чтения соседей."""
    complete = True
    for source in sources:
        name = source["id"]
        try:
            position = store.position(name)
            while True:
                batch = read(source, position)
                if batch.get("more") and batch["position"] == position:
                    raise ValueError("source failed to advance")
                store.ingest(name, position, batch)
                position = batch["position"]
                if not batch.get("more"):
                    break
        except Exception as error:
            store.failed(name, type(error).__name__)
            complete = False
    return complete


def observe(store, ports, now, slot, timezone, last_human):
    """Одновременный сигнал повторно проверит накопленное после завершения занятого хода."""
    with (store.root / "active.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return {"status": "busy"}
        current = store.state()
        due = current["next_check"]
        is_slot = current["last_slot"] is None or slot > current["last_slot"]
        if not is_slot and (due is None or due > now):
            return {"status": "waiting", "due": due}
        catalog = {s["id"]: s for s in ports.sources()}
        store.restrict_sources(catalog)
        full = collect(store, catalog.values(), ports.read)
        if not full:
            # Источник может отвечать отказом вследствие отзыва прав. Сохраняем
            # курсоры доступных соседей, но не передаём прежнюю память модели.
            return {"status":"source_unavailable", "due":due, "complete":False}
        store.sync_file()
        current = store.state()
        due = current["next_check"]
        timeline = store.position("timeline")
        if isinstance(timeline, dict):
            timezone = timeline.get("timezone") or timezone
        window = review_window(now, timezone)
        urgent = store.db.execute("SELECT 1 FROM sources WHERE urgent=1").fetchone()
        reasons = wake_reasons(now, last_human, due, current["window"], timezone, urgent)
        if not reasons:
            with store.db:
                store.db.execute("UPDATE state SET last_slot=?,window=COALESCE(?,window)",
                                 (slot, None))
            return {"status": "quiet", "due": due, "complete": full}
        history = json.loads(current["history"])
        selected = []
        def items():
            for seq, entry in store.pending():
                item = json.loads(entry)
                selected.append((seq, item))
                yield {"key": reference(item), "data": item}
            if not selected:
                yield {"reasons": reasons}

        messages, history, used = build_context(history, items(), store.checkpoint(), ports.count,
                                                 ports.reserve, ports.summarize, getattr(ports, "limit", 300_000))
        consumed = selected[:used]
        observed = {reference(item) for _, item in consumed}
        def known(key):
            return (key in observed or store.db.execute("SELECT 1 FROM retained_refs WHERE ref=?", (key,)).fetchone()
                    is not None) and store.current_ref(key) and json.loads(key)[0] in catalog
        expanded = set()
        while True:
            reply = ports.analyze(messages)
            command = json.loads(reply)
            if "read" not in command:
                break
            if not isinstance(command["read"], list) or not command["read"]:
                raise ValueError("invalid detail selection")
            details = []
            for key in command["read"]:
                if not isinstance(key, str) or not known(key) or key in expanded:
                    raise ValueError("unknown or repeated Watcher detail")
                source, ref, _ = json.loads(key)
                detail = ports.detail(catalog[source], ref)
                expanded.add(key)
                details.append({"key":key,"source_detail":detail})
            messages, history, consumed_details = build_context(history, details, store.checkpoint(), ports.count,
                ports.reserve, ports.summarize, getattr(ports, "limit", 300_000))
            if consumed_details != len(details):
                # Остальные ссылки можно запросить ещё раз без потери исходного наблюдения.
                expanded.difference_update(d["key"] for d in details[consumed_details:])
        checkpoint, next_check, findings = parse_result(reply, known, now)
        if not ports.state_fits(checkpoint):
            raise ValueError("checkpoint exceeds model context")
        # Архивный снимок может описывать обстоятельства, но сам не инициирует сообщение.
        findings = [f for f in findings if "due" in reasons or any(store.current_ref(ref, allow_baseline=False) for ref in f["refs"])]
        store.complete([seq for seq, _ in consumed], history, checkpoint, next_check, findings,
                       window if full and len(consumed) == len(selected) else None, slot)
        return {"status": "analyzed", "due": next_check, "complete": full, "findings": len(findings)}
