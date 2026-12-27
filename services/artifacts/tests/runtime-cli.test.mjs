// ABOUTME: Проверяет отказ отдельного runtime artifacts до открытия внешних ресурсов.
// ABOUTME: Запускает собственный subprocess без конфигурации и секретов.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('runtime CLI fails safely on missing configuration without opening resources', async t => {
  const entry = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const child = spawn(process.execPath, [entry], {
    env: {}, stdio: ['ignore', 'pipe', 'pipe'], signal: t.signal,
  });
  let out = '', error = '', timer;
  child.stdout.on('data', chunk => { out += chunk; });
  child.stderr.on('data', chunk => { error += chunk; });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({code, signal}));
    // Отсчитываем время завершения после сообщения об ошибке. Запуск Node
    // и загрузка зависимостей зависят от нагрузки параллельной сборки.
    child.stderr.once('data', () => {
      timer = setTimeout(() => reject(new Error('Runtime did not exit after startup failure')), 5000);
    });
  });
  try {
    const result = await exited;
    assert.equal(result.code, 1);
    assert.equal(result.signal, null);
    assert.equal(out, '');
    const record = JSON.parse(error.trim());
    assert.equal(record.event, 'startup-failed');
    assert.equal(record.code, 'STARTUP_FAILED');
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});
