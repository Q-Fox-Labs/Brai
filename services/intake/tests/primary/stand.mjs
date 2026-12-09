// ABOUTME: Читает защищённую конфигурацию однократного полного прогона Telegram.
// ABOUTME: Привязывает проверку к UUID стенда, отдельным UID и локальным сокетам.
import { lstat, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { disposableIntakeFixture } from '../../../../deploy/intake-test-namespace.mjs';

export function requireThat(ok, code) { if (!ok) throw Error(code); }

export const endpoints = Object.freeze({ natsPort: 24343, temporalPort: 17233, botApiPort: 18190 });
const subjectId = /^[a-z][a-z0-9_]{0,63}$/;
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const decimal = /^[1-9][0-9]*$/;
const syntheticUid = uid => Number.isInteger(uid) && uid >= 62000 && uid < 64000;

export async function readStand(path) {
  requireThat(disposableIntakeFixture(), 'DISPOSABLE_NETWORK_NAMESPACE_REQUIRED');
  requireThat(process.getuid() === 0, 'DISPOSABLE_OWNER_WITNESS_UID_LAUNCHER_REQUIRED');
  requireThat(typeof path === 'string' && /^\/var\/lib\/brai-tests\/telegram\/[a-f0-9-]{36}\/workflow\/primary\.json$/.test(path) &&
    await realpath(path) === path, 'CONFIG_OUTSIDE_DISPOSABLE_STAND');
  for (let parent = dirname(path); parent !== '/'; parent = dirname(parent)) {
    const dir = await lstat(parent);
    requireThat(dir.isDirectory() && dir.uid === 0 && !(dir.mode & 0o022), 'UNPROTECTED_STAND_DIRECTORY');
  }
  const info = await lstat(path);
  requireThat(info.isFile() && info.nlink === 1 && info.uid === 0 && !(info.mode & 0o077), 'PROTECTED_FIXTURE_CONFIG_REQUIRED');
  const c = JSON.parse(await readFile(path, 'utf8'));
  requireThat(uuid.test(c.runId) && Array.isArray(c.routes) && c.routes.length === 2, 'TWO_SYNTHETIC_ROUTES_REQUIRED');
  const root = '/var/lib/brai-tests/telegram/' + c.runId + '/workflow';
  requireThat(path === join(root, 'primary.json'), 'CONFIG_OUTSIDE_DISPOSABLE_STAND');
  for (const [key, port] of Object.entries(endpoints)) {
    requireThat(c[key] === port, 'INVALID_FIXTURE_PORT');
  }
  requireThat(Number.isSafeInteger(c.waitMs) && c.waitMs > 0 && c.temporalNamespace === 'intake_test',
    'DISPOSABLE_TEMPORAL_AND_TEST_DEADLINE_REQUIRED');
  requireThat(c.natsUser === 'fixture' && typeof c.natsPassword === 'string' && c.natsPassword,
    'FIXTURE_NATS_IDENTITY_REQUIRED');
  for (const route of c.routes) {
    requireThat(['botId', 'chatId', 'threadId'].every(key => typeof route[key] === 'string' && decimal.test(route[key]) &&
      Number.isSafeInteger(Number(route[key]))) && route.threadId !== '1', 'INVALID_SYNTHETIC_ADDRESS');
    requireThat(uuid.test(route.profileId) && uuid.test(route.ownerId) && syntheticUid(route.uid), 'INVALID_SYNTHETIC_PROFILE');
    requireThat(subjectId.test(route.reader) && subjectId.test(route.inboxReader), 'INVALID_READER');
  }
  for (const field of ['uid', 'profileId', 'ownerId', 'chatId', 'threadId', 'reader', 'inboxReader']) {
    requireThat(c.routes[0][field] !== c.routes[1][field], 'DISTINCT_PROFILES_AND_TOPICS_REQUIRED');
  }
  requireThat(c.routes[0].botId === c.routes[1].botId, 'ONE_SYNTHETIC_BOT_REQUIRED');
  requireThat(syntheticUid(c.ingressUid) && syntheticUid(c.bridgeUid) &&
    new Set([c.ingressUid, c.bridgeUid, ...c.routes.map(route => route.uid)]).size === 4,
    'DISTINCT_FIXTURE_PROCESS_UIDS_REQUIRED');
  return { ...c, root, gatewaySocket: join(root, 'intake-socket', 'gateway.sock'),
    memorySocket: join(root, 'backend', 'memory-admin.sock') };
}
