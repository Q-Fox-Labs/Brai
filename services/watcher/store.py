# ABOUTME: Хранит состояние одного владельца, порции наблюдений и квитанции передачи.
# ABOUTME: Файл для восстановления строится из того же зафиксированного хода, что и очередь.
"""Приватное состояние экземпляра Watcher."""
import fcntl
import hashlib
import json
import os
import re
import unicodedata
from pathlib import Path
import sqlite3
import uuid
from tempfile import NamedTemporaryFile

from .context import encoded


def personal_text(text):
    """Разрешаем только самостоятельную реплику без технического послесловия."""
    if not isinstance(text, str) or not text.strip() or len(text.splitlines()) != 1:
        return False
    normalized = unicodedata.normalize("NFKC", text).casefold().strip()
    if not re.match(r"(?:я|напомню|напоминаю|вижу|заметил|узнал|увидел|хочу предупредить|предупреждаю)\b", normalized):
        return False
    compact = re.sub(r"[\W_]+", "", normalized).replace("ё", "е")
    # Удаление пробелов даёт «сбо» в «месте сбора» и «с боковой улицы».
    # Исключаем только эти сочетания и только при проверке признака сбоя.
    if "сбо" in compact:
        parts = re.split(r"\bс(?:бор|\s+бок)", normalized)
        if any("сбо" in re.sub(r"[\W_]+", "", part) for part in parts):
            return False
    return not any(term in compact for term in (
        "наблюдател", "вотчер", "ватчер", "watcher", "timeline", "таймлайн", "таймлан", "таймлаин",
        "memos", "мемос", "hermes", "гермес", "bughunt", "dialogues", "release", "dev", "mcp",
        "фонов", "служебн", "агент", "находк", "провер", "сверил", "сверк", "диалог", "вбеседе", "впереписке", "подтвержд", "подтверд",
        "неизвестно", "неудалось", "неясно", "записьсоздан", "появиласьзапись", "ошибк",
        "неуказан", "нехватает", "уточнил", "поля", "полей", "нетданных", "нехватаетсведений", "несмог", "ненашел", "невижу", "неполучилось",
        "немогу", "добавилзапись", "создалзапись", "сохранил", "записал",
        "янасвязи", "еслиещеактуально", "еслиактуально",
        "уведомленияотключены", "недостаточноданных", "http", "asdocument", "media"))


def delivery_refs(keys):
    """Новая свёртка той же реплики не означает повторную просьбу."""
    result = set()
    for key in keys:
        try:
            source, ref, _ = json.loads(key)
        except (TypeError, ValueError):
            result.add(key)
            continue
        result.add((source, ref) if source == "dialogues" and re.fullmatch(r"M[0-9]+", ref) else key)
    return result


