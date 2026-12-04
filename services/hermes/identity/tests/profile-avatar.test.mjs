// ABOUTME: Запускает проверки персонального Telegram-аватара в штатной проверке Hermes.
// ABOUTME: Входы синтетические, а рендер проверяется на системном OpenCV при его наличии.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('Telegram avatar selection, isolation and locally animated face geometry', () => {
  const script = fileURLToPath(new URL('./test_profile_avatar.py', import.meta.url));
  const result = spawnSync('python3', ['-B', script], { encoding: 'utf8' });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
