# ABOUTME: Управляет пользовательскими файлами Hermes через Artifacts независимо от канала.
# ABOUTME: Локально хранит только временные байты и служебные receipts наборов и доставки.
from __future__ import annotations

from contextlib import contextmanager
import fcntl
import asyncio
from hashlib import sha256
import json
import logging
import re
import os
from pathlib import Path
import shutil
import sqlite3
import stat
import threading
import uuid

from .identity import delivery_name, matches_reference, result_reference, retire_cache_file, worker_cache_directory


class FileError(Exception):
    """Безопасный код ошибки файловой операции без содержимого и адресов."""


class FileMaterializationError(FileError):
    """Ошибка чтения конкретного артефакта в закреплённом наборе."""

    def __init__(self, artifact_id, code):
        super().__init__(code)
        self.artifact_id = artifact_id


def canonical(value):
    """Сериализовать identity одинаково после перезапуска."""
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def key(value):
    """Получить ограниченный непрозрачный ключ операции."""
    return sha256(canonical(value).encode()).hexdigest()


def artifact_id(value):
    """Принимать только UUID, независимо от регистра входа."""
    try:
        return str(uuid.UUID(value))
    except (ValueError, TypeError, AttributeError):
        raise FileError("INVALID_ARTIFACT_ID") from None


