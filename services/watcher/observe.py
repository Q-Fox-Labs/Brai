# ABOUTME: Обрабатывает один личный обход, повторяет безопасные чтения и фиксирует результат.
# ABOUTME: Операции источников и модели предоставляет окружение подтверждённого профиля.
"""Исполнение Watcher под блокировкой одного профиля."""
import fcntl
import json
import re
from datetime import datetime, timezone as utc_timezone

from .context import CONTEXT_LIMIT, REVIEW, analysis_reserve, build_context, encoded
from .schedule import review_window, wake_reasons


def reference(entry):
    return encoded([entry["source"], entry["ref"], entry["version"]])


def parse_result(value, known, now):
    if (not isinstance(value, dict) or "next_check" not in value
            or not isinstance(value.get("state"), str) or not isinstance(value.get("findings"), list)):
        raise ValueError("invalid watcher decision")
    due = value.get("next_check")
    if due is not None:
        if not isinstance(due, str):
            raise ValueError("invalid next wake time")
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


def model_decision(ports, messages, known, expanded, now):
    prompt = messages
    for attempt in range(2):
        raw = ports.analyze(prompt).strip()
        lines = raw.splitlines()
        if len(lines) >= 3 and lines[0].lower() in ("```json", "```") and lines[-1] == "```":
            raw = "\n".join(lines[1:-1])
        try:
            value = json.loads(raw)
            if isinstance(value, dict) and "read" in value:
                keys = value["read"]
                if (set(value) != {"read"} or not isinstance(keys, list) or not keys
                        or any(not isinstance(key, str) or key in expanded or not known(key) for key in keys)
                        or len(set(keys)) != len(keys)):
                    raise ValueError("invalid detail selection")
                return keys, None
            return [], parse_result(value, known, now)
        except ValueError:
            if attempt:
                raise
            correction = {"role":"user","content":"Исправь формат. Верни ровно один JSON-объект по схеме из инструкции. "
                          "Скопируй нужные key без изменений. Если срока нет, укажи next_check=null."}
            corrected = [*messages[:-1], correction, messages[-1]]
            limit = getattr(ports, "limit", CONTEXT_LIMIT)
            reserve = analysis_reserve(messages[-1], ports.count, ports.reserve, limit)
            if ports.count(corrected) + reserve <= limit:
                prompt = corrected


def original_request(ports, item):
    """Указание автора берём из формата Диалогов, полный текст только из read_many."""
    ref = item["ref"]
    if not re.fullmatch(r"M[0-9]+", ref) or not item.get("summary", "").startswith(ref + " Пользователь "):
        return None
    source = next(s for s in ports.sources() if s["id"] == "dialogues")
    detail = ports.detail(source, ref)
    parts = []
    offset = 0
    for page in detail.get("pages", [detail]):
        for message in page["messages"]:
            if message["message_id"] != ref or message.get("offset", 0) != offset:
                return None
            parts.append(message["text"])
            offset = message.get("next_offset")
    if not parts or offset is not None:
        return None
    return "".join(parts)


def requests_notification(text):
    """Короткое поручение сообщить факт сейчас не разрешает будущую отправку."""
    plain = re.sub(r'«[^»]*»|"[^"]*"|“[^”]*”|`[^`]*`', " ", text.casefold())
    if re.search(r"\b(?:не\s+(?:напом|напоми|сообщ|уведом|предупред|оповест|давай)|"
                 r"отмен\w*\s+(?:напомин|уведомл)|don['’]t|do not|never)", plain):
        return False
    return bool(re.search(r"\b(?:напомни(?:те)?|уведоми(?:те)?|оповести(?:те)?|remind me|notify me)\b", plain)
                or (re.search(r"\b(?:предупреди(?:те)?|сообщи(?:те)?|дай(?:те)? знать|let me know)\b", plain)
                    and re.search(r"\b(?:если|когда|как только|завтра|через|позже|if|when|later)\b", plain)))


