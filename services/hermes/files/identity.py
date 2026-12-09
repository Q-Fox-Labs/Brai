# ABOUTME: Переносит проверенные inode между профилем и привилегированным Artifacts.
# ABOUTME: Владелец поступает из SO_PEERCRED; root cache недоступен worker.
import asyncio
import hashlib
import io
import importlib.util
import math
import json
import os
from pathlib import Path
import re
import shutil
import stat
import tempfile
import unicodedata
import uuid
import zipfile


PUBLISHER_UID = 0
MAX_FILE = 64 * 1024 * 1024
MAX_MEDIA_FILE = 2**31  # Existing Artifacts upload budget.
MEDIA_SUFFIXES = frozenset({
    '.aac', '.caf', '.flac', '.m4a', '.mkv', '.mov', '.mp3', '.mp4', '.oga', '.ogg',
    '.opus', '.wav', '.webm', '.3gp', '.3g2',
})


def result_reference(root, path):
    """Resolve the two published path formats, including copies predating this module."""
    path = Path(path)
    if not path.is_relative_to(root):
        return None
    parts = path.relative_to(root).parts
    if '..' in parts:
        raise ValueError('INVALID_RESULT_PATH')
    if parts and parts[0] == '.delivery':
        if len(parts) != 3 or not re.fullmatch(r'[0-9a-f]{64}', parts[1]):
            raise ValueError('INVALID_DELIVERY_PATH')
        item = re.fullmatch(r'[0-9]+-([0-9a-f-]{36})\.[a-zA-Z0-9]{1,16}', parts[2])
        if not item or str(uuid.UUID(item[1])) != item[1]:
            raise ValueError('INVALID_DELIVERY_PATH')
        return item[1], None
    if not parts:
        return None
    try:
        aid = str(uuid.UUID(parts[0]))
    except ValueError:
        return None
    if len(parts) != 2 or aid != parts[0]:
        raise ValueError('INVALID_RESULT_PATH')
    return aid, parts[1]


def cache_identity(parent, file):
    return [parent.st_dev, parent.st_ino, file.st_dev, file.st_ino, file.st_ctime_ns, file.st_size]

def verify_copy(directory, name, uid, expected):
    """Check a previously installed name without writing, following links or opening devices for IO."""
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_nlink != 1
                or info.st_size != expected['sizeBytes']):
            raise PermissionError('CACHE_DESTINATION_CHANGED')
        digest = hashlib.sha256()
        remaining = info.st_size
        while remaining:
            chunk = os.read(fd, min(1024 * 1024, remaining))
            if not chunk:
                raise PermissionError('CACHE_DESTINATION_CHANGED')
            digest.update(chunk)
            remaining -= len(chunk)
        after = os.fstat(fd)
        current = os.stat(name, dir_fd=directory, follow_symlinks=False)
        if (not os.path.samestat(after, current) or info.st_ctime_ns != after.st_ctime_ns
                or after.st_ctime_ns != current.st_ctime_ns or digest.hexdigest() != expected['sha256']):
            raise PermissionError('CACHE_DESTINATION_CHANGED')
    finally:
        os.close(fd)


def generated_filename(title, extension, fallback):
    """Собрать имя результата с проверенным расширением и сохранить цельные буквы."""
    value = unicodedata.normalize('NFC', title.strip().lower()) if isinstance(title, str) else ''
    safe = ''.join(char if char.isalnum() or unicodedata.category(char).startswith('M') else ' '
                   for char in value.removesuffix('_brai'))
    stem = '-'.join(safe.split()) if any(char.isalnum() for char in safe) else fallback
    tail = '_brai' + extension
    stem = stem.encode('utf-8')[:255 - len(tail.encode('utf-8'))].decode('utf-8', errors='ignore').rstrip('-')
    return (stem or fallback) + tail


def media_file_limit(path, mime_type=None):
    """Use the existing Artifacts streaming budget for supported media."""
    if Path(path).suffix.lower() in MEDIA_SUFFIXES and (
            mime_type is None or mime_type.startswith(('audio/', 'video/'))):
        return MAX_MEDIA_FILE
    return MAX_FILE


