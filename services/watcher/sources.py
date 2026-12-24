# ABOUTME: Переводит персональные выдачи Диалогов, Timeline и совместимых источников в общий контракт.
# ABOUTME: Адреса поставщиков и права определяет профильный брокер; модель их не назначает.
"""Адаптеры для одного прохода Наблюдателя."""
import datetime as dt
from zoneinfo import ZoneInfo
import hashlib
import json
import re
import uuid

from .context import encoded


def digest(value):
    return hashlib.sha256(encoded(value).encode()).hexdigest()


def unwrap(response):
    if response.get("isError"):
        raise ConnectionError("source rejected request")
    if isinstance(response.get("structuredContent"), dict):
        return response["structuredContent"]
    if len(response.get("content", [])) == 1:
        obj = json.loads(response["content"][0]["text"])
        if isinstance(obj, dict) and not obj.get("code"):
            return obj
    raise ValueError("invalid source response")


def same_calendar_event(item, detail, now):
    """Сопоставить полную карточку с ранее одобренным представлением ближайшего слоя."""
    event = item["change"]["event"]
    if (item["change"].get("layer") != "near" or event.get("id") != detail.get("event_id")
            or any(event.get(key) != detail.get(key) for key in ("title", "description", "source_id", "ref"))):
        return False
    when = detail["when"]
    zone = ZoneInfo(item["timezone"])
    if when["kind"] in ("date", "dates"):
        first = when.get("date") or when["start"]
        last = when.get("date") or when["end"]
        return ("start" not in event and event.get("date") == first and event.get("end_date", first) == last
                and now.astimezone(zone).date().isoformat() <= last)
    if when["kind"] not in ("at", "interval") or not event.get("start"):
        return False
    start = dt.datetime.fromisoformat(when.get("at") or when["start"])
    if dt.datetime.fromisoformat(event["date"]+"T"+event["start"]) != start:
        return False
    if when["kind"] == "at":
        return "end" not in event and now <= start
    end = dt.datetime.fromisoformat(when["end"])
    return (bool(event.get("end")) and now < end
            and dt.datetime.fromisoformat(event.get("end_date", event["date"])+"T"+event["end"]) == end)


