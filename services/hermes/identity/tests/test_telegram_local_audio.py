# ABOUTME: Проверяет потоковый приём voice, audio и аудиодокументов локального Bot API.
# ABOUTME: Использует настоящий PTB get_file и ingress capture с вымышленным сообщением и локальным файлом.
from __future__ import annotations
import ast
import asyncio
from contextlib import contextmanager
from functools import cache
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
from types import MethodType, SimpleNamespace
import unittest
from unittest.mock import AsyncMock, Mock, patch
import wave

try:
    from telegram import Bot, File, Message, __version__ as ptb_version
except ImportError:
    ptb_version = None

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from files import transport
from identity import native_ingress
from identity.telegram_local_audio import audio_hooks


@cache
def patched_adapter_class():
    """Наложить поставляемую секцию на исходную fixture в отдельном временном каталоге."""
    relative = 'plugins/platforms/telegram/adapter.py'
    identity = Path(__file__).resolve().parents[1]
    marker = f'--- a/{relative}\n+++ b/{relative}\n'
    delta = marker + (identity / 'native.patch').read_text().rsplit(marker, 1)[1].split('--- a/', 1)[0]
    with tempfile.TemporaryDirectory() as directory:
        target = Path(directory) / relative
        target.parent.mkdir(parents=True)
        shutil.copyfile(identity / 'tests/fixtures/ordinary_release' / relative, target)
        subprocess.run(['git', 'apply', '-'], cwd=directory, input=delta, text=True, check=True)
        tree = ast.parse(target.read_text())
    return next(node for node in tree.body if isinstance(node, ast.ClassDef) and node.name == 'TelegramAdapter')


def pinned_adapter_method(name, **namespace):
    fixture = 'plugins/platforms/telegram/adapter.py'
    method, = (node for node in patched_adapter_class().body
               if isinstance(node, (ast.AsyncFunctionDef, ast.FunctionDef)) and node.name == name)
    code = ast.fix_missing_locations(ast.Module(body=[method], type_ignores=[]))
    exec(compile(code, str(fixture), 'exec'), namespace)
    return namespace[name]


class LocalAudioTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name) / 'api'
        self.cache = Path(temp.name) / 'ingress'
        self.cache.mkdir()
        self.file = self.root / '123:fixture' / 'documents' / 'file_5.wav'
        self.file.parent.mkdir(parents=True)
        self.file.write_bytes(b'OggSfixture')
        self.adapter = SimpleNamespace(
            config=SimpleNamespace(extra={'local_mode': True, 'base_url': 'http://127.0.0.1/bot'}),
            _max_doc_bytes=2 * 1024**3, _cache_inbound_av=AsyncMock(return_value=True),
            _cache_inbound_document=AsyncMock(return_value=True), _surface_media_cache_failure=AsyncMock())
        self.capture = AsyncMock(wraps=transport.capture)
        base = SimpleNamespace(_AUDIO_MIME_TYPES={'.ogg': 'audio/ogg', '.wav': 'audio/wav'},
                               SUPPORTED_IMAGE_DOCUMENT_TYPES={'.png': 'image/png'},
                               SUPPORTED_VIDEO_TYPES={'.mp4': 'video/mp4', '.webm': 'video/webm'},
                               get_audio_cache_dir=lambda: self.cache)
        self.enterContext(patch.dict(sys.modules, {
            'gateway.platforms.base': base, 'gateway.platforms.event': SimpleNamespace(
                MessageType=SimpleNamespace(AUDIO='audio')),
            'tools.audio_container': SimpleNamespace(sniff_audio_ext=self.sniff),
            'brai_files': SimpleNamespace(capture=self.capture)}))
        self.hooks = audio_hooks(self.adapter, self.root, native_ingress.message_admitted)
        admitted = native_ingress._admitted_message.set(('42', '42', '51'))
        self.addCleanup(native_ingress._admitted_message.reset, admitted)
        self.get_file = AsyncMock()
        self.bytearray = AsyncMock()

    @staticmethod
    def sniff(prefix, fallback):
        if prefix[:4] == b'RIFF' and prefix[8:12] == b'WAVE':
            return '.wav'
        return fallback

    def message(self, kind, filename='clip.wav', mime='audio/wav', sender=42):
        source = SimpleNamespace(file_id='file-id', file_size=self.file.stat().st_size,
                                 file_name=filename, mime_type=mime, get_file=self.get_file)
        self.get_file.return_value = SimpleNamespace(file_id=source.file_id, file_path=str(self.file),
                                                    download_as_bytearray=self.bytearray)
        return SimpleNamespace(message_id=51, from_user=SimpleNamespace(id=sender, is_bot=False),
                               chat=SimpleNamespace(id=sender), **{kind: source})

    def event(self, msg, kind):
        return SimpleNamespace(media_urls=[], media_types=[], media_text_inlined=[], message_type=kind,
                               message_id=msg.message_id, raw_message=msg, text='caption', metadata={})

    async def dispatch(self, msg, event, kind):
        # Эта сигнатура и аргументы соответствуют _handle_media_message закреплённого адаптера.
        if kind == 'document':
            return await self.hooks['_cache_inbound_document'](msg, event)
        label, ext, mime = {'voice': ('voice message', '.ogg', 'audio/ogg'),
                            'audio': ('audio file', '.mp3', 'audio/mp3'),
                            'video': ('video file', '.mp4', 'video/mp4')}[kind]
        return await self.hooks['_cache_inbound_av'](msg, event, getattr(msg, kind), label, kind, ext, mime)

    def assert_captured(self, event, expected_digest):
        path, = map(Path, event.media_urls)
        self.assertEqual(path.parent, self.cache)
        self.assertEqual(path.stat().st_size, self.file.stat().st_size)
        with path.open('rb') as stream:
            self.assertEqual(hashlib.file_digest(stream, 'sha256').digest(), expected_digest)
        self.assertEqual(event._brai_identity_inputs, [
            {'path': str(path), 'itemId': '51:0', 'groupId': '51', 'caption': 'caption'}])
        self.bytearray.assert_not_awaited()
        self.adapter._surface_media_cache_failure.assert_not_awaited()
        self.assertFalse(any(self.cache.glob('*.part')))
        return path

    async def test_large_local_file_in_audio_and_document_reaches_ingress_capture(self):
        with wave.open(str(self.file), 'wb') as wav:
            wav.setparams((2, 2, 48000, 0, 'NONE', 'not compressed'))
            for _ in range(130):
                wav.writeframesraw(bytes(48000 * 4))
        size = self.file.stat().st_size
        self.assertGreater(size, 23 * 1024**2)
        fdopen = os.fdopen
        reads = []

        @contextmanager
        def observed_file(fd, mode, *args, **kwargs):
            with fdopen(fd, mode, *args, **kwargs) as stream:
                if mode != 'rb':
                    yield stream
                    return
                def read_chunk(n=-1):
                    self.assertTrue(0 < n < size, 'source must be read in bounded chunks')
                    reads.append(n)
                    return stream.read(n)
                yield Mock(wraps=stream, read=read_chunk)

        with self.file.open('rb') as stream:
            digest = hashlib.file_digest(stream, 'sha256').digest()
        for kind in ('audio', 'document'):
            with self.subTest(kind=kind):
                msg = self.message(kind)
                event = self.event(msg, kind)
                reads.clear()
                with patch('identity.telegram_local_audio.os.fdopen', observed_file):
                    self.assertFalse(await self.dispatch(msg, event, kind))
                self.assertGreater(len(reads), 1)
                self.assertEqual(self.assert_captured(event, digest).suffix, '.wav')
                if kind == 'document':
                    self.assertEqual((event.message_type, event.media_text_inlined), ('audio', [False]))
        self.assertEqual(self.capture.await_count, 2)
        self.adapter._cache_inbound_av.assert_not_awaited()
        self.adapter._cache_inbound_document.assert_not_awaited()

    @unittest.skipUnless(ptb_version == '22.8', 'Нужен закреплённый python-telegram-bot 22.8')
    async def test_ptb_get_file_hands_local_absolute_path_to_capture(self):
        bot = Bot('123:fixture', local_mode=True, base_url='http://127.0.0.1/bot')
        size = self.file.stat().st_size
        doc = {'file_id': 'file-id', 'file_unique_id': 'unique-id', 'file_size': size,
               'file_name': 'clip.ogg', 'mime_type': 'audio/ogg'}
        msg = Message.de_json({'message_id': 51, 'date': 1, 'chat': {'id': 42, 'type': 'private'},
                               'from': {'id': 42, 'first_name': 'fixture', 'is_bot': False},
                               'document': doc}, bot)
        event = self.event(msg, 'document')
        response = {'file_id': doc['file_id'], 'file_unique_id': doc['file_unique_id'],
                    'file_size': size, 'file_path': str(self.file)}
        handle_media = pinned_adapter_method('_handle_media_message')
        adapter = SimpleNamespace(**self.hooks, _is_user_authorized_from_message=native_ingress.message_admitted,
                                  _should_process_message=lambda _: True, _media_message_type=lambda _: 'document',
                                  _build_message_event=lambda *_, **__: event,
                                  _apply_telegram_group_observe_attribution=lambda item: item,
                                  handle_message=AsyncMock())
        with patch.object(Bot, '_post', new_callable=AsyncMock, return_value=response) as post, \
                patch.object(File, 'download_as_bytearray', self.bytearray):
            await handle_media(adapter, SimpleNamespace(message=msg, update_id=61), None)
        adapter.handle_message.assert_awaited_once_with(event)
        self.assertEqual(post.await_args.args[:2], ('getFile', {'file_id': 'file-id'}))
        self.assert_captured(event, hashlib.sha256(self.file.read_bytes()).digest())

    async def test_voice_and_audio_document_report_handled_capture(self):
        self.capture.side_effect = None
        self.capture.return_value = True
        for kind, ext, mime in [('voice', '.ogg', 'audio/ogg'), ('document', '.webm', 'audio/webm'),
                                ('document', '.wav', 'application/octet-stream')]:
            with self.subTest(kind=kind, ext=ext):
                self.capture.reset_mock()
                msg = self.message(kind, 'clip' + ext, mime)
                event = self.event(msg, kind)
                self.assertTrue(await self.dispatch(msg, event, kind))
                self.capture.assert_awaited_once_with(self.adapter, event)
                self.assertEqual(len(event.media_urls), 1)
                self.assertTrue(event.media_types[0].startswith('audio/'))
        self.adapter._cache_inbound_av.assert_not_awaited()
        self.adapter._cache_inbound_document.assert_not_awaited()
        self.bytearray.assert_not_awaited()

    async def test_video_and_other_documents_use_original_handlers(self):
        for kind, filename, mime in [('video', 'clip.mp4', 'video/mp4'), ('document', 'clip.webm', 'video/webm'),
                                     ('document', 'image.png', 'image/png'), ('document', 'notes.pdf', 'application/pdf')]:
            with self.subTest(kind=kind, filename=filename):
                msg = self.message(kind, filename, mime)
                event = self.event(msg, kind)
                self.assertTrue(await self.dispatch(msg, event, kind))
                if kind == 'document':
                    self.adapter._cache_inbound_document.assert_awaited_with(msg, event)
                else:
                    self.adapter._cache_inbound_av.assert_awaited_once_with(msg, event, msg.video, 'video file',
                                                                            'video', '.mp4', 'video/mp4')
        self.get_file.assert_not_awaited()
        self.capture.assert_not_awaited()

    async def test_changed_attachment_is_rejected_before_capture(self):
        for change in ('different id', 'different size', 'outside root'):
            with self.subTest(change=change):
                msg = self.message('document')
                event = self.event(msg, 'document')
                if change == 'different id':
                    self.get_file.return_value.file_id = 'different'
                elif change == 'different size':
                    self.file.write_bytes(self.file.read_bytes() + b'x')
                else:
                    outside = self.root.parent / 'outside.wav'
                    outside.write_bytes(self.file.read_bytes())
                    self.get_file.return_value.file_path = str(outside)
                self.assertFalse(await self.dispatch(msg, event, 'document'))
                self.adapter._surface_media_cache_failure.assert_awaited_once()
                self.adapter._surface_media_cache_failure.reset_mock()
                self.capture.assert_not_awaited()
                self.assertEqual(event.media_urls, [])
                self.assertEqual(list(self.cache.iterdir()), [])

    async def test_another_sender_cannot_download_the_admitted_attachment(self):
        for kind in ('voice', 'audio', 'document'):
            with self.subTest(kind=kind):
                msg = self.message(kind, sender=43)
                with self.assertRaises(PermissionError):
                    await self.dispatch(msg, self.event(msg, kind), kind)
        self.get_file.assert_not_awaited()
        self.capture.assert_not_awaited()
        self.assertEqual(list(self.cache.iterdir()), [])