def opaque_audio_header(filename, source):
    """Recognize formats stored as application/octet-stream by the publisher."""
    suffix = Path(filename).suffix.lower()
    header = os.pread(source, 16, 0)
    if suffix == '.aac' and len(header) >= 7 and header[0] == 0xff and header[1] & 0xf6 == 0xf0:
        frame_size = (header[3] & 3) << 11 | header[4] << 3 | header[5] >> 5
        next_frame = os.pread(source, 2, frame_size) if frame_size >= 7 else b''
        return len(next_frame) == 2 and next_frame[0] == 0xff and next_frame[1] & 0xf6 == 0xf0
    if suffix == '.m4a' and len(header) >= 16:
        return header[4:8] == b'ftyp' and header[8:12] in {b'M4A ', b'M4B ', b'mp41', b'mp42', b'isom', b'iso2'}
    return False


def open_directory(path, uid):
    """Закрепить каталог без symlink и проверить владельца и права."""
    path = Path(path)
    if not path.is_absolute() or '..' in path.parts:
        raise PermissionError('Invalid directory')
    current = os.open('/', os.O_RDONLY | os.O_DIRECTORY)
    try:
        for part in path.parts[1:]:
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=current)
            os.close(current)
            current = child
        info = os.fstat(current)
        if info.st_uid != uid or info.st_mode & 0o022:
            raise PermissionError('Foreign directory')
        return os.dup(current)
    finally:
        os.close(current)


def child_directory(parent, name, uid, *, private_cache=False):
    """A worker's 0700 cache isolates legacy children created with the caller's umask."""
    if name in ('', '.', '..') or Path(name).name != name:
        raise PermissionError('Invalid directory')
    child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        info = os.fstat(child)
        isolated = private_cache and uid == os.getuid() and not os.fstat(parent).st_mode & 0o077
        if info.st_uid != uid or (info.st_mode & 0o022 and not isolated):
            raise PermissionError('Foreign directory')
        return child
    except BaseException:
        os.close(child)
        raise


def open_file(root, path, uid, *, maximum=MAX_FILE, private_cache=False):
    """Закрепить обычный односсылочный файл в разрешённом корне."""
    path = Path(path)
    if not path.is_absolute() or '..' in path.parts:
        raise PermissionError('Invalid path')
    relative = path.relative_to(root)
    if not relative.parts:
        raise PermissionError('Invalid file')
    directory = open_directory(root, uid)
    try:
        for part in relative.parts[:-1]:
            child = child_directory(directory, part, uid, private_cache=private_cache)
            os.close(directory)
            directory = child
        fd = os.open(relative.parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != uid or info.st_nlink != 1 or not 0 <= info.st_size <= maximum:
            os.close(fd)
            raise PermissionError('File denied')
        return fd
    finally:
        os.close(directory)


def copy_fd(source, target, *, maximum=MAX_FILE):
    """Скопировать ограниченный стабильный inode и вычислить SHA-256."""
    before = os.fstat(source)
    digest, size = hashlib.sha256(), 0
    while chunk := os.read(source, 1024 * 1024):
        size += len(chunk)
        if size > maximum:
            raise ValueError('File too large')
        digest.update(chunk)
        view = memoryview(chunk)
        while view:
            count = os.write(target, view)
            if count <= 0:
                raise OSError('Short write')
            view = view[count:]
    after = os.fstat(source)
    if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns) or size != before.st_size:
        raise PermissionError('File changed during copy')
    os.fsync(target)
    return size, digest.hexdigest()


