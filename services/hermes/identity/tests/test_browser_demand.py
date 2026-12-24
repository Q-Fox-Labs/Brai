# ABOUTME: Проверяет холодный CDP, параллельные запросы и закрытие после задачи.
import asyncio
import unittest
from unittest.mock import AsyncMock, patch

from identity import browser_demand


class BrowserDemandTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.working = False
        self.commands = []
        self.backend = None

        async def respond(reader, writer):
            try:
                await reader.readexactly(4)
                writer.write(b'CDP\n')
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()

        async def command(action):
            self.commands.append(action)
            if action == 'start':
                self.backend = await asyncio.start_server(respond, '127.0.0.1', 0)
                browser_demand.CHROME_PORT = self.backend.sockets[0].getsockname()[1]
            else:
                self.backend.close()
                await self.backend.wait_closed()

        self.browser = browser_demand.BrowserDemand(lambda: self.working)
        self.browser._command = command
        self.browser._graceful_exit = AsyncMock()
        self.backend_port = patch('identity.browser_demand.CHROME_PORT', 0)
        self.backend_port.start()
        self.addCleanup(self.backend_port.stop)
        self.frontend_port = patch('identity.browser_demand.CDP_PORT', 0)
        self.frontend_port.start()
        self.addCleanup(self.frontend_port.stop)
        await self.browser.open()
        self.port = self.browser.server.sockets[0].getsockname()[1]
        self.addAsyncCleanup(self.browser.close)

    async def request(self, payload):
        reader, writer = await asyncio.open_connection('127.0.0.1', self.port)
        try:
            writer.write(payload)
            await writer.drain()
            writer.write_eof()
            return await asyncio.wait_for(reader.read(), 5)
        finally:
            writer.close()
            await writer.wait_closed()

    async def test_cold_probe_and_jobs(self):
        self.assertEqual(await self.request(b''), b'')
        self.assertEqual(await self.request(b'GET '), b'')
        self.working = True
        self.browser.task_ended()
        self.assertEqual(self.commands, [])
        self.assertEqual(await asyncio.gather(self.request(b'GET '), self.request(b'GET ')), [b'CDP\n'] * 2)
        self.assertEqual(self.commands, ['start'])
        self.browser.task_ended()  # Другая работа ещё пользуется тем же браузером.
        self.assertIsNone(self.browser.idle_timer)
        self.assertEqual(self.commands, ['start'])
        self.working = False
        self.browser.task_ended()
        timer = self.browser.idle_timer
        self.assertIsNotNone(timer)
        self.assertFalse(timer.cancelled())
        self.assertEqual(self.commands, ['start'])
        self.working = True
        self.assertEqual(await self.request(b'GET '), b'CDP\n')
        self.assertTrue(self.browser.started)
        self.assertEqual(self.commands, ['start'])
        self.working = False
        # Native background work can finish without a Telegram callback.
        self.browser.busy_check.cancel()
        self.browser._check_work()
        await asyncio.sleep(0)
        await self.browser.cleanup
        self.assertEqual(self.commands, ['start', 'stop'])
        self.browser._graceful_exit.assert_awaited_once()

    async def test_stop_rejected_once_is_retried_without_another_request(self):
        self.working = True
        self.assertEqual(await self.request(b'GET '), b'CDP\n')
        self.working = False
        command = self.browser._command
        self.browser._command = AsyncMock(side_effect=ConnectionError())
        with self.assertLogs('identity.browser_demand', level='ERROR'):
            await self.browser._stop_if_idle()
        self.assertTrue(self.browser.started)
        self.assertIsNotNone(self.browser.idle_timer)
        self.browser._command = command
        self.browser._cancel_idle()
        await self.browser._stop_if_idle()
        self.assertEqual(self.commands, ['start', 'stop'])

    async def test_sessions_are_private_to_one_launch(self):
        import tempfile
        from pathlib import Path
        from identity.browser_windows import prepare
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            old = home / 'browser/profile/Default/Sessions'
            old.mkdir(parents=True)
            (old / 'Session_1').write_bytes(b'previous')
            state = old.parent / 'Cookies'
            state.write_bytes(b'persistent')
            for n in range(3):
                transient = home / 'journal'
                transient.mkdir()
                prepare(home, transient, 'start')
                self.assertEqual(list(old.iterdir()), [])
                (old / 'Session_1').write_bytes(b'current')
                self.assertEqual((transient / 'Session_1').read_bytes(), b'current')
                prepare(home, transient, 'stop')
                self.assertEqual((old / 'Session_1').read_bytes(), b'previous')
                transient.rename(home / str(n))
                self.assertFalse(old.is_symlink())
                self.assertEqual(state.read_bytes(), b'persistent')

    async def test_fresh_profile_crash_and_untrusted_paths(self):
        import tempfile
        from pathlib import Path
        from identity.browser_windows import prepare
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            profile = home / 'browser/profile'
            profile.mkdir(parents=True)
            target = home / 'private'
            target.mkdir()
            prepare(home, target, 'start')
            target.rmdir()  # mount disappeared on reboot
            target.mkdir()
            prepare(home, target, 'start')
            prepare(home, target, 'stop')
            sessions = profile / 'Default/Sessions'
            self.assertFalse(sessions.is_symlink())
            sessions.symlink_to(home)
            with self.assertRaises((OSError, ValueError)):
                prepare(home, home / 'next', 'start')
            self.assertEqual(sessions.readlink(), home)
            sessions.unlink()
            sessions.parent.rmdir()
            sessions.parent.symlink_to(home)
            with self.assertRaises(OSError):
                prepare(home, home / 'next', 'start')
            self.assertFalse((home / 'Sessions').is_symlink())
