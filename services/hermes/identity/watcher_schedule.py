# ABOUTME: Распределяет разрешённые личные профили DEV и RELEASE по окну запуска Watcher.
# ABOUTME: Сохраняет общий реестр источников и привязки, передаёт находки только через личный worker.
import asyncio
import json
import logging
import time
from .notifications import NotificationTopics

# AIDEV-NOTE: По этой строке установщик отличает совместимый пакет от прежней версии для отката.
RELEASE_WATCHER = 1
WINDOW = 25 * 60
ROLES = ("user", "admin", "creator")


class WatcherSchedule:
    def __init__(self, resolver):
        self.host = resolver
        self.db = resolver.ledger.db
        self.topics = NotificationTopics(resolver.ledger, lambda: resolver.adapter._bot,
                                        resolver._account, watcher=True,
                                        record_title=resolver.record_topic_title)
        self.tasks = {}
        self.finished = {}
        self.attempted = {}
        self.members = {}
        self.epoch = None
        self.db.executescript("""
            CREATE TABLE IF NOT EXISTS sys_watcher_sources(
              id TEXT PRIMARY KEY, version INTEGER NOT NULL, endpoint TEXT NOT NULL,
              poll TEXT NOT NULL, details TEXT NOT NULL, priority INTEGER NOT NULL, mandatory INTEGER NOT NULL);
            INSERT OR IGNORE INTO sys_watcher_sources VALUES
              ('dialogues',1,'brai','dialogues_exchange','["topic_get","dialogue_get","read_many"]',1,1),
              ('timeline',1,'brai','timeline_turn','["timeline_get"]',2,1);
            CREATE TABLE IF NOT EXISTS watcher_connections(
              owner TEXT NOT NULL, source TEXT NOT NULL, enabled INTEGER NOT NULL, PRIMARY KEY(owner,source));
            CREATE TABLE IF NOT EXISTS watcher_profiles(
              owner TEXT PRIMARY KEY,last_human REAL,next_check REAL);
        """)

    def note_human(self, profile, timestamp):
        owner = self.host.ledger.owner(profile)
        self.db.execute("""INSERT INTO watcher_profiles(owner,last_human) VALUES(?,?)
            ON CONFLICT(owner) DO UPDATE SET last_human=max(COALESCE(last_human,0),excluded.last_human)""",
            (owner, timestamp))

    def refresh(self, profiles):
        now = time.time()
        epoch = int(now // WINDOW) * WINDOW
        allowed = {self.host.ledger.owner(p):p for p in profiles if p.get("role") in ROLES}
        if epoch != self.epoch:
            cold = self.epoch is None
            self.epoch = epoch
            self.attempted.clear()
            self.finished = {k:v for k,v in self.finished.items() if k in allowed}
            self.members = {k:epoch + WINDOW * i / len(allowed) for i,k in enumerate(sorted(allowed))}
            if cold:
                # После рестарта не запускать пачкой все прошедшие в этом окне слоты.
                self.finished.update({k:v for k,v in self.members.items() if v < now})
        for owner, slot in self.members.items():
            if owner not in allowed or owner in self.tasks:
                continue
            profile = allowed[owner]
            row = self.db.execute("SELECT next_check FROM watcher_profiles WHERE owner=?", (owner,)).fetchone()
            due = row[0] if row else None
            when = slot if self.finished.get(owner) != slot else None
            if due is not None and self.attempted.get(owner) != due:
                when = min(when, due) if when is not None else due
            if when is None or when >= epoch + WINDOW:
                continue
            task = asyncio.create_task(self.run(profile, slot, when, due))
            self.tasks[owner] = task
            def done(future, key=owner):
                self.tasks.pop(key, None)
                if not future.cancelled() and future.exception():
                    logging.getLogger(__name__).warning("WATCHER_CHECK_FAILED error=%s", type(future.exception()).__name__)
            task.add_done_callback(done)

    def catalog(self, owner):
        return [{"id":r[0],"poll":r[1],"details":json.loads(r[2]),"endpoint":r[3]} for r in self.db.execute(
            """SELECT s.id,s.poll,s.details,s.endpoint FROM sys_watcher_sources s JOIN watcher_connections c
               ON c.source=s.id WHERE c.owner=? AND c.enabled=1 ORDER BY s.priority,s.id""",(owner,))]

    async def close(self):
        for task in tuple(self.tasks.values()):
            task.cancel()
        await asyncio.gather(*tuple(self.tasks.values()), return_exceptions=True)

    async def run(self, profile, slot, when, due):
        await asyncio.sleep(max(0, when-time.time()))
        if self.host._startup_held() or getattr(self.host.release_gate, "operation", None) is not None:
            return
        owner = self.host.ledger.owner(profile)
        regular = time.time() >= slot
        if regular:
            self.finished[owner] = slot
        if due is not None and due <= time.time():
            self.attempted[owner] = due
        current = await self.host.watcher_account(profile)
        if not current or current.get("role") not in ROLES or current.get("generation") != profile.get("generation"):
            return
        profile = current
        chat = str(profile["telegramId"])
        self.db.execute("INSERT OR IGNORE INTO watcher_profiles(owner) VALUES(?)", (owner,))
        self.db.execute("""INSERT OR IGNORE INTO watcher_connections(owner,source,enabled)
            SELECT ?,id,1 FROM sys_watcher_sources WHERE mandatory=1""", (owner,))
        catalog = self.catalog(owner)
        last, = self.db.execute("SELECT last_human FROM watcher_profiles WHERE owner=?", (owner,)).fetchone()
        peer = await self.host._bridge(profile).connect()
        async def call(request):
            return await peer.call("watcher.call", {"owner":profile["userId"],"request":request}, timeout=None)
        async def transfer(ident, thread="", finding=None, query=False):
            return await peer.call("watcher.handoff", {"owner":profile["userId"],"ident":ident,
                                   "thread":thread,"finding":finding,"query":query,"chat":chat}, timeout=None)
        result = await call({"operation":"tick","slot":slot if regular else when,"last_human":last,"timezone":"UTC","catalog":catalog})
        if result.get("status") not in ("quiet","analyzed","waiting"):
            return
        self.db.execute("UPDATE watcher_profiles SET next_check=? WHERE owner=?", (result.get("due"),owner))
        for ident in result.get("uncertain", []):
            state = (await transfer(ident, query=True))["state"]
            if state in ("accepted", "absent"):
                await call({"operation":"receipt","id":ident,"receipt":{"accepted":state=="accepted"}})
        for item in result.get("outgoing", []):
            # Read rights and the account may change while the profile model runs.
            current = await self.host._account(profile, chat)
            if current.get("role") not in ROLES or current.get("generation") != profile.get("generation"):
                return
            current_catalog = self.catalog(owner)
            if (await call({"operation":"begin","id":item["id"],"catalog":current_catalog}))["reserved"]:
                thread = await self.topics.ensure(profile, chat, validate=True)
                self.host.authorize_delivery(profile, "send", {"chat_id":chat,"metadata":{"thread_id":thread}})
                finding = json.loads(item["payload"])
                current = await self.host._account(profile, chat)
                allowed = {source["id"] for source in self.catalog(owner)}
                if (current.get("role") not in ROLES or current.get("generation") != profile.get("generation")
                        or any(json.loads(ref)[0] not in allowed for ref in finding["refs"])):
                    await call({"operation":"receipt","id":item["id"],"receipt":{"accepted":False}})
                    continue
                outcome = await transfer(item["id"], thread, finding)
                if outcome["state"] in ("accepted", "blocked"):
                    await call({"operation":"receipt","id":item["id"],"receipt":{"accepted":outcome["state"]=="accepted"}})
