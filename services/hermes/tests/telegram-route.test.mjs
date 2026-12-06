// ABOUTME: Запускает isolated private identity route regressions в штатном наборе Hermes.
// ABOUTME: Python проверяет реальные incoming/guard без сети и фонового factory recovery.
import { startProcess } from './cli-process.mjs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('identity worker accepts only Root-bound private routes for its canonical owner', async t => {
  const cwd = fileURLToPath(new URL('../telegram/tests/', import.meta.url));
  const { result: pending } = startProcess('python3', [
    '-B', '-m', 'unittest', 'test_plugin.PrivateIdentityRouteTests', '-v',
  ], { cwd, signal: t.signal });
  const result = await pending;
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /Ran 3 tests\b/);
  assert.doesNotMatch(result.stderr, /\bskipped\b/i);
});


test('native Telegram topic naming and requested renames keep the verified route', async t => {
  const cwd = fileURLToPath(new URL('../telegram/tests/', import.meta.url));
  const { result: pending } = startProcess('python3', [
    '-B', '-m', 'unittest', 'test_plugin.ImplicitTopicTests', 'test_plugin.ManualTopicRenameTests', 'test_topic_names.TopicSocketTests', '-v',
  ], { cwd, signal: t.signal });
  const result = await pending;
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stderr, /Ran 18 tests\b/);
  assert.doesNotMatch(result.stderr, /\bskipped\b/i);
});
