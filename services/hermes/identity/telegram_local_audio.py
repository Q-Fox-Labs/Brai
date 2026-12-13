"""Copy an admitted local Bot API attachment into the ingress cache before profile handoff."""
import asyncio
import os
from pathlib import Path
import stat
import tempfile


def copy_audio(root, path, size, cache, fallback, sniff):
    """Open path components relative to the private directory and copy one stable regular file."""
    if not root.is_absolute() or not isinstance(path, (str, Path)):
        raise ValueError('Local Telegram attachment unavailable')
    parts = Path(path).relative_to(root).parts
    if not parts or '..' in parts or type(size) is not int or size <= 0:
        raise ValueError('Invalid local Telegram attachment')
    folder_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    parent = os.open(root, folder_flags)
    try:
        for name in parts[:-1]:
            child = os.open(name, folder_flags, dir_fd=parent)
            os.close(parent)
            parent = child
        fd = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    finally:
        os.close(parent)
    pending = None
    with os.fdopen(fd, 'rb') as source:
        before = os.fstat(fd)
        if not stat.S_ISREG(before.st_mode) or before.st_size != size or before.st_nlink != 1:
            raise ValueError('Local Telegram attachment changed')
        try:
            prefix = source.read(512)
            ext = sniff(prefix, fallback)
            if not ext.startswith('.') or not ext[1:].isascii() or not ext[1:].isalnum():
                raise ValueError('Invalid audio extension')
            with tempfile.NamedTemporaryFile(dir=cache, prefix='audio_', suffix='.part', delete=False) as out:
                pending = Path(out.name)
                out.write(prefix)
                copied = len(prefix)
                while copied < size:
                    chunk = source.read(min(1024 * 1024, size - copied))
                    if not chunk:
                        raise ValueError('Incomplete local Telegram attachment')
                    out.write(chunk)
                    copied += len(chunk)
                after = os.fstat(fd)
                if (source.read(1) or after.st_nlink != 1 or after.st_size != before.st_size
                        or after.st_mtime_ns != before.st_mtime_ns or after.st_ctime_ns != before.st_ctime_ns):
                    raise ValueError('Local Telegram attachment changed')
                out.flush()
                os.fsync(out.fileno())
            destination = pending.with_suffix(ext)
            # Publish only the complete file, without replacing a previous cache entry.
            os.link(pending, destination)
            return str(destination)
        finally:
            if pending is not None:
                pending.unlink(missing_ok=True)


def audio_hooks(adapter, root, admitted):
    from gateway.platforms.base import (_AUDIO_MIME_TYPES, SUPPORTED_IMAGE_DOCUMENT_TYPES,
                                        SUPPORTED_VIDEO_TYPES, get_audio_cache_dir)
    import brai_files
    from gateway.platforms.event import MessageType
    from tools.audio_container import sniff_audio_ext

    if adapter.config.extra.get('local_mode') is not True or not adapter.config.extra.get('base_url'):
        raise RuntimeError('Local Telegram API configuration required')
    original_av = adapter._cache_inbound_av
    original_doc = adapter._cache_inbound_document

    async def receive(message, event, source, fallback, mime, *, document):
        if not admitted(message):
            raise PermissionError('Telegram sender not admitted')
        try:
            size = source.file_size
            if type(size) is not int or not 0 < size <= adapter._max_doc_bytes:
                raise ValueError('Invalid attachment size')
            file = await source.get_file()
            if file.file_id != source.file_id:
                raise ValueError('Attachment identity changed')
            cached = await asyncio.to_thread(copy_audio, root, file.file_path, size, get_audio_cache_dir(),
                                              fallback, sniff_audio_ext)
        except Exception:
            # Telegram's absolute cache path can contain the bot credential.
            await adapter._surface_media_cache_failure(message, event, 'audio', ValueError('Audio unavailable'))
            return False
        event.media_urls = [cached]
        event.media_types = [mime]
        if document:
            event.media_text_inlined = [False]
            event.message_type = MessageType.AUDIO
        return await brai_files.capture(adapter, event)

    async def av(message, event, source, label, kind, ext, mime):
        if kind not in ('audio', 'voice'):
            return await original_av(message, event, source, label, kind, ext, mime)
        return await receive(message, event, source, ext, mime, document=False)

    async def document(message, event):
        source = message.document
        ext = Path(source.file_name or '').suffix.lower()
        mime = (source.mime_type or '').lower()
        if (mime.startswith(('image/', 'video/')) or ext in SUPPORTED_IMAGE_DOCUMENT_TYPES
                or not mime.startswith('audio/') and (ext in SUPPORTED_VIDEO_TYPES or ext not in _AUDIO_MIME_TYPES)):
            return await original_doc(message, event)
        fallback = ext if ext in _AUDIO_MIME_TYPES else '.ogg'
        return await receive(message, event, source, fallback,
                             mime if mime.startswith('audio/') else _AUDIO_MIME_TYPES[fallback], document=True)

    return {'_cache_inbound_av': av, '_cache_inbound_document': document}

def configure_local_api(extra):
    socket = os.environ.get('BRAI_TELEGRAM_LOCAL_SOCKET', '')
    root = os.environ.get('BRAI_TELEGRAM_LOCAL_ROOT', '')
    if (os.environ.get('BRAI_IDENTITY_MODE') != 'telegram' or not os.path.isabs(socket)
            or not os.path.isabs(root)):
        raise RuntimeError('Incomplete local Telegram ingress configuration')
    extra.update(base_url='http://localhost/bot', base_file_url='http://localhost/file/bot',
                 local_mode=True, drop_pending_on_cold_boot=False)


def unix_requests(adapter, request_kwargs, pool_limits, updates_limits, request_class):
    """Use only the local protected socket for both Bot API traffic and polling."""
    from httpx import AsyncHTTPTransport
    path = os.environ.get('BRAI_TELEGRAM_LOCAL_SOCKET', '')
    extra = adapter.config.extra
    if (os.environ.get('BRAI_IDENTITY_MODE') != 'telegram' or not os.path.isabs(path)
            or not os.path.isabs(os.environ.get('BRAI_TELEGRAM_LOCAL_ROOT', '')) or extra.get('local_mode') is not True
            or extra.get('base_url') != 'http://localhost/bot'
            or extra.get('base_file_url') != 'http://localhost/file/bot'):
        raise RuntimeError('Invalid local Telegram ingress configuration')

    def request(limits):
        options = {'limits': limits} if limits is not None else {}
        transport = AsyncHTTPTransport(uds=path, **options)
        return request_class(**request_kwargs, httpx_kwargs={'transport': transport, 'trust_env': False})

    return request(pool_limits), adapter._instrument_polling_request(request(updates_limits))