class Store:
    def __init__(self, root, *, preference_revision=None):
        self.preference_revision = preference_revision
        self.root = Path(root)
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.db = sqlite3.connect(self.root / "watcher.sqlite")
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS sources (
              source TEXT PRIMARY KEY, position TEXT, error TEXT, urgent INTEGER NOT NULL DEFAULT 0);
            CREATE TABLE IF NOT EXISTS observations (
              seq INTEGER PRIMARY KEY, source TEXT NOT NULL, ref TEXT NOT NULL, version TEXT NOT NULL,
              entry TEXT NOT NULL, processed INTEGER NOT NULL DEFAULT 0, UNIQUE(source, ref, version));
            CREATE TABLE IF NOT EXISTS retained_refs (ref TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS state (
              singleton INTEGER PRIMARY KEY CHECK(singleton=1), checkpoint TEXT NOT NULL,
              history TEXT NOT NULL, next_check REAL, window TEXT, last_slot REAL);
            INSERT OR IGNORE INTO state VALUES(1,'','[]',NULL,NULL,NULL);
            CREATE TABLE IF NOT EXISTS findings (
              id TEXT PRIMARY KEY, payload TEXT NOT NULL, status TEXT NOT NULL, receipt TEXT);
        """)
        # У каждой личной БД неизменный получатель выдачи Диалогов и Timeline.
        self.db.execute("CREATE TABLE IF NOT EXISTS identity (id INTEGER PRIMARY KEY CHECK(id=1), instance TEXT NOT NULL)")
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO identity VALUES(1,?)", (str(uuid.uuid4()),))
        self.instance = self.db.execute("SELECT instance FROM identity").fetchone()[0]
        # Короткая общая секция защищает восстановление проекции от параллельного commit.
        with (self.root / "checkpoint.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self._sync_file()

    def state(self):
        return self.db.execute("SELECT * FROM state WHERE singleton=1").fetchone()

    def position(self, source):
        row = self.db.execute("SELECT position FROM sources WHERE source=?", (source,)).fetchone()
        return json.loads(row[0]) if row and row[0] is not None else None

    def ingest(self, source, previous, batch):
        """Сверить курсор, затем сохранить все записи и следующую позицию одной транзакцией."""
        if "position" not in batch or not isinstance(batch["entries"], list):
            raise ValueError("invalid source batch")
        with self.db:
            self.db.execute("INSERT OR IGNORE INTO sources(source) VALUES(?)", (source,))
            if self.position(source) != previous:
                raise ValueError("source position changed")
            invalid = set()
            if batch.get("reset"):
                visible = {e["ref"] for e in batch["entries"]}
                existing = self.db.execute("SELECT DISTINCT ref FROM observations WHERE source=?", (source,))
                invalid.update(row[0] for row in existing if row[0] not in visible)
            invalid.update(e["ref"] for e in batch["entries"] if e.get("removed") or e.get("change", {}).get("op") == "remove")
            if invalid:
                # Сводка свободной формы может цитировать отозванную запись. Новый
                # контекст собирается из остающихся разрешённых оригиналов.
                self.db.execute("UPDATE state SET history='[]',checkpoint='',next_check=NULL")
                self.db.executemany("DELETE FROM observations WHERE source=? AND ref=?", ((source,r) for r in invalid))
                self.db.execute("DELETE FROM retained_refs")
                self.db.execute("UPDATE observations SET processed=0 WHERE source!='watcher'")
                self.db.execute("UPDATE findings SET status='withdrawn' WHERE status='pending'")
            for item in batch["entries"]:
                if not all(isinstance(item.get(k), str) and item[k] for k in ("ref", "version")):
                    raise ValueError("invalid source identity")
                body = encoded({**item, "source": source})
                self.db.execute("""INSERT INTO observations(source,ref,version,entry)
                    VALUES (?,?,?,?) ON CONFLICT(source,ref,version) DO NOTHING""",
                    (source, item["ref"], item["version"], body))
            self.db.execute("UPDATE sources SET position=?,error=NULL,urgent=MAX(urgent,?) WHERE source=?",
                            (encoded(batch["position"]), int(bool(batch.get("urgent"))), source))

    def restrict_sources(self, allowed):
        removed = [row[0] for row in self.db.execute("SELECT source FROM sources") if row[0] not in allowed]
        if not removed:
            return
        with self.db:
            self.db.executemany("DELETE FROM sources WHERE source=?", ((s,) for s in removed))
            self.db.executemany("DELETE FROM observations WHERE source=?", ((s,) for s in removed))
            self.db.execute("DELETE FROM retained_refs")
            self.db.execute("UPDATE observations SET processed=0 WHERE source!='watcher'")
            self.db.execute("UPDATE state SET history='[]',checkpoint='',next_check=NULL")
            self.db.execute("UPDATE findings SET status='withdrawn' WHERE status='pending'")
        self.sync_file()

    def failed(self, source, code):
        with self.db:
            self.db.execute("""INSERT INTO sources(source,error) VALUES(?,?)
                ON CONFLICT(source) DO UPDATE SET error=excluded.error""", (source, code))

    def current_ref(self, key, *, allow_baseline=True):
        try:
            source, ref, version = json.loads(key)
        except (ValueError, TypeError):
            return False
        if source == "watcher":
            return False
        row = self.db.execute("SELECT version,entry FROM observations WHERE source=? AND ref=? ORDER BY seq DESC LIMIT 1",
                              (source, ref)).fetchone()
        if not row or row["version"] != version:
            return False
        item = json.loads(row["entry"])
        return not (item.get("removed") or item.get("change", {}).get("op") == "remove"
                    or (not allow_baseline and item.get("baseline")))

    def evidence(self, finding):
        """Срок перепроверки не разрешает публикацию. Учитываем все связанные источники."""
        if (finding.get("kind") not in ("urgent_change", "requested_reminder")
                or not isinstance(finding.get("why_now"), str) or not finding["why_now"].strip()
                or not personal_text(finding.get("text")) or not finding.get("refs")):
            return []
        items = []
        for key in finding["refs"]:
            if not self.current_ref(key):
                return []
            row = self.db.execute("SELECT entry FROM observations WHERE source=? AND ref=? AND version=?",
                                  json.loads(key)).fetchone()
            item = json.loads(row[0])
            if item["source"] == "timeline":
                change = item.get("change", {})
                if change.get("layer") != "near" or not change.get("event"):
                    return []
            items.append(item)
        # Модель может сослаться только на беседу. Проверяем обратные ссылки из календаря.
        discussions = {item["ref"] for item in items if item["source"] == "dialogues"}
        if discussions:
            rows = self.db.execute("""SELECT entry FROM observations WHERE source='timeline'
                AND seq IN (SELECT MAX(seq) FROM observations WHERE source='timeline' GROUP BY ref)""")
            for row in rows:
                linked = json.loads(row[0])
                change = linked.get("change", {})
                if change.get("event", {}).get("ref") in discussions:
                    if change.get("layer") != "near":
                        return []
                    if linked not in items:
                        items.append(linked)
        if all(item.get("baseline") for item in items):
            return []
        return items

    def dialogue_revision(self):
        return self.db.execute("SELECT max(seq) FROM observations WHERE source='dialogues'").fetchone()[0]

    def following(self, items):
        """Добавить ответы и отмены независимо от того, какие ссылки выбрала модель."""
        start = min(self.db.execute("SELECT min(seq) FROM observations WHERE source='dialogues' AND ref=?",
                                    (item["ref"],)).fetchone()[0] for item in items)
        for row in self.db.execute("""SELECT entry FROM observations WHERE source='dialogues'
                AND seq>? AND ref GLOB 'M[0-9]*' ORDER BY seq""", (start,)):
            yield json.loads(row[0])["summary"]

    def reserve_candidate(self, ident):
        """Старую очередь и прежние версии сверяем до создания темы."""
        row = self.db.execute("SELECT payload FROM findings WHERE id=? AND status='pending'", (ident,)).fetchone()
        if row:
            finding = json.loads(row[0])
            if (finding.get("reviewed") is True and "dialogue_revision" in finding
                    and (self.preference_revision is None or
                         finding.get("preference_revision") == self.preference_revision())
                    and finding["dialogue_revision"] == self.dialogue_revision() and self.evidence(finding)):
                return finding
            with self.db:
                self.db.execute("UPDATE findings SET status='withdrawn' WHERE id=? AND status='pending'", (ident,))
        return None

    def pending(self):
        return self.db.execute("SELECT seq,entry FROM observations WHERE processed=0 ORDER BY seq")

    def checkpoint(self):
        return (self.root / "WATCHER_STATE.md").read_text(encoding="utf-8")

    def sync_file(self):
        """После остановки между commit и rename достроить файл по зафиксированному состоянию."""
        with (self.root / "checkpoint.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            self._sync_file()

    def _sync_file(self):
        path = self.root / "WATCHER_STATE.md"
        content = self.state()["checkpoint"]
        if path.is_file() and path.read_text(encoding="utf-8") == content:
            return
        with NamedTemporaryFile("w", encoding="utf-8", dir=self.root, delete=False) as temp:
            temp.write(content)
            temp.flush()
            os.fsync(temp.fileno())
        os.replace(temp.name, path)
        directory = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(directory)
        finally:
            os.close(directory)

    def complete(self, processed, history, checkpoint, next_check, findings, window, slot):
        with self.db:
            for seq in processed:
                row = self.db.execute("SELECT source,ref,version FROM observations WHERE seq=?", (seq,)).fetchone()
                self.db.execute("INSERT OR IGNORE INTO retained_refs VALUES(?)", (encoded(list(row)),))
            self.db.executemany("UPDATE observations SET processed=1 WHERE seq=?", ((seq,) for seq in processed))
            for item in findings:
                # Старые ID зависели от текста. Не повторять прежнюю передачу при смене формулировки.
                keys = delivery_refs(item["refs"])
                existing = self.db.execute("SELECT payload FROM findings WHERE status IN ('pending','transferring','accepted')")
                if any(delivery_refs(json.loads(row[0])["refs"]) == keys for row in existing):
                    continue
                ident = hashlib.sha256(encoded([self.instance, sorted(item["refs"]), item["text"]]).encode()).hexdigest()
                self.db.execute("INSERT OR IGNORE INTO findings VALUES(?,?, 'pending',NULL)",
                                (ident, encoded(item)))
            self.db.execute("""UPDATE state SET checkpoint=?,history=?,next_check=?,
                              window=COALESCE(?,window),last_slot=? WHERE singleton=1""",
                            (checkpoint, encoded(history), next_check, window, slot))
            self.db.execute("""UPDATE sources SET urgent=0 WHERE NOT EXISTS
                (SELECT 1 FROM observations WHERE processed=0 AND source=sources.source)""")
        self.sync_file()

    def ready(self):
        return [dict(row) for row in self.db.execute(
            "SELECT id,payload FROM findings WHERE status='pending' ORDER BY rowid LIMIT 1")]

    def begin_delivery(self, ident):
        with self.db:
            self.db.execute("BEGIN IMMEDIATE")
            if self.reserve_candidate(ident) is None:
                return False
            return self.db.execute("UPDATE findings SET status='transferring' WHERE id=? AND status='pending'",
                                   (ident,)).rowcount == 1

    def receipt(self, ident, receipt):
        """Неизвестная попытка сохраняет состояние до сверки. Только явный отказ разрешает повтор."""
        with self.db:
            status = "accepted" if receipt["accepted"] else "pending"
            changed = self.db.execute("UPDATE findings SET status=?,receipt=? WHERE id=? AND status='transferring'",
                                      (status, encoded(receipt), ident)).rowcount
            if changed and receipt["accepted"]:
                entry = {"source":"watcher","ref":ident,"version":"accepted",
                         "summary":"Находка принята личной темой Брая","finding_id":ident}
                self.db.execute("INSERT OR IGNORE INTO observations(source,ref,version,entry) VALUES(?,?,?,?)",
                                ("watcher",ident,"accepted",encoded(entry)))