class FileStore:
    """Общая файловая граница одного owner; backend выполняет только files.* RPC."""

    def __init__(self, root, cache, owner, backend, read_roots=(), service_roots=()):
        """Подготовить service metadata и временную рабочую область, не сканируя профиль."""
        self.root, self.cache, self.owner = Path(root), Path(cache), owner
        self.backend = backend
        self._locks = threading.local()
        if not owner or not self.root.is_absolute() or not self.cache.is_absolute():
            raise FileError("FILES_CONFIG_INVALID")
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.cache.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.root.resolve() != self.root or self.cache.resolve() != self.cache:
            raise FileError("UNSAFE_FILES_ROOT")
        root_info = self.root.stat(follow_symlinks=False)
        self._reply_root_identity = (root_info.st_dev, root_info.st_ino)
        self.work = self.root / "work"
        self.work.mkdir(mode=0o700, exist_ok=True)
        self.read_roots = tuple(Path(p).resolve() for p in (*read_roots, self.work, self.cache))
        self.service_roots = tuple(Path(p).resolve() for p in service_roots)
        self.temporary_roots = (self.work, self.cache)
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            has_settings = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='settings'").fetchone()
            if has_settings:
                owners = [row[0] for row in db.execute("SELECT owner FROM settings")]
                if owners and owners != [owner]:
                    raise FileError("OWNER_MISMATCH")
            has_hold = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='legacy_recovery_review'").fetchone()
            if not has_hold:
                db.execute("CREATE TABLE legacy_recovery_review (identity TEXT PRIMARY KEY)")
                has_items = db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='items'").fetchone()
                if has_items:
                    for row in db.execute("SELECT i.identity, i.source, g.admitted FROM items i JOIN groups g ON g.identity=i.group_key"):
                        if (json.loads(row['source']).get('platform') == 'telegram'
                                and row['identity'] not in json.loads(row['admitted'] or '[]')):
                            db.execute("INSERT INTO legacy_recovery_review VALUES (?)", (row['identity'],))
                    count = db.execute("SELECT count(*) FROM legacy_recovery_review").fetchone()[0]
                    if count:
                        logging.getLogger(__name__).warning('BRAI_FILES_LEGACY_REVIEW_REQUIRED count=%d', count)
            db.commit()
            schema = """
                CREATE TABLE IF NOT EXISTS settings (owner TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS items (
                  identity TEXT PRIMARY KEY, group_key TEXT NOT NULL, source TEXT NOT NULL,
                  position INTEGER NOT NULL, caption TEXT NOT NULL, path TEXT NOT NULL,
                  artifact TEXT, ref TEXT);
                CREATE TABLE IF NOT EXISTS groups (identity TEXT PRIMARY KEY, admitted TEXT);
                CREATE TABLE IF NOT EXISTS admissions (identity TEXT PRIMARY KEY, route TEXT NOT NULL, groups TEXT NOT NULL, state TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS deliveries (identity TEXT PRIMARY KEY, payload TEXT NOT NULL, state TEXT NOT NULL, receipts TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS delivery_latest (fingerprint TEXT PRIMARY KEY, identity TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS leases (operation TEXT NOT NULL, artifact TEXT NOT NULL, pid INTEGER NOT NULL, started TEXT NOT NULL, PRIMARY KEY(operation, artifact));
                CREATE TABLE IF NOT EXISTS retired_artifacts (artifact TEXT PRIMARY KEY);
                CREATE TABLE IF NOT EXISTS aliases (path TEXT PRIMARY KEY, artifact TEXT NOT NULL, ref TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS publications (identity TEXT PRIMARY KEY, path TEXT NOT NULL, confirmed INTEGER NOT NULL DEFAULT 0);
                CREATE TABLE IF NOT EXISTS routes (group_key TEXT PRIMARY KEY, route TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS tasks (identity TEXT PRIMARY KEY, operation TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS jobs (identity TEXT PRIMARY KEY, operation TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS cleanup_scopes (operation TEXT NOT NULL, scope TEXT NOT NULL, PRIMARY KEY(operation,scope));
                CREATE TABLE IF NOT EXISTS workspace_bindings (operation TEXT PRIMARY KEY, workspace TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS conversation_workspaces (workspace TEXT PRIMARY KEY);
            """
            # Декларации схемы не меняются; граница транзакции задаётся отдельно.
            # executescript() здесь нельзя: он неявно завершает текущий BEGIN.
            db.execute("BEGIN IMMEDIATE")
            statement = ""
            for character in schema:
                statement += character
                if character == ";" and sqlite3.complete_statement(statement):
                    db.execute(statement)
                    statement = ""
            if statement.strip():
                raise FileError("SCHEMA_INIT_INCOMPLETE")
            owners = [row[0] for row in db.execute("SELECT owner FROM settings")]
            if owners and owners != [owner]:
                raise FileError("OWNER_MISMATCH")
            db.execute("INSERT OR IGNORE INTO settings VALUES (?)", (owner,))

    @contextmanager
    def _reply_directory(self):
        """Закрепить исходный каталог профиля для всех операций с настройкой."""
        try:
            directory = os.open(self.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError as error:
            raise FileError('REPLY_MODE_DIRECTORY_INVALID') from error
        try:
            info = os.fstat(directory)
            if (info.st_dev, info.st_ino) != self._reply_root_identity:
                raise FileError('REPLY_MODE_DIRECTORY_INVALID')
            yield directory
        finally:
            os.close(directory)

    def reply_mode(self, source, *, experiment=False):
        """Вернуть сохранённый режим конкретного участника, чата и темы."""
        prefix = 'reply-mode-video-default-' if experiment else 'reply-mode-'
        name = prefix + key(source) + '.json'
        with self._reply_directory() as directory:
            try:
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            except FileNotFoundError:
                return None
            except OSError as error:
                raise FileError('INVALID_REPLY_MODE') from error
            try:
                with os.fdopen(fd, 'r', encoding='utf-8') as handle:
                    if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
                        raise FileError('INVALID_REPLY_MODE')
                    value = json.load(handle)
            except (OSError, ValueError, UnicodeError) as error:
                raise FileError('INVALID_REPLY_MODE') from error
        if (not isinstance(value, dict) or set(value) != {'version', 'owner', 'mode'}
                or type(value['version']) is not int or value['version'] != 1
                or value['owner'] != self.owner or value['mode'] not in ('voice', 'video_note', 'off')):
            raise FileError('INVALID_REPLY_MODE')
        return value['mode']

    def set_reply_mode(self, source, mode, *, experiment=False):
        """Сохранить подтверждённый формат ответа для одного источника."""
        if mode not in ('voice', 'video_note', 'off'):
            raise FileError('INVALID_REPLY_MODE')
        identity = key(source)
        # AIDEV-NOTE: Прежнее имя сохраняет состояние для отката. Новый выбор
        # действует после включения эксперимента, в том числе после его повторного выпуска.
        prefix = 'reply-mode-video-default-' if experiment else 'reply-mode-'
        target = prefix + identity + '.json'
        temporary = '.reply-mode-' + uuid.uuid4().hex
        with self._reply_directory() as directory:
            lock_name = 'lock-' + key(['reply-mode', identity])
            try:
                lock_fd = os.open(lock_name, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                                  0o600, dir_fd=directory)
            except OSError as error:
                raise FileError('REPLY_MODE_LOCK_INVALID') from error
            try:
                info = os.fstat(lock_fd)
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise FileError('REPLY_MODE_LOCK_INVALID')
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
                replaced = False
                try:
                    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                                 0o600, dir_fd=directory)
                    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
                        json.dump({'version': 1, 'owner': self.owner, 'mode': mode}, handle, ensure_ascii=False)
                        handle.flush()
                        os.fsync(handle.fileno())
                    os.replace(temporary, target, src_dir_fd=directory, dst_dir_fd=directory)
                    replaced = True
                    os.fsync(directory)
                except OSError as error:
                    raise FileError('REPLY_MODE_COMMIT_UNKNOWN' if replaced else 'REPLY_MODE_WRITE_FAILED') from error
                finally:
                    try:
                        os.unlink(temporary, dir_fd=directory)
                    except FileNotFoundError:
                        pass
            finally:
                os.close(lock_fd)

    @contextmanager
    def db(self):
        """Открыть отдельную SQLite connection: потоки и процессы не делят transaction."""
        db = sqlite3.connect(self.root / "files.sqlite", timeout=30)
        db.row_factory = sqlite3.Row
        try:
            with db:
                yield db
        finally:
            db.close()

    @contextmanager
    def lock(self, identity, blocking=True):
        """Сериализовать один receipt между gateway, CLI и фоновыми процессами."""
        identity = key(identity)
        held = getattr(self._locks, 'held', {})
        if identity in held and not blocking:
            raise FileError("OPERATION_IN_PROGRESS")
        if identity in held:
            yield
            return
        path = self.root / ("lock-" + identity)
        with path.open("a") as handle:
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
            except BlockingIOError:
                raise FileError("OPERATION_IN_PROGRESS") from None
            self._locks.held = {**held, identity: True}
            try:
                yield
            finally:
                self._locks.held = held
                fcntl.flock(handle, fcntl.LOCK_UN)

    def call(self, method, args):
        """Не повторять RPC при ошибке или неизвестном исходе."""
        try:
            return self.backend.call(method, args, timeout=1800 if method in {"files.fetch", "files.publish"} else 30)
        except Exception as error:
            reason = str(error)
            diagnostic = getattr(error, 'diagnostic', None)
            if method == 'files.publish' and (reason == 'OWNER_QUOTA_EXCEEDED' or
                    isinstance(diagnostic, dict) and diagnostic.get('reason') == 'OWNER_QUOTA_EXCEEDED'):
                raise FileError('OWNER_QUOTA_EXCEEDED') from None
            logging.getLogger(__name__).warning('BRAI_FILE_RPC_FAILED method=%s code=%s', method,
                reason if re.fullmatch(r'[A-Z_]{1,80}', reason) else type(error).__name__)
            raise FileError("ARTIFACTS_UNAVAILABLE") from None

    def checked(self, result):
        """Проверить точный publisher cache path, размер и SHA-256 обычного файла."""
        try:
            aid = artifact_id(result["artifactId"])
            name = result["filename"]
            path = Path(result["localPath"])
            if (not name or Path(name).name != name or path != self.cache / aid / name
                    or path.resolve() != path or not stat.S_ISREG(path.lstat().st_mode)
                    or type(result["sizeBytes"]) is not int or not 0 <= result["sizeBytes"] <= 2**31):
                raise FileError("INVALID_FILE_RESULT")
            digest, size = sha256(), 0
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(65536), b""):
                    digest.update(chunk)
                    size += len(chunk)
                    if size > 2**31:
                        raise FileError("FILE_TOO_LARGE")
            if size != result["sizeBytes"] or digest.hexdigest() != result["sha256"]:
                raise FileError("HASH_MISMATCH")
            if not isinstance(result["mimeType"], str) or not result["mimeType"] or result["artifactId"] != aid:
                raise FileError("INVALID_FILE_RESULT")
            return {field: result[field] for field in ("artifactId", "filename", "mimeType", "sizeBytes", "sha256")}
        except (KeyError, TypeError, OSError):
            raise FileError("INVALID_FILE_RESULT") from None

    def confirm_retired(self, aid):
        """Only an owner-checked final Artifacts tombstone can be admitted by the coordinator."""
        aid = artifact_id(aid)
        metadata = self.call("files.get", {"artifactId": aid})
        if not isinstance(metadata, dict) or metadata.get("artifactId") != aid or metadata.get("status") != "deleted":
            return False
        with self.db() as db:
            db.execute("INSERT OR IGNORE INTO retired_artifacts VALUES (?)", (aid,))
        return metadata

    def retire_delivery_copies(self, aid):
        """Inspect reserved delivery slots as the worker after all writers have drained."""
        aid = artifact_id(aid)
        artifact = self.confirm_retired(aid)
        if not artifact:
            raise FileError("ARTIFACT_DELETE_NOT_CONFIRMED")
        results = {}
        delivery = self.cache / '.delivery'
        try:
            with worker_cache_directory(self.cache, '.delivery') as root:
                groups = os.listdir(root)
        except FileNotFoundError:
            return results
        for group in groups:
            if not re.fullmatch(r'[0-9a-f]{64}', group):
                continue
            try:
                with worker_cache_directory(self.cache, '.delivery', group) as directory:
                    for name in os.listdir(directory):
                        index = name.partition('-')[0]
                        if (re.fullmatch(r'0|[1-9][0-9]*', index) and artifact.get('filename')
                                and name == delivery_name(index, artifact)):
                            results[str(delivery / group / name)] = retire_cache_file(
                                directory, name, os.getuid(), artifact)
            except (FileNotFoundError, NotADirectoryError):
                continue
        return results

    def retired(self, aids):
        with self.db() as db:
            return any(db.execute("SELECT 1 FROM retired_artifacts WHERE artifact=?", (aid,)).fetchone()
                       for aid in aids)

    def fetch(self, aid):
        """Каждый доступ подтверждает ready/owner у publisher; локальный кэш не authority."""
        with self.lock("cache"):
            aid = artifact_id(aid)
            if self.retired((aid,)):
                raise FileError("ARTIFACT_DELETED")
            try:
                result = self.call("files.fetch", {"artifactId": aid})
            except FileError as unavailable:
                # The broker's metadata port verifies the owner and strips its internal ID.
                # Only a confirmed final tombstone is terminal for recovery.
                try:
                    deleted = self.confirm_retired(aid)
                except FileError:
                    raise unavailable
                if deleted:
                    raise FileError("ARTIFACT_DELETED") from None
                raise unavailable
            if result.get("artifactId") != aid:
                raise FileError("INVALID_FILE_RESULT")
            ref = self.checked(result)
            with self.db() as db:
                db.execute("INSERT OR REPLACE INTO aliases VALUES (?,?,?)", (result["localPath"], ref["artifactId"], canonical(ref)))
            return result

    def publish_pending(self, path, publication):
        """Сохранить повтор только для попыток с неизвестным исходом."""
        try:
            managed = self.managed_reference(path)
            if managed is not None:
                return self.fetch_path(managed)
            return self.call("files.publish", {"path": str(path), "requestId": "hermes-file:" + publication})
        except FileError as error:
            if str(error) in {'OWNER_QUOTA_EXCEEDED', 'ARTIFACT_DELETED'}:
                with self.db() as db:
                    db.execute("DELETE FROM publications WHERE identity=? AND confirmed=0", (publication,))
            raise

    def publish(self, path, identity):
        """Опубликовать конкретный файл, а не содержимое каталога; receipt переживает restart."""
        with self.lock("cache"):
            path = Path(path)
            managed = self.managed_reference(path)
            if managed is not None:
                return self.fetch_path(managed)
            resolved = path.resolve(strict=True)
            if not any(resolved.is_relative_to(root) for root in self.read_roots):
                raise FileError("READ_ROOT_DENIED")
            publication = key([self.owner, identity])
            with self.db() as db:
                db.execute("INSERT OR IGNORE INTO publications VALUES (?,?,0)", (publication, str(path)))
            result = self.publish_pending(path, publication)
            ref = self.checked(result)
            with self.db() as db:
                db.execute("UPDATE publications SET confirmed=1 WHERE identity=?", (publication,))
                db.execute("INSERT INTO aliases VALUES (?,?,?) ON CONFLICT(path) DO UPDATE SET artifact=excluded.artifact,ref=excluded.ref",
                           (str(path), ref["artifactId"], canonical(ref)))
                db.execute("INSERT OR REPLACE INTO aliases VALUES (?,?,?)", (result["localPath"], ref["artifactId"], canonical(ref)))
            return result

    def ingest(self, source, item_id, path, position=0, caption="", group_id=None, *, audio_mime="", chat_generation=None):
        """Сохранить элемент по исходной identity до сборки альбома; порядок не входит в ключ файла."""
        required = {"platform", "account", "chat", "thread", "sender"}
        if (set(source) != required or any(not isinstance(v, str) for v in source.values())
                or not source["platform"] or not source["account"] or not isinstance(item_id, str) or not item_id
                or type(position) is not int or position < 0 or not isinstance(caption, str)):
            raise FileError("INVALID_SOURCE")
        identity = key([self.owner, source, item_id])
        group = key([self.owner, source, group_id if group_id is not None else item_id])
        with self.lock(identity), self.lock("cache"):
            with self.db() as db:
                row = db.execute("SELECT * FROM items WHERE identity=?", (identity,)).fetchone()
                if row and (row["group_key"] != group or row["caption"] != caption):
                    raise FileError("SOURCE_CONFLICT")
                db.execute("INSERT OR IGNORE INTO groups(identity) VALUES (?)", (group,))
                origin = {**source, "itemId": item_id, "sourceGroupId": group_id}
                if audio_mime:
                    origin['audioMime'] = audio_mime
                if chat_generation is not None:
                    origin['chatGeneration'] = chat_generation
                db.execute("INSERT OR IGNORE INTO items VALUES (?,?,?,?,?,?,NULL,NULL)",
                           (identity, group, canonical(origin), position, caption, str(path)))
                if row and audio_mime:
                    previous = json.loads(row['source'])
                    if 'audioMime' not in previous:
                        db.execute('UPDATE items SET source=? WHERE identity=?',
                                   (canonical({**previous, 'audioMime': audio_mime}), identity))
                artifact = row["artifact"] if row else None
                previous_path = None
                if row and not artifact:
                    publication = key([self.owner, ["input", identity]])
                    pending = db.execute("SELECT path, confirmed FROM publications WHERE identity=?", (publication,)).fetchone()
                    if pending:
                        # AIDEV-NOTE: Точный повтор использует старый результат или snapshot с его именем.
                        alias = db.execute("SELECT artifact FROM aliases WHERE path=?", (pending["path"],)).fetchone()
                        if pending["confirmed"] and alias:
                            artifact = alias["artifact"]
                        elif Path(pending["path"]).is_file():
                            previous_path = pending["path"]
            result = self.fetch(artifact) if artifact else self.publish(previous_path or path, ["input", identity])
            ref = self.checked(result)
            with self.db() as db:
                db.execute("UPDATE items SET artifact=?,ref=? WHERE identity=?", (ref["artifactId"], canonical(ref), identity))
            return {"groupId": group, "itemId": identity, "file": ref, "localPath": result["localPath"]}

    def admit(self, group, *, defer=False):
        """Вернуть только новую готовую версию набора; прежнюю работу не запускать снова."""
        with self.lock(group):
            with self.db() as db:
                rows = db.execute("SELECT * FROM items WHERE group_key=? ORDER BY position, identity", (group,)).fetchall()
                if not rows:
                    raise FileError("INCOMPLETE_FILE_SET")
                rows = [row for row in rows if not db.execute(
                    "SELECT 1 FROM legacy_recovery_review WHERE identity=?", (row['identity'],)).fetchone()]
                if not rows:
                    return {"groupId": group, "duplicate": True, "items": []}
                if any(not row["artifact"] for row in rows):
                    raise FileError("INCOMPLETE_FILE_SET")
                state = db.execute("SELECT admitted FROM groups WHERE identity=?", (group,)).fetchone()
                version = key([row["identity"] for row in rows])
                previous = json.loads(state[0]) if state[0] else []
                current = [row["identity"] for row in rows]
                added = [row for row in rows if row["identity"] not in previous]
                if not added:
                    return {"groupId": group, "version": version, "duplicate": True, "items": []}
                for row in rows:
                    self.fetch(row["artifact"])
                if not defer:
                    db.execute("UPDATE groups SET admitted=? WHERE identity=?", (canonical(current), group))
            return {"groupId": group, "version": version, "duplicate": False, "supplement": bool(previous),
                    "_previous": previous, "_current": current,
                    "items": [{"file": json.loads(row["ref"]), "caption": row["caption"], "source": json.loads(row["source"])} for row in added]}

    def prepare_admission(self, source, message_id, sets):
        """Сохранить состав до запуска агента; готовые bytes и leases уже проверены."""
        groups = [{"id": item["groupId"], "previous": item["_previous"], "current": item["_current"]}
                  for item in sets if not item["duplicate"]]
        if not groups:
            return None
        route = key([self.owner, source, str(message_id)])
        ticket = key([route, groups])
        with self.db() as db:
            db.execute("INSERT OR IGNORE INTO admissions VALUES (?,?,?,'pending')", (ticket, route, canonical(groups)))
            row = db.execute("SELECT state FROM admissions WHERE identity=?", (ticket,)).fetchone()
            if row["state"] != "pending":
                raise FileError("FILE_SET_ALREADY_ADMITTED")
        return ticket

    def commit_admission(self, source, message_id, *, ticket=None):
        """Атомарно передать готовые наборы агенту; повторная передача запрещена."""
        if not message_id:
            return False
        route = key([self.owner, source, str(message_id)])
        with self.db() as db:
            db.execute("BEGIN IMMEDIATE")
            if ticket is None:
                rows = db.execute("SELECT * FROM admissions WHERE route=? AND state='pending'", (route,)).fetchall()
            else:
                rows = db.execute("SELECT * FROM admissions WHERE route=? AND identity=? AND state='pending'",
                                  (route, ticket)).fetchall()
                if not rows:
                    raise FileError("FILE_SET_ALREADY_ADMITTED")
            if len(rows) > 1:
                raise FileError("FILE_SET_ADMISSION_CONFLICT")
            if not rows:
                if db.execute("SELECT 1 FROM admissions WHERE route=? AND state='committed'", (route,)).fetchone():
                    raise FileError("FILE_SET_ALREADY_ADMITTED")
                return False
            row = rows[0]
            groups = json.loads(row["groups"])
            for item in groups:
                current = db.execute("SELECT admitted FROM groups WHERE identity=?", (item["id"],)).fetchone()
                if current is None or (json.loads(current[0]) if current[0] else []) != item["previous"]:
                    raise FileError("FILE_SET_ADMISSION_CONFLICT")
            for item in groups:
                db.execute("UPDATE groups SET admitted=? WHERE identity=?", (canonical(item["current"]), item["id"]))
            db.execute("UPDATE admissions SET state='committed' WHERE identity=?", (row["identity"],))
            # Старые подготовки больше не должны блокировать восстановление набора.
            pending = db.execute("SELECT identity,groups FROM admissions WHERE route=? AND state='pending'", (route,)).fetchall()
            completed = {item["id"]: set(item["current"]) for item in groups}
            for candidate in pending:
                other = json.loads(candidate["groups"])
                if all(item["id"] in completed and set(item["current"]) <= completed[item["id"]] for item in other):
                    db.execute("UPDATE admissions SET state='superseded' WHERE identity=?", (candidate["identity"],))
        return True

    def direct_delivery_identity(self, fingerprint):
        """Не создавать новую попытку для совпадающей неопределённой прямой отправки."""
        with self.db() as db:
            row = db.execute("SELECT identity FROM delivery_latest WHERE fingerprint=?", (fingerprint,)).fetchone()
            identity = row["identity"] if row else None
            previous = db.execute("SELECT state FROM deliveries WHERE identity=?", (identity,)).fetchone() if identity else None
            if identity is None or (previous and previous["state"] == "sent"):
                identity = key([self.owner, "direct", fingerprint, str(uuid.uuid4())])
                db.execute("INSERT INTO delivery_latest VALUES (?,?) ON CONFLICT(fingerprint) DO UPDATE SET identity=excluded.identity",
                           (fingerprint, identity))
            return identity


    def managed_reference(self, path):
        try:
            direct = result_reference(self.cache, path)
            return direct if direct is not None else result_reference(self.cache, Path(path).resolve())
        except (ValueError, OSError, RuntimeError) as error:
            raise FileError("INVALID_FILE_REFERENCE") from error

    def fetch_path(self, managed):
        result = self.fetch(managed[0])
        if not matches_reference(managed, result):
            raise FileError("FILE_REFERENCE_MISMATCH")
        return result

    def resolve(self, path, identity):
        """Восстановить старую ссылку или сохранить явно выбранный результат обработки."""
        path = str(Path(path).absolute())
        managed = self.managed_reference(path)
        if managed is not None:
            return self.fetch_path(managed)
        with self.db() as db:
            row = db.execute("SELECT artifact FROM aliases WHERE path=?", (path,)).fetchone()
        if row:
            # Рабочая копия могла измениться: прежний ID допустим только для тех же байтов.
            result = self.fetch(row[0])
            if not Path(path).exists() or Path(path) == Path(result["localPath"]):
                return result
            digest = sha256()
            with open(path, "rb") as stream:
                for chunk in iter(lambda: stream.read(65536), b""):
                    digest.update(chunk)
            if digest.hexdigest() == result["sha256"]:
                return result
        candidate = Path(path)
        if candidate.parent.parent == self.cache:
            return self.fetch(artifact_id(candidate.parent.name))
        return self.publish(path, [identity, "revision", digest.hexdigest()] if row else identity)

    def bind_workspace(self, operation, identity):
        """Bind one turn to its authenticated conversation workspace."""
        with self.db() as db:
            workspace = key([self.owner, identity])
            db.execute("INSERT OR IGNORE INTO conversation_workspaces VALUES (?)", (workspace,))
            db.execute("INSERT INTO workspace_bindings VALUES (?,?)", (operation, workspace))

    def workspace(self, operation):
        """Создать изолированный cwd операции или привязанной беседы."""
        with self.db() as db:
            row = db.execute("SELECT workspace FROM workspace_bindings WHERE operation=?", (operation,)).fetchone() if isinstance(operation, str) else None
        path = self.work / (row[0] if row else key([self.owner, operation]))
        path.mkdir(mode=0o700, exist_ok=True)
        info = path.lstat()
        if (path.resolve() != path or not stat.S_ISDIR(info.st_mode)
                or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) & 0o077):
            raise FileError("UNSAFE_WORKSPACE")
        return path

    @contextmanager
    def materialize(self, refs, operation):
        """Закрепить весь набор до первого send и освободить leases только после доставки."""
        aids = [artifact_id(ref["artifactId"]) for ref in refs]
        token = key([self.owner, operation, str(uuid.uuid4())])
        files = []
        with self.lock("cache"):
            with self.db() as db:
                for aid in set(aids):
                    db.execute("INSERT OR IGNORE INTO leases VALUES (?,?,?,?)", (token, aid, os.getpid(), process_start(os.getpid())))
            try:
                for aid, ref in zip(aids, refs):
                    try:
                        file = self.fetch(aid)
                        if any(ref.get(field) is not None and ref[field] != file[field]
                               for field in ("artifactId", "filename", "sizeBytes", "sha256", "mimeType")):
                            raise FileError("FILE_REFERENCE_MISMATCH")
                    except FileError as error:
                        raise FileMaterializationError(aid, str(error)) from error
                    except (FileNotFoundError, json.JSONDecodeError) as error:
                        raise FileMaterializationError(aid, "FILE_UNAVAILABLE") from error
                    files.append(file)
            except Exception:
                with self.db() as db:
                    db.execute("DELETE FROM leases WHERE operation=?", (token,))
                raise
        try:
            yield files
        finally:
            with self.lock("cache"):
                with self.db() as db:
                    db.execute("DELETE FROM leases WHERE operation=?", (token,))

    def cleanup(self, operation, cache=True):
        """Удалить только свою завершённую рабочую область и незакреплённые подтверждённые кэши."""
        if not cache:
            with self.db() as db:
                if db.execute("SELECT 1 FROM deliveries WHERE identity=? AND state='unknown'", (operation if isinstance(operation, str) else key(operation),)).fetchone():
                    return
                pending = [row[0] for row in db.execute("SELECT path FROM items WHERE artifact IS NULL UNION SELECT path FROM publications WHERE confirmed=0")]
            work = self.work / key([self.owner, operation])
            if (not workspace_in_use(work) and work.exists()
                    and not any(Path(path).is_relative_to(work) for path in pending)):
                shutil.rmtree(work)
            return
        with self.lock("cache"):
            with self.db() as db:
                if db.execute("SELECT 1 FROM deliveries WHERE identity=? AND state='unknown'", (operation if isinstance(operation, str) else key(operation),)).fetchone():
                    return
                pending = {row[0] for row in db.execute("SELECT path FROM items WHERE artifact IS NULL UNION SELECT path FROM publications WHERE confirmed=0")}
                for row in db.execute("SELECT DISTINCT operation, pid, started FROM leases").fetchall():
                    if process_start(row["pid"]) != row["started"]:
                        db.execute("DELETE FROM leases WHERE operation=?", (row["operation"],))
                leased = {row[0] for row in db.execute("SELECT artifact FROM leases")}
                retired = {row[0] for row in db.execute("SELECT artifact FROM retired_artifacts")}
                retired_paths = {row[0] for row in db.execute("SELECT path FROM aliases JOIN retired_artifacts USING(artifact)")}
                cached = db.execute("SELECT artifact, ref FROM aliases UNION SELECT artifact, ref FROM items "
                                    "WHERE artifact IS NOT NULL AND ref IS NOT NULL").fetchall()
            work = self.work / key([self.owner, operation])
            if workspace_in_use(work):
                return
            if not any(Path(path).is_relative_to(work) for path in pending):
                shutil.rmtree(work, ignore_errors=False) if work.exists() else None
            with self.db() as db:
                originals = db.execute("SELECT path, ref FROM items WHERE artifact IS NOT NULL AND ref IS NOT NULL "
                                       "UNION SELECT p.path, a.ref FROM publications p JOIN aliases a ON a.path=p.path "
                                       "WHERE p.confirmed=1").fetchall()
                retained = [self.work / row[0] for row in db.execute("SELECT workspace FROM conversation_workspaces")]
            # AIDEV-NOTE: allowedReadRoots не даёт права удаления. Только специально
            # объявленные временные каталоги; старые пользовательские пути миграции сохраняются.
            for row in originals:
                original = row['path']
                path = Path(original)
                if (original not in retired_paths and original not in pending and path.is_absolute() and path.exists() and not path.is_symlink()
                        and path.is_file() and not path.is_relative_to(self.cache)
                        and not any(path.resolve().is_relative_to(root) for root in retained)
                        and any(path.resolve().is_relative_to(root) for root in self.temporary_roots)
                        and not any(path.resolve().is_relative_to(root) for root in self.service_roots)):
                    # Only a regular file below a configured temporary root may be consumed.
                    # Pin every path component and verify that this name still holds the published bytes.
                    root = next((base for base in self.temporary_roots if path.is_relative_to(base)), None)
                    if root is not None and path.resolve() == path:
                        try:
                            with worker_cache_directory(root, *path.parent.relative_to(root).parts) as directory:
                                retire_cache_file(directory, path.name, os.getuid(), json.loads(row['ref']))
                        except FileNotFoundError:
                            continue
            for row in cached:
                aid = artifact_id(row['artifact'])
                if aid in retired or aid in leased:
                    continue
                ref = json.loads(row['ref'])
                name = ref.get('filename')
                if (ref.get('artifactId') != aid or not name or Path(name).name != name
                        or name in ('.', '..') or str(self.cache / aid / name) in pending):
                    continue
                path = self.cache / aid
                try:
                    with worker_cache_directory(self.cache, aid) as directory:
                        retire_cache_file(directory, name, os.getuid(), ref)
                        if not os.listdir(directory):
                            path.rmdir()
                except FileNotFoundError:
                    continue

    def resume_publications(self):
        """Восстановить неизвестные публикации только с прежним ключом и сохранёнными байтами."""
        with self.lock("cache"):
            with self.db() as db:
                pending = db.execute("SELECT identity,path FROM publications WHERE confirmed=0").fetchall()
            incomplete = None
            for row in pending:
                try:
                    result = self.publish_pending(row['path'], row['identity'])
                except FileError as error:
                    if str(error) in {'OWNER_QUOTA_EXCEEDED', 'ARTIFACT_DELETED'}:
                        continue
                    incomplete = error
                    continue
                ref = self.checked(result)
                with self.db() as db:
                    db.execute("UPDATE publications SET confirmed=1 WHERE identity=?", (row["identity"],))
                    db.execute("INSERT OR REPLACE INTO aliases VALUES (?,?,?)", (row["path"], ref["artifactId"], canonical(ref)))
                    db.execute("INSERT OR REPLACE INTO aliases VALUES (?,?,?)", (result["localPath"], ref["artifactId"], canonical(ref)))
                    db.execute("UPDATE items SET artifact=?,ref=? WHERE path=? AND artifact IS NULL",
                               (ref["artifactId"], canonical(ref), row["path"]))

            if incomplete is not None:
                raise incomplete

    def pin_operation(self, ref, operation):
        """Удержать файл операции также в worker, где нет ContextVar родителя."""
        token = "task:" + key([self.owner, operation])
        with self.db() as db:
            db.execute("INSERT OR IGNORE INTO leases VALUES (?,?,?,?)",
                       (token, artifact_id(ref["artifactId"]), os.getpid(), process_start(os.getpid())))

    def release_operation(self, operation):
        """Освободить leases завершившегося агента, сохранив дочерние операции."""
        token = "task:" + key([self.owner, operation])
        with self.db() as db:
            if not db.execute("SELECT 1 FROM leases WHERE operation=?", (token,)).fetchone():
                return
        with self.lock("cache"), self.db() as db:
            db.execute("DELETE FROM leases WHERE operation=?", (token,))


