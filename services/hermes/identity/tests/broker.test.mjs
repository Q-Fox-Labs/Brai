// ABOUTME: Проверяет Python broker и постоянные операции доступа Hermes.
// ABOUTME: Запускает только синтетические тесты без системных служб.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const directory = fileURLToPath(new URL('.', import.meta.url));
const root = resolve(directory, '../../../..');
const fixtureRoot = mkdtempSync(join(tmpdir(), 'brai-broker-tests-'));

try {
 for (const pattern of ['test_broker.py', 'test_dev_release_broker.py', 'test_development_runner.py', 'test_development_decisions.py', 'test_development_interactions.py', 'test_project_*.py', 'test_storage_cleanup.py', 'test_lifecycle.py', 'test_diagnostics.py']) {
  const identityPackage = pattern === 'test_storage_cleanup.py';
  const result = spawnSync('python3', [
    '-B',
    '-m',
    'unittest',
    'discover',
    '-s',
    identityPackage ? 'identity/tests' : 'services/hermes/identity/tests',
    '-p',
    pattern,
  ], {
    cwd: identityPackage ? join(root, 'services/hermes') : root,
    encoding: 'utf8',
    env: {
      ...process.env,
      BRAI_BROKER_TMP: fixtureRoot,
      PYTHONDONTWRITEBYTECODE: '1',
    },
  });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stdout + '\n' + result.stderr);
  process.stdout.write(result.stdout);
 }
} finally {
  rmSync(fixtureRoot, { recursive: true, force: true });
}