def copy_snapshot(source, snapshot, expected, maximum):
    target = os.open(snapshot, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        size, digest = copy_fd(source, target, maximum=maximum)
        if expected is not None and (size != expected['sizeBytes'] or digest != expected['sha256']):
            raise PermissionError('Input bytes changed')
    finally:
        os.close(target)


def copy_to_profile(source, home, area, folder, name, uid, expected=None, receipt=None, *, maximum=MAX_FILE, preserve_existing=False, copy_mode=0o600, private_cache=False):
    """Атомарно записать личную копию через descriptor каталога."""
    if not isinstance(name, str) or not name or name in ('.', '..') or Path(name).name != name or '\\' in name:
        raise ValueError('Invalid filename')
    if private_cache:
        root = open_directory(home, uid)
        try:
            parent = child_directory(root, area, uid, private_cache=True)
        finally:
            os.close(root)
    else:
        parent = open_directory(Path(home) / area, uid)
    directory = None
    temporary = '.copy-' + uuid.uuid4().hex
    temporary_info = None
    try:
        try:
            os.mkdir(folder, 0o700, dir_fd=parent)
            os.chown(folder, uid, -1, dir_fd=parent, follow_symlinks=False)
        except FileExistsError:
            pass
        directory = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
        info = os.fstat(directory)
        if info.st_uid != uid or info.st_mode & 0o077:
            raise PermissionError('Unsafe destination')
        if preserve_existing:
            try:
                verify_copy(directory, name, uid, expected)
            except FileNotFoundError:
                pass
            else:
                return str(Path(home) / area / folder / name)
        target = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
        temporary_info = os.fstat(target)
        try:
            size, digest = copy_fd(source, target, maximum=maximum)
            if expected is not None and (size != expected['sizeBytes'] or digest != expected['sha256']):
                raise PermissionError('Hash mismatch')
            os.fchown(target, uid, -1)
            os.fchmod(target, copy_mode)
            if preserve_existing:
                try:
                    os.link('/proc/self/fd/' + str(target), name, dst_dir_fd=directory, follow_symlinks=True)
                except FileExistsError:
                    verify_copy(directory, name, uid, expected)
                else:
                    if not os.path.samestat(temporary_info, os.stat(temporary, dir_fd=directory, follow_symlinks=False)):
                        raise PermissionError('CACHE_DESTINATION_CHANGED')
                    os.unlink(temporary, dir_fd=directory)
                    temporary = None
                    saved = os.fstat(target)
                    published = os.stat(name, dir_fd=directory, follow_symlinks=False)
                    if not os.path.samestat(saved, published) or saved.st_nlink != 1:
                        raise PermissionError('CACHE_DESTINATION_CHANGED')
                    if receipt is not None:
                        receipt['identity'] = cache_identity(info, saved)
            else:
                os.rename(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
                temporary = None
        finally:
            os.close(target)
        if receipt is not None:
            receipt.update(sizeBytes=size, sha256=digest)
        return str(Path(home) / area / folder / name)
    finally:
        if directory is not None:
            if temporary is not None and temporary_info is not None:
                try:
                    if os.path.samestat(temporary_info, os.stat(temporary, dir_fd=directory, follow_symlinks=False)):
                        os.unlink(temporary, dir_fd=directory)
                except FileNotFoundError:
                    pass
            os.close(directory)
        os.close(parent)


class OwnerFiles:
    """Выполнить файловые операции только для проверенного профиля."""

    def __init__(self, config, control, config_reader=None):
        self.config, self.control, self.config_reader = config, control, config_reader

    def runtime(self, uid, profile):
        """Перечитать root-owned runtime mapping, включая новые приглашённые профили."""
        if not self.config.get('runtimeProfilesPath'):
            return {'cacheRoot': self.config['artifactCacheRoots'][str(uid)],
                    'stagingRoot': str(Path(self.config['stagingRoot']) / str(uid))}
        if self.config_reader is None:
            raise PermissionError('Runtime mapping unavailable')
        entries = self.config_reader(self.config['runtimeProfilesPath'])
        entry = entries.get(str(uid)) if isinstance(entries, dict) else None
        if (not isinstance(entry, dict) or any(entry.get(key) != profile.get(key)
                for key in ('userId', 'profileId', 'home'))):
            raise PermissionError('Runtime profile mismatch')
        if any(not isinstance(entry.get(key), str) or not Path(entry[key]).is_absolute()
                or '..' in Path(entry[key]).parts for key in ('cacheRoot', 'stagingRoot')):
            raise PermissionError('Invalid runtime path')
        return entry

    async def configuration(self, uid, profile):
        """Проверить owner и личные пути bootstrap до передачи worker."""
        self.runtime(uid, profile)
        value = await self.control.call('files.configuration', {'uid': uid})
        home = Path(profile['home'])
        if (not isinstance(value, dict) or value.get('ownerId') != profile['userId']
                or value.get('stateRoot') != str(home / 'workspace' / 'files')
                or value.get('resultRoot') != str(home / 'results')):
            raise PermissionError('Invalid file configuration')
        for key in ('readRoots', 'temporaryRoots', 'serviceRoots', 'legacyRoots'):
            roots = value.get(key, [])
            if not isinstance(roots, list) or any(not isinstance(p, str) or not Path(p).is_absolute()
                    or '..' in Path(p).parts or (not Path(p).is_relative_to(home) and
                    (key != 'serviceRoots' or p not in (
                        '/opt/brai-profile/engine', '/opt/brai-profile/runtime',
                        '/opt/brai-profile/skills',
                        '/opt/brai-profile/instructions', '/opt/brai-profile/system-skills'))) for p in roots):
                raise PermissionError('Foreign file root')
        return value

    def marker_name(self, profile, aid):
        owner = hashlib.sha256(profile['userId'].encode()).hexdigest()
        return '.deleted-' + owner + '-' + aid

    def require_live_cache(self, uid, profile, aid):
        # The publisher root belongs exclusively to this owner. Any marker type denies access.
        root = self.runtime(uid, profile)['cacheRoot']
        try:
            (Path(root) / self.marker_name(profile, aid)).lstat()
        except FileNotFoundError:
            return
        raise FileNotFoundError('ARTIFACT_DELETED')

    def open_cache(self, uid, result, profile=None, *, maximum=MAX_FILE):
        """Проверить точный root-owned cache path и метаданные результата."""
        aid = str(uuid.UUID(result['artifactId']))
        name, root = result['filename'], self.runtime(uid, profile)['cacheRoot']
        if (aid != result['artifactId'] or not isinstance(name, str) or not name or name in ('.', '..')
                or Path(name).name != name or '\\' in name or Path(result['localPath']) != Path(root) / aid / name
                or type(result['sizeBytes']) is not int or not 0 <= result['sizeBytes'] <= maximum
                or not isinstance(result['sha256'], str) or len(result['sha256']) != 64
                or not isinstance(result['mimeType'], str) or not result['mimeType']):
            raise ValueError('Invalid artifact')
        self.require_live_cache(uid, profile, aid)
        return open_file(root, result['localPath'], PUBLISHER_UID, maximum=maximum)

    def materialize(self, uid, profile, result):
        """Вернуть только копию результата в собственном results worker."""
        mime = result.get('mimeType')
        maximum = media_file_limit(result['filename'], mime) if isinstance(mime, str) else MAX_FILE
        size = result.get('sizeBytes')
        opaque_media = (mime == 'application/octet-stream' and type(size) is int and size > MAX_FILE
                        and Path(result['filename']).suffix.lower() in {'.aac', '.m4a'})
        if opaque_media:
            maximum = MAX_MEDIA_FILE
        source = self.open_cache(uid, result, profile, maximum=maximum)
        try:
            if opaque_media and not opaque_audio_header(result['filename'], source):
                raise PermissionError('Unsupported large audio format')
            receipt = {}
            path = copy_to_profile(source, profile['home'], 'results', result['artifactId'],
                                   result['filename'], uid, result, receipt, maximum=maximum, preserve_existing=True)
            self.remember_copy(uid, profile, 'home', result, receipt)
        finally:
            os.close(source)
        self.require_live_cache(uid, profile, result['artifactId'])
        name = result['filename'].replace('\\', '\\\\').replace('[', '\\[').replace(']', '\\]')
        marker = '!' if result.get('markdown', '').startswith('![') else ''
        value = {**result, 'localPath': path, 'markdown': marker + '[' + name + '](<' + path + '>)'}
        return {key: value[key] for key in ('artifactId', 'filename', 'mimeType', 'sizeBytes', 'sha256', 'localPath', 'markdown')}

    def receipt_path(self, uid, profile, area, aid):
        return Path(self.runtime(uid, profile)['cacheRoot']) / ('.copy-' + area + '-' + self.marker_name(profile, aid).removeprefix('.deleted-'))

    def remember_copy(self, uid, profile, area, result, receipt):
        if 'identity' not in receipt:
            return
        target = self.receipt_path(uid, profile, area, result['artifactId'])
        value = {key: result[key] for key in ('artifactId', 'filename', 'sha256', 'sizeBytes')}
        value.update(identity=receipt['identity'], userId=profile['userId'], profileId=profile.get('profileId'))
        fd, temporary = tempfile.mkstemp(prefix='.receipt-', dir=target.parent)
        try:
            with os.fdopen(fd, 'w') as stream:
                json.dump(value, stream)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, target)
            folder = os.open(target.parent, os.O_DIRECTORY | os.O_NOFOLLOW)
            try:
                os.fsync(folder)
            finally:
                os.close(folder)
        finally:
            Path(temporary).unlink(missing_ok=True)

    def retire_profile_copy(self, uid, profile, area, deleted):
        """Caller holds an exclusive lifecycle barrier against the owner and legacy ingress writers."""
        aid, name = deleted['artifactId'], deleted['filename']
        if (deleted.get('status') != 'deleted' or deleted.get('ownerId') != profile['userId']
                or str(uuid.UUID(aid)) != aid or name in ('', '.', '..') or Path(name).name != name):
            raise PermissionError('Invalid deletion receipt')
        marker = Path(self.runtime(uid, profile)['cacheRoot']) / self.marker_name(profile, aid)
        info = marker.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != PUBLISHER_UID or info.st_nlink != 1 or info.st_size:
            raise PermissionError('Invalid cache retirement marker')
        if area == 'home':
            base, component, reader = Path(profile['home']) / 'results', aid, uid
        elif area == 'ingress':
            base, component, reader = Path(self.config['ingressDeliveryRoot']), str(uid) + '-' + aid, self.config['ingressUid']
        else:
            raise ValueError('Unknown cache')
        target = self.receipt_path(uid, profile, area, aid)
        try:
            saved = json.loads(target.read_bytes())
        except FileNotFoundError:
            saved = None
        try:
            directory = open_directory(base / component, reader)
        except FileNotFoundError:
            return 'absent'
        try:
            try:
                info = os.stat(name, dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                return 'absent'
            if (not saved or saved.get('profileId') != profile.get('profileId') or saved.get('userId') != profile['userId']
                    or any(saved.get(k) != deleted.get(k) for k in ('artifactId', 'filename', 'sizeBytes', 'sha256'))
                    or saved['identity'] != cache_identity(os.fstat(directory), info)):
                return 'preserved'
            verify_copy(directory, name, reader, deleted)
            os.unlink(name, dir_fd=directory)
            os.fsync(directory)
            return 'cleared'
        finally:
            os.close(directory)

    def purge_publisher_copy(self, uid, profile, deleted):
        """Replay a trusted final deletion receipt after publishers for this owner have drained."""
        if deleted.get('ownerId') != profile['userId'] or deleted.get('status') != 'deleted':
            raise PermissionError('Deletion receipt does not match owner')
        aid, name = deleted['artifactId'], deleted['filename']
        if (str(uuid.UUID(aid)) != aid or not isinstance(name, str) or not name
                or name in ('.', '..') or Path(name).name != name or '\\' in name):
            raise ValueError('Invalid deletion receipt')
        root = open_directory(self.runtime(uid, profile)['cacheRoot'], PUBLISHER_UID)
        try:
            marker = self.marker_name(profile, aid)
            try:
                fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=root)
            except FileExistsError:
                pass
            else:
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
            os.fsync(root)
            try:
                directory = os.open(aid, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root)
            except FileNotFoundError:
                return 'absent'
            try:
                info = os.fstat(directory)
                if info.st_uid != PUBLISHER_UID or info.st_mode & 0o022:
                    raise PermissionError('Unprotected cache directory')
                try:
                    verify_copy(directory, name, PUBLISHER_UID, deleted)
                except FileNotFoundError:
                    pass
                except (PermissionError, OSError):
                    return 'preserved'
                else:
                    os.unlink(name, dir_fd=directory)
                os.fsync(directory)
                if os.listdir(directory):
                    return 'preserved'
            finally:
                os.close(directory)
            os.rmdir(aid, dir_fd=root)
            os.fsync(root)
            return 'cleared'
        finally:
            os.close(root)

    def input_admission(self, uid, profile, path):
        """Проверить root-квитанцию точного вложения ingress без выдачи общего файлового доступа."""
        path = Path(path)
        relative = path.relative_to(Path(profile['home']) / 'media')
        if len(relative.parts) != 2 or len(relative.parts[0]) != 32 or any(c not in '0123456789abcdef' for c in relative.parts[0]):
            raise PermissionError('Input was not admitted')
        directory = open_directory(path.parent, uid)
        try:
            fd = os.open('.brai-admission.json', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
            try:
                info = os.fstat(fd)
                if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or info.st_mode & 0o077 or info.st_size > 4096:
                    raise PermissionError('Invalid input admission')
                with os.fdopen(fd, 'rb', closefd=False) as source:
                    value = json.load(source)
            finally:
                os.close(fd)
        finally:
            os.close(directory)
        if (value.get('path') != str(path) or value.get('userId') != profile['userId']
                or value.get('profileId') != profile['profileId'] or type(value.get('sizeBytes')) is not int
                or not 0 <= value['sizeBytes'] <= media_file_limit(path) or not isinstance(value.get('sha256'), str)
                or len(value['sha256']) != 64):
            raise PermissionError('Invalid input admission')
        return value

    async def publish(self, uid, profile, params, *, admitted=False):
        """Опубликовать root snapshot с исходным именем и стабильным requestId."""
        if set(params) != {'path', 'requestId'} or not isinstance(params.get('requestId'), str) or not 1 <= len(params['requestId']) <= 256:
            raise ValueError('Invalid publication')
        path, home = Path(params['path']), Path(profile['home'])
        relative = path.relative_to(home)
        if len(relative.parts) < 2 or relative.parts[0] not in ('workspace', 'results', 'media'):
            raise PermissionError('File root denied')
        expected = self.input_admission(uid, profile, path) if admitted else None
        managed = result_reference(home / 'results', path)
        if managed is not None:
            aid, name = managed
            return await self.fetch(uid, profile, {'artifactId': aid}, expected_name=name)
        maximum = media_file_limit(path)
        source = open_file(home / relative.parts[0], path, uid, maximum=maximum)
        folder = None
        try:
            stage = Path(self.runtime(uid, profile)['stagingRoot'])
            checked = open_directory(stage, 0)
            os.close(checked)
            folder = Path(tempfile.mkdtemp(prefix='publish-', dir=stage))
            snapshot = folder / path.name
            copying = asyncio.create_task(asyncio.to_thread(copy_snapshot, source, snapshot, expected, maximum))
            try:
                await asyncio.shield(copying)
            except asyncio.CancelledError:
                await asyncio.gather(copying, return_exceptions=True)
                raise
            result = await self.control.call('artifacts.publish', {'uid': uid, 'path': str(snapshot), 'requestId': params['requestId']}, timeout=1800)
            return await asyncio.to_thread(self.materialize, uid, profile, result)
        finally:
            os.close(source)
            if folder is not None:
                shutil.rmtree(folder)

    async def create_text(self, uid, profile, params):
        """Публиковать точные UTF-8 байты без произвольного пути или программы."""
        if (set(params) != {'filename', 'content', 'requestId'}
                or not isinstance(params['filename'], str) or not 1 <= len(params['filename']) <= 180
                or params['filename'] in ('.', '..') or Path(params['filename']).name != params['filename']
                or any(ord(c) < 32 or c in '/\\' for c in params['filename'])
                or not isinstance(params['content'], str)
                or not isinstance(params['requestId'], str) or not 1 <= len(params['requestId']) <= 256):
            raise ValueError('Invalid text artifact')
        raw = params['content'].encode('utf-8')
        if len(raw) > 1024 * 1024:
            raise ValueError('Text artifact too large')
        stage = Path(self.runtime(uid, profile)['stagingRoot'])
        checked = open_directory(stage, 0)
        os.close(checked)
        folder = Path(tempfile.mkdtemp(prefix='text-', dir=stage))
        try:
            path = folder / params['filename']
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            try:
                with os.fdopen(fd, 'wb') as stream:
                    stream.write(raw)
                    stream.flush()
                    os.fsync(stream.fileno())
            except BaseException:
                raise
            result = await self.control.call('artifacts.publish', {'uid': uid, 'path': str(path),
                'requestId': params['requestId']}, timeout=1800)
            if result.get('filename') != params['filename'] or result.get('sizeBytes') != len(raw) or result.get('sha256') != hashlib.sha256(raw).hexdigest():
                raise PermissionError('Text artifact bytes changed')
            value = self.materialize(uid, profile, result)
            name = value['filename'].replace('\\','\\\\').replace('[','\\[').replace(']','\\]')
            value['markdown'] = '[' + name + '](artifact:' + value['artifactId'] + ')'
            return value
        finally:
            shutil.rmtree(folder)

    async def create_structured(self, uid, profile, params, kind):
        """Публиковать только проверенный DOCX/XLSX из ограниченного JSON."""
        if kind not in ('document', 'workbook') or type(params) is not dict or set(params) != {'filename', 'requestId', kind}:
            raise ValueError('Invalid structured artifact')
        name, request_id, spec = params['filename'], params['requestId'], params[kind]
        extension = '.docx' if kind == 'document' else '.xlsx'
        if (type(name) is not str or not 1 <= len(name) <= 180 or name in ('.', '..')
                or Path(name).name != name or not name.lower().endswith(extension)
                or any(ord(c) < 32 or c in '/\\' for c in name)
                or type(request_id) is not str or not 1 <= len(request_id) <= 256):
            raise ValueError('Invalid structured artifact name or request')
        try:
            raw_spec = json.dumps(spec, ensure_ascii=False, allow_nan=False, separators=(',', ':')).encode('utf-8')
        except (TypeError, ValueError, UnicodeError, OverflowError) as exc:
            raise ValueError('Invalid structured artifact data') from exc
        if len(raw_spec) > 1024 * 1024:
            raise ValueError('Structured artifact too large')
        if kind == 'workbook':
            if type(spec) is not dict or set(spec) != {'sheets'} or type(spec['sheets']) is not list or not 1 <= len(spec['sheets']) <= 20:
                raise ValueError('Invalid workbook')
            count = 0
            for sheet in spec['sheets']:
                if type(sheet) is not dict or set(sheet) != {'name', 'rows'} or type(sheet['name']) is not str or type(sheet['rows']) is not list or not 1 <= len(sheet['rows']) <= 1000:
                    raise ValueError('Invalid sheet')
                for row in sheet['rows']:
                    if type(row) is not list or len(row) > 100:
                        raise ValueError('Invalid row')
                    count += len(row)
                    if count > 20000:
                        raise ValueError('Too many cells')
                    for cell in row:
                        if cell is not None and type(cell) not in (str, int, float, bool):
                            raise ValueError('Invalid cell')
                        if type(cell) is float and not math.isfinite(cell):
                            raise ValueError('Invalid cell')
                        if type(cell) is str and len(cell.encode('utf-8')) > 65536:
                            raise ValueError('Cell too large')
        base = Path(__file__).resolve().parent
        helper = (base / 'document.py' if kind == 'document' else
                  base.parent / 'extensions/skill-scripts/office/spreadsheets/scripts/xlsx.py')
        module_spec = importlib.util.spec_from_file_location('_brai_structured_' + kind, helper)
        if module_spec is None or module_spec.loader is None:
            raise RuntimeError('Structured writer unavailable')
        module = importlib.util.module_from_spec(module_spec)
        module_spec.loader.exec_module(module)
        if kind == 'document':
            data = module.docx_bytes(spec)
        stage = Path(self.runtime(uid, profile)['stagingRoot'])
        checked = open_directory(stage, 0)
        os.close(checked)
        folder = Path(tempfile.mkdtemp(prefix='structured-', dir=stage))
        try:
            path = folder / name
            if kind == 'workbook':
                intermediate = folder / 'source'
                intermediate.mkdir(mode=0o700)
                source_path = intermediate / name
                module.create_workbook(spec, source_path)
                data = source_path.read_bytes()
            # Stable archive bytes preserve the requestId contract across retries.
            canonical = io.BytesIO()
            with zipfile.ZipFile(io.BytesIO(data), 'r') as source, zipfile.ZipFile(canonical, 'w') as target:
                for entry in source.infolist():
                    info = zipfile.ZipInfo(entry.filename, (1980, 1, 1, 0, 0, 0))
                    info.compress_type = zipfile.ZIP_DEFLATED
                    target.writestr(info, source.read(entry))
            data = canonical.getvalue()
            if len(data) > 8 * 1024 * 1024:
                raise ValueError('Structured output too large')
            fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
            with os.fdopen(fd, 'wb') as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            result = await self.control.call('artifacts.publish', {'uid': uid, 'path': str(path),
                'requestId': request_id}, timeout=1800)
            if result.get('filename') != name or result.get('sizeBytes') != len(data) or result.get('sha256') != hashlib.sha256(data).hexdigest():
                raise PermissionError('Structured artifact bytes changed')
            value = self.materialize(uid, profile, result)
            safe_name = value['filename'].replace('\\', '\\\\').replace('[', '\\[').replace(']', '\\]')
            value['markdown'] = '[' + safe_name + '](artifact:' + value['artifactId'] + ')'
            return value
        finally:
            shutil.rmtree(folder)

    async def read_text(self, uid, profile, params):
        """Читать ограниченный UTF-8 артефакт после owner-проверки Artifacts."""
        if set(params) != {'artifactId'}:
            raise ValueError('Invalid text artifact')
        aid = str(uuid.UUID(params['artifactId']))
        result = await self.control.call('artifacts.fetch', {'uid': uid, 'artifactId': aid}, timeout=120)
        if result.get('artifactId') != aid:
            raise PermissionError('Artifact mismatch')
        fd = self.open_cache(uid, result, profile)
        try:
            if result['sizeBytes'] > 1024 * 1024:
                raise ValueError('Text artifact too large')
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                raw = stream.read(1024 * 1024 + 1)
            if len(raw) != result['sizeBytes'] or hashlib.sha256(raw).hexdigest() != result['sha256']:
                raise PermissionError('Text artifact bytes changed')
            self.require_live_cache(uid, profile, aid)
            return {'artifactId': aid, 'filename': result['filename'], 'content': raw.decode('utf-8')}
        finally:
            os.close(fd)

    async def fetch(self, uid, profile, params, *, ingress=False, expected_name=None):
        """Подтвердить owner у Artifacts; ingress получает свою проверенную копию."""
        if set(params) != {'artifactId'}:
            raise ValueError('Invalid fetch')
        aid = str(uuid.UUID(params['artifactId']))
        result = await self.control.call('artifacts.fetch', {'uid': uid, 'artifactId': aid}, timeout=1800)
        if result.get('artifactId') != aid or expected_name is not None and result.get('filename') != expected_name:
            raise PermissionError('Artifact mismatch')
        if ingress:
            delivery = Path(self.config['ingressDeliveryRoot'])
            fd = self.open_cache(uid, result, profile)
            try:
                receipt = {}
                path = copy_to_profile(fd, delivery.parent, delivery.name, str(uid) + '-' + aid,
                    result['filename'], self.config['ingressUid'], result, receipt, preserve_existing=True)
                self.remember_copy(uid, profile, 'ingress', result, receipt)
            finally:
                os.close(fd)
            self.require_live_cache(uid, profile, aid)
            return {**result, 'localPath': path, 'markdown': '[file](<' + path + '>)'}
        return await asyncio.to_thread(self.materialize, uid, profile, result)

    async def open_ingress(self, uid, profile, artifact_id):
        """Открыть конкретный owner-bound артефакт; права каталогов не меняются."""
        try:
            from ..identity.artifact_read import FIELDS, verify
        except ImportError:
            from identity.artifact_read import FIELDS, verify
        aid = str(uuid.UUID(artifact_id))
        result = await self.control.call('artifacts.fetch', {'uid': uid, 'artifactId': aid}, timeout=120)
        if result.get('artifactId') != aid:
            raise PermissionError('Artifact mismatch')
        fd = self.open_cache(uid, result, profile)
        try:
            if os.fstat(fd).st_mode & 0o022:
                raise PermissionError('Writable artifact cache')
            metadata = {key: result[key] for key in FIELDS}
            await verify(fd, metadata)
            self.require_live_cache(uid, profile, aid)
            return metadata, fd
        except BaseException:
            os.close(fd)
            raise

    async def prepare_ingress(self, uid, profile, paths, filenames=None):
        """Перенести скачанные файлы ingress с безопасными оригинальными именами."""
        if not isinstance(paths, list) or len(paths) > 100 or any(not isinstance(p, str) for p in paths):
            raise ValueError('Invalid input paths')
        if filenames is None:
            filenames = [None] * len(paths)
        if not isinstance(filenames, list) or len(filenames) != len(paths):
            raise ValueError('Invalid input filenames')
        copied = []
        for path, filename in zip(paths, filenames):
            roots = [root for root in self.config['ingressReadRoots'] if Path(path).is_relative_to(root)]
            if len(roots) != 1:
                raise PermissionError('Ingress root denied')
            copied.append(await asyncio.to_thread(self.copy_ingress_file, roots[0], path, uid, profile, filename))
        return {'paths': copied}

    def copy_ingress_file(self, root, path, uid, profile, filename=None):
        if (not isinstance(filename, str) or not filename.strip() or filename in ('.', '..', '.brai-admission.json')
                or re.search(r'[/\\<>?#%\x00-\x1f\x7f\ud800-\udfff]', filename)
                or len(filename.encode('utf-8')) > 255):
            filename = Path(path).name
        maximum = media_file_limit(path)
        source = open_file(root, path, self.config['ingressUid'], maximum=maximum)
        try:
            # AIDEV-NOTE: Для больших медиа downstream допуск зависит от расширения.
            if os.fstat(source).st_size > media_file_limit(filename):
                filename = Path(path).name
            receipt = {}
            destination = copy_to_profile(source, profile['home'], 'media', uuid.uuid4().hex,
                                          filename, uid, receipt=receipt, maximum=maximum)
            folder = open_directory(Path(destination).parent, uid)
            try:
                fd = os.open('.brai-admission.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=folder)
                with os.fdopen(fd, 'w') as marker:
                    json.dump({**receipt, 'path': destination, 'userId': profile['userId'],
                               'profileId': profile['profileId']}, marker)
                    marker.flush()
                    os.fsync(marker.fileno())
            finally:
                os.close(folder)
            return destination
        finally:
            os.close(source)