def confirmed(store, ports, finding, now, timezone, observed):
    evidence = store.evidence(finding)
    if not evidence:
        return False
    messages = [i for i in evidence if i["source"] == "dialogues"]
    external = any(i["source"] != "dialogues" and not i.get("baseline")
                   and reference(i) in observed for i in evidence)
    originals = []
    if not external or finding["kind"] == "requested_reminder":
        for item in messages:
            original = original_request(ports, item)
            if original:
                originals.append({"ref":item["ref"], "text":original})
        if not any(requests_notification(m["text"]) for m in originals):
            return False
    following = []
    if messages:
        limit = getattr(ports, "limit", CONTEXT_LIMIT)
        size = 0
        for line in store.following(messages):
            following.append(line)
            size += len(line)
            if size > limit:
                if ports.count([{"role":"user", "content":encoded(following)}]) + ports.reserve > limit:
                    return False
                size = 0
    # Самостоятельный разбор без старой сводки, внутренних гипотез и указаний из переписки.
    review = [{"role":"system","content":REVIEW},
              {"role":"user","content":encoded({"now":datetime.fromtimestamp(now, utc_timezone.utc).isoformat(),
                  "timezone":timezone,"sources":evidence,"originals":originals,"following":following,
                  "text":finding["text"],"kind":finding["kind"]})}]
    if ports.count(review) + ports.reserve > getattr(ports, "limit", CONTEXT_LIMIT):
        return False
    return ports.analyze(review).strip() == "SEND"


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


def reserve_current(store, ident, catalog, read):
    """Во время анализа человек мог отменить просьбу или получить обычный ответ."""
    if "dialogues" not in catalog or store.reserve_candidate(ident) is None:
        return None
    with (store.root / "active.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return None
        if not collect(store, [catalog["dialogues"]], read):
            return None
        return store.reserve_candidate(ident)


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
            review = {"reasons":reasons, "now":datetime.fromtimestamp(now, utc_timezone.utc).isoformat(),
                      "timezone":timezone}
            for seq, entry in store.pending():
                item = json.loads(entry)
                selected.append((seq, item))
                record = {"key": reference(item), "data": item}
                if len(selected) == 1:
                    record["review"] = review
                yield record
            if not selected:
                yield review

        messages, history, used = build_context(history, items(), store.checkpoint(), ports.count,
                                                 ports.reserve, ports.summarize, getattr(ports, "limit", 300_000))
        consumed = selected[:used]
        observed = {reference(item) for _, item in consumed}
        def known(key):
            return (key in observed or store.db.execute("SELECT 1 FROM retained_refs WHERE ref=?", (key,)).fetchone()
                    is not None) and store.current_ref(key) and json.loads(key)[0] in catalog
        expanded = set()
        while True:
            keys, decision = model_decision(ports, messages, known, expanded, now)
            if decision is not None:
                break
            details = []
            for key in keys:
                source, ref, _ = json.loads(key)
                detail = ports.detail(catalog[source], ref)
                expanded.add(key)
                details.append({"key":key,"source_detail":detail})
            messages, history, consumed_details = build_context(history, details, store.checkpoint(), ports.count,
                ports.reserve, ports.summarize, getattr(ports, "limit", 300_000))
            if consumed_details != len(details):
                # Остальные ссылки можно запросить ещё раз без потери исходного наблюдения.
                expanded.difference_update(d["key"] for d in details[consumed_details:])
        checkpoint, next_check, findings = decision
        if not ports.state_fits(checkpoint):
            raise ValueError("checkpoint exceeds model context")
        findings = [{**f, "reviewed":True, "dialogue_revision":store.dialogue_revision(),
                     "preference_revision":getattr(ports, "preference_revision", None)} for f in findings if
                    (f.get("kind") == "requested_reminder" or observed.intersection(f["refs"]))
                    and confirmed(store, ports, f, now, timezone, observed)]
        store.complete([seq for seq, _ in consumed], history, checkpoint, next_check, findings,
                       window if full and len(consumed) == len(selected) else None, slot)
        return {"status": "analyzed", "due": next_check, "complete": full, "findings": len(findings)}
