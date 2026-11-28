// ABOUTME: Запускает isolated private identity route regressions в штатном наборе Hermes.
// ABOUTME: Python проверяет реальные incoming/guard без сети и фонового factory recovery.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('identity worker accepts only Root-bound private routes for its canonical owner', { timeout: 15000 }, () => {
  const cwd = fileURLToPath(new URL('../telegram/tests/', import.meta.url));
  const result = spawnSync('python3', [
    '-B', '-m', 'unittest', 'test_plugin.PrivateIdentityRouteTests', '-v',
  ], { cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /Ran 3 tests\b/);
  assert.doesNotMatch(result.stderr, /\bskipped\b/i);
});


test('native Telegram topic naming and requested renames keep the verified route', { timeout: 15000 }, () => {
  const cwd = fileURLToPath(new URL('../telegram/tests/', import.meta.url));
  const result = spawnSync('python3', [
    '-B', '-m', 'unittest', 'test_plugin.ImplicitTopicTests', 'test_plugin.ManualTopicRenameTests', 'test_topic_names.TopicSocketTests', '-v',
  ], { cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /Ran 18 tests\b/);
  assert.doesNotMatch(result.stderr, /\bskipped\b/i);
});

test('Welcome ignores Telegram service events and preserves the file refusal on replay', { timeout: 15000 }, () => {
  const cwd = fileURLToPath(new URL('../identity/tests/', import.meta.url));
  const result = spawnSync('python3', [
    '-B', '-m', 'unittest', 'test_telegram_runtime.WelcomeServiceEventTest', '-v',
  ], { cwd, encoding: 'utf8', timeout: 10000, maxBuffer: 1024 * 1024 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /Ran 2 tests\b/);
  assert.doesNotMatch(result.stderr, /\bskipped\b/i);
});