@unittest.skipUnless(ptb_version == '22.8', 'Нужен закреплённый python-telegram-bot 22.8')
class LocalBotTransportTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        import httpx
        from telegram.request import HTTPXRequest

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / 'bot.sock'
        self.extra = {'local_mode': True, 'base_url': 'http://localhost/bot',
                      'base_file_url': 'http://localhost/file/bot'}
        self.enterContext(patch.dict(os.environ, {
            'BRAI_TELEGRAM_LOCAL_ROOT': tmp.name, 'BRAI_TELEGRAM_LOCAL_SOCKET': str(self.path),
            'BRAI_IDENTITY_MODE': 'telegram', 'HTTP_PROXY': 'http://127.0.0.1:9', 'NO_PROXY': ''}))
        limits = SimpleNamespace(platform_httpx_limits=lambda: httpx.Limits(max_keepalive_connections=5))
        self.enterContext(patch.dict(sys.modules, {'gateway.platforms._http_client_limits': limits}))
        self.adapter = SimpleNamespace(config=SimpleNamespace(extra=self.extra),
                                       _observe_polling_request_result=Mock(),
                                       _fallback_ips=Mock(side_effect=AssertionError('unexpected IP discovery')))
        generation = SimpleNamespace(get=lambda: 7)
        instrument = pinned_adapter_method('_instrument_polling_request', _POLLING_GENERATION_CONTEXT=generation)
        self.adapter._instrument_polling_request = MethodType(instrument, self.adapter)
        self.build = pinned_adapter_method('_build_ptb_requests', os=os, HTTPXRequest=HTTPXRequest,
                                          env_int=lambda _, default: default, env_float=lambda _, default: default)
        self.dns = self.enterContext(patch('socket.getaddrinfo', side_effect=AssertionError('unexpected DNS')))
        self.internet = Mock(side_effect=AssertionError('unexpected TCP'))
        original = socket.socket.connect

        def unix_only(sock, address):
            if sock.family != socket.AF_UNIX:
                return self.internet(sock.family)
            return original(sock, address)

        self.enterContext(patch.object(socket.socket, 'connect', unix_only))

    def tearDown(self):
        self.dns.assert_not_called()
        self.internet.assert_not_called()
        self.adapter._fallback_ips.assert_not_called()

    async def bot(self):
        general, polling = await self.build(self.adapter)
        await self.enterAsyncContext(general)
        await self.enterAsyncContext(polling)
        return Bot('123:fixture', request=general, get_updates_request=polling, **self.extra)

    async def test_get_me_and_instrumented_get_updates_use_same_unix_listener(self):
        paths = []
        replies = {'/bot123:fixture/getMe': {'id': 123, 'is_bot': True, 'first_name': 'fixture'},
                   '/bot123:fixture/getUpdates': [{'update_id': 42}]}

        async def serve(reader, writer):
            try:
                header = await reader.readuntil(b'\r\n\r\n')
                request, *lines = header.decode('ascii').split('\r\n')
                method, path, _ = request.split()
                headers = dict(line.lower().split(': ', 1) for line in lines if line)
                await reader.readexactly(int(headers.get('content-length', 0)))
                paths.append((method, path, headers['host']))
                body = json.dumps({'ok': True, 'result': replies[path]}).encode()
                writer.write(f'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {len(body)}'
                             '\r\nConnection: close\r\n\r\n'.encode() + body)
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        server = await asyncio.start_unix_server(serve, path=self.path)
        async with server:
            bot = await self.bot()
            self.assertEqual((await bot.get_me()).id, 123)
            self.adapter._observe_polling_request_result.assert_not_called()
            self.assertEqual([update.update_id for update in await bot.get_updates(timeout=0)], [42])
        self.assertEqual(paths, [('POST', path, 'localhost') for path in replies])
        self.adapter._observe_polling_request_result.assert_called_once()
        self.assertEqual(self.adapter._observe_polling_request_result.call_args.args[1], 7)

    async def test_missing_or_broken_socket_fails_both_channels_without_tcp(self):
        from telegram.error import NetworkError

        bot = await self.bot()
        for state in ('absent', 'regular file'):
            with self.subTest(socket=state):
                if state == 'regular file':
                    self.path.touch()
                with self.assertRaises(NetworkError):
                    await bot.get_me()
                with self.assertRaises(NetworkError):
                    await bot.get_updates(timeout=0)

    def construct_adapter(self, extra):
        # Полный __init__ из поставки. Инициализация базового SDK и его таймеры изолированы.
        config = SimpleNamespace(extra=extra)
        adapter = Mock()
        parent = SimpleNamespace(__init__=lambda value, _: setattr(adapter, 'config', value))
        adapter._coerce_bool_extra = MethodType(pinned_adapter_method('_coerce_bool_extra'), adapter)
        initialize = pinned_adapter_method('__init__', os=os, asyncio=asyncio, super=lambda: parent,
                                           Platform=SimpleNamespace(TELEGRAM='telegram'),
                                           env_float=lambda _, default: default)
        with patch.dict(sys.modules, {'hermes_constants': SimpleNamespace(get_hermes_home=lambda: self.path.parent)}):
            initialize(adapter, config)
        return adapter

    async def test_local_mode_preserves_queue_and_rejects_incomplete_configuration(self):
        extra = {'drop_pending_on_cold_boot': True}
        adapter = self.construct_adapter(extra)
        self.assertIs(adapter._drop_pending_on_cold_boot, False)
        self.assertEqual(adapter._max_doc_bytes, 2 * 1024**3)
        self.assertEqual(extra, {**self.extra, 'drop_pending_on_cold_boot': False})
        for mode in ('worker', 'ingress'):
            with self.subTest(mode=mode), patch.dict(os.environ, BRAI_IDENTITY_MODE=mode):
                with self.assertRaises(RuntimeError):
                    await self.build(self.adapter)
        for name in ('BRAI_TELEGRAM_LOCAL_ROOT', 'BRAI_TELEGRAM_LOCAL_SOCKET'):
            for value in (None, ''):
                with self.subTest(name=name, value=value), patch.dict(os.environ):
                    if value is None:
                        del os.environ[name]
                    else:
                        os.environ[name] = value
                    with self.assertRaises(RuntimeError):
                        self.construct_adapter({})
                    with self.assertRaises(RuntimeError):
                        await self.build(self.adapter)

    async def test_cloud_configuration_uses_native_transport_without_local_settings(self):
        import httpx

        observed = []

        def cloud_response(request):
            observed.append((request.method, request.url.host, request.url.path))
            result = {'id': 123, 'first_name': 'fixture', 'is_bot': True} if request.url.path.endswith('/getMe') else []
            return httpx.Response(200, json={'ok': True, 'result': result})

        factory = Mock(side_effect=lambda *_, **__: httpx.MockTransport(cloud_response))
        scope = dict(TelegramFallbackTransport=factory, platform_ssl_context=lambda: True,
                     resolve_proxy_url=Mock(return_value=None), tcp_keepalive_socket_options=lambda: [],
                     logger=Mock())
        self.adapter.name = 'fixture'
        self.adapter.config.extra = {}
        with patch.dict(os.environ), patch.dict(self.build.__globals__, scope), \
                patch.object(self.adapter, '_fallback_ips', return_value=['192.0.2.1']) as fallback:
            for key in ('BRAI_TELEGRAM_LOCAL_SOCKET', 'BRAI_TELEGRAM_LOCAL_ROOT', 'HERMES_TELEGRAM_DISABLE_FALLBACK_IPS'):
                os.environ.pop(key, None)
            cloud = self.construct_adapter({})
            self.assertEqual(cloud.config.extra, {})
            self.assertIs(cloud._drop_pending_on_cold_boot, True)
            self.assertEqual(cloud._max_doc_bytes, 20 * 1024**2)
            general, polling = await self.build(self.adapter)
            async with general, polling:
                bot = Bot('123:fixture', request=general, get_updates_request=polling)
                self.assertEqual((await bot.get_me()).id, 123)
                self.assertEqual(list(await bot.get_updates(timeout=0)), [])
        fallback.assert_called_once_with()
        self.assertEqual(factory.call_count, 2)
        self.assertEqual(observed, [('POST', 'api.telegram.org', '/bot123:fixture/getMe'),
                                    ('POST', 'api.telegram.org', '/bot123:fixture/getUpdates')])