class Sources:
    def __init__(self, broker, instance, slot):
        self.broker = broker
        self.instance = instance
        self.turn = str(uuid.uuid5(uuid.UUID(instance), str(slot)))

    def read(self, source, position):
        if source.get("endpoint", "brai") != "brai":
            raise ValueError("source requires a registered profile broker endpoint")
        name = source["id"]
        request_id = str(uuid.uuid5(uuid.UUID(self.turn), encoded([name, position])))
        if name == "dialogues":
            args = {"action": "poll", "arguments": {"request_id": request_id,
                    "dialogue_id": "watcher-" + self.instance},
                    "_brai_context_receipt": position["receipt"] if position else "start"}
            raw = self.broker("tools.call", {"name": source["poll"], "args": args})
            reply = unwrap(raw)
            if "context_error" in reply or "context" not in reply:
                raise ConnectionError("dialogues incomplete")
            receipt = raw.get("_meta", {}).get("brai_dialogues_delivery")
            if receipt is None and reply["context"] is None:
                receipt = position["receipt"] if position else "start"
            if not receipt:
                raise ValueError("dialogues receipt absent")
            entries = []
            for line in (reply["context"] or "").splitlines():
                match = re.match(r"^(-?)([TM][0-9]+)(?:\s|$)", line)
                if not match and line.startswith('Ход "D'):
                    dialogue = re.match(r'^Ход "(D[0-9]+)"', line)
                    if dialogue:
                        entries.append({"ref": dialogue[1], "version": digest(line), "summary": line, "baseline": position is None})
                if match:
                    entries.append({"ref": match[2], "version": digest([receipt, line]),
                                    "summary": line, "removed": bool(match[1]), "baseline": position is None})
            return {"position": {"receipt": receipt}, "entries": entries,
                    "more": (reply["context"] or "").endswith("Остальные изменения придут при следующем input.")}

        if name != "timeline":
            args = {"cursor": position, "request_id": request_id}
            raw = self.broker("tools.call", {"name": source["poll"], "args": args})
            return raw if isinstance(raw, dict) and "entries" in raw and "position" in raw else unwrap(raw)

        args = {"request_id": request_id}
        if position:
            args["receipt"] = position["receipt"]
        entries, seen = [], set()
        delivery = None
        while True:
            response = self.broker("watcher.timeline", {"instance": self.instance, "turn": self.turn,
                                   "name": source["poll"], "args": args})
            reply = unwrap(response)
            receipt = reply["delivery_id"]
            if delivery and receipt != delivery:
                raise ValueError("timeline snapshot changed")
            delivery = receipt
            mode = reply["mode"]
            if mode == "snapshot":
                changes = ({"op": "upsert", "layer": layer, "event": event}
                           for layer, events in reply["layers"].items() for event in events)
            elif mode in ("delta", "unchanged"):
                if not position or reply.get("base_id") != position["receipt"] or reply.get("base_version") != position.get("version"):
                    raise ValueError("timeline delta base changed")
                changes = reply.get("changes", [])
            else:
                raise ValueError("invalid timeline mode")
            for change in changes:
                ref = change["id"] if change["op"] == "remove" else change["event"]["id"]
                entries.append({"ref": ref, "version": digest([receipt, change]), "change": change,
                                "baseline": mode == "snapshot", "timezone": reply["timezone"]})
            cursor = reply.get("next_cursor")
            if not cursor:
                break
            if cursor in seen:
                raise ValueError("timeline cursor cycle")
            seen.add(cursor)
            args["cursor"] = cursor
        return {"reset": mode == "snapshot", "position": {"receipt": delivery, "version": reply["version"], "timezone": reply["timezone"]}, "entries": entries,
                "urgent": mode == "delta" and any(x["change"].get("layer") == "near" for x in entries)}

    def detail(self, source, ref):
        """Раскрыть только существующую ссылку через зафиксированную операцию чтения."""
        name = source["id"]
        request = str(uuid.uuid5(uuid.UUID(self.turn), encoded(["detail",name,ref])))
        if name == "dialogues" and re.fullmatch(r"[TDM][0-9]+", ref):
            op, field, cursor_field = {"T":("topic_get","topic_id","next_after"),
                                      "D":("dialogue_get","dialogue_id","continuation_cursor"),
                                      "M":("read_many","message_ids","continuation_cursor")}[ref[0]]
            if op not in source["details"]:
                raise PermissionError("detail operation not registered")
            args = {"request_id":request,field:[ref] if ref[0] == "M" else ref}
            pages, seen = [], set()
            while True:
                page = unwrap(self.broker("tools.call", {"name":"dialogues_exchange","args":{
                    "action":op,"arguments":dict(args)}}))
                pages.append(page)
                cursor = page.get(cursor_field)
                if not cursor:
                    return pages[0] if len(pages) == 1 else {"pages":pages}
                if not isinstance(cursor, str) or cursor in seen:
                    raise ValueError("dialogues detail failed to advance")
                seen.add(cursor)
                args["after" if ref[0] == "T" else "cursor"] = cursor
        if name == "timeline" and "timeline_get" in source["details"]:
            return unwrap(self.broker("watcher.timeline", {"name":"timeline_get","args":{"event_id":ref},
                                                          "instance":self.instance,"turn":self.turn}))
        if name not in ("timeline","dialogues") and source["details"]:
            raw = self.broker("tools.call", {"name":source["details"][0],"args":{"ref":ref}})
            if isinstance(raw, dict) and not {"isError", "content", "structuredContent"}.intersection(raw):
                return raw
            return unwrap(raw)
        raise PermissionError("detail operation not registered")
