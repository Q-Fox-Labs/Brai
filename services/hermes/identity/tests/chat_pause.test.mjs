// ABOUTME: Запускает проверки устойчивой паузы и её Unix duplex границы.
// ABOUTME: Фикстуры изолированы от рабочих профилей, Auth и Telegram.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startProcess } from '../../tests/cli-process.mjs';
import { fileURLToPath } from 'node:url';

test('trusted chat pause persistence, races, cancellation and duplex startup', async t => {
  const { result: pending } = startProcess(process.env.PYTHON || 'python3',
    ['-B', '-m', 'unittest', 'discover', '-s', fileURLToPath(new URL('.', import.meta.url)), '-p', 'test_chat_pause.py', '-v'],
    { signal: t.signal });
  const result = await pending;
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr || 'Chat pause tests failed');
});