def delivery_plan(items, mode="files", *, supports_album=True):
    """Детерминированно разбить набор без перестановки и без молчаливой потери подписей."""
    if mode not in {"files", "album"} or not items:
        raise FileError("INVALID_FILE_SET")
    kinds = [item.get("presentation", "photo" if item["file"]["mimeType"] in {"image/jpeg", "image/png", "image/webp"} else
                       "video" if item["file"]["mimeType"].startswith("video/") else "document") for item in items]
    compatible = (set(kinds) <= {"photo", "video"} or len(set(kinds)) == 1 and kinds[0] in {"document", "audio"})
    album = mode == "album" and compatible and supports_album
    chunks = [items[i:i+10] for i in range(0, len(items), 10)] if album else [[item] for item in items]
    return {"fallback": mode == "album" and (not compatible or not supports_album),
            "batches": [{"kind": "album" if album and len(chunk) > 1 else "single", "items": chunk} for chunk in chunks]}


async def deliver(store, delivery_id, items, sender, mode="files", *, supports_album=True):
    """Отправить подготовленный набор; неизвестный исход никогда автоматически не повторяется."""
    payload = canonical({"items": items, "mode": mode})
    plan = delivery_plan(items, mode, supports_album=supports_album)
    # Nonblocking lock не останавливает event loop второго отправителя.
    with store.lock(["delivery", delivery_id], blocking=False):
        with store.db() as db:
            old = db.execute("SELECT * FROM deliveries WHERE identity=?", (delivery_id,)).fetchone()
            if old:
                if old["payload"] != payload:
                    raise FileError("DELIVERY_CONFLICT")
                return {"state": old["state"], "receipts": json.loads(old["receipts"]), "repeated": True}
        lease = store.materialize([item["file"] for item in items], delivery_id)
        files = await asyncio.to_thread(lease.__enter__)
        try:
            with store.db() as db:
                db.execute("INSERT INTO deliveries VALUES (?,?,?,?)", (delivery_id, payload, "prepared", "[]"))
            receipts, offset = [], 0
            for batch in plan["batches"]:
                prepared = []
                for item, file in zip(batch["items"], files[offset:]):
                    prepared.append({**item, "localPath": file["localPath"]})
                offset += len(prepared)
                # Записать unknown ДО вызова канала: crash после отправки не разрешает повтор.
                with store.db() as db:
                    db.execute("UPDATE deliveries SET state='unknown' WHERE identity=?", (delivery_id,))
                try:
                    result = await sender(batch["kind"], prepared, plan["fallback"])
                    if not isinstance(result, list) or len(result) != len(prepared) or any(mid is None or not str(mid) for mid in result):
                        raise FileError("DELIVERY_UNKNOWN")
                except Exception:
                    return {"state": "unknown", "receipts": receipts}
                receipts.extend({"artifactId": item["file"]["artifactId"], "messageId": str(mid)} for item, mid in zip(prepared, result))
                with store.db() as db:
                    db.execute("UPDATE deliveries SET receipts=? WHERE identity=?", (canonical(receipts), delivery_id))
            with store.db() as db:
                db.execute("UPDATE deliveries SET state='sent' WHERE identity=?", (delivery_id,))
        finally:
            await asyncio.to_thread(lease.__exit__, None, None, None)
        return {"state": "sent", "receipts": receipts, "fallback": plan["fallback"]}


def process_start(pid):
    """Отличать живые процессы и переиспользованный PID при очистке lease после crash."""
    try:
        return Path('/proc/' + str(pid) + '/stat').read_text().rsplit(')', 1)[1].split()[19]
    except (OSError, IndexError):
        return None


def workspace_in_use(workspace):
    """Не удалить cwd ещё работающего terminal/background процесса данного Unix owner."""
    if not workspace.exists():
        return False
    for entry in Path('/proc').iterdir():
        if not entry.name.isdecimal():
            continue
        try:
            if entry.stat().st_uid == os.getuid() and (entry / 'cwd').resolve(strict=True).is_relative_to(workspace):
                return True
        except (OSError, RuntimeError):
            continue
    return False
