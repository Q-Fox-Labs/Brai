// ABOUTME: Проверяет сквозной текстовый Telegram-маршрут на одноразовом стенде.
// ABOUTME: Не реализует ни одного порта Brai; свидетельства берутся у их владельцев.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, lstat, writeFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect } from 'nats';
import { Client, Connection } from '@temporalio/client';
import { disposableIntakeFixture } from '../../../../deploy/intake-test-namespace.mjs';
import { startTelegram } from './telegram.mjs';

function requireThat(ok, code) { if (!ok) throw Error(code); }
const subjectId = /^[a-z][a-z0-9_]{0,63}$/;
const uuid = /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
function validPort(port) { return Number.isSafeInteger(port) && port >= 1024 && port <= 65535; }

function validate(c) {
  requireThat(uuid.test(c.runId) && Array.isArray(c.routes) && c.routes.length === 2, 'TWO_SYNTHETIC_ROUTES_REQUIRED');
  for (const p of ['natsPort', 'botApiPort', 'temporalPort']) requireThat(validPort(c[p]), 'INVALID_FIXTURE_PORT');
  requireThat(new Set([c.natsPort, c.botApiPort, c.temporalPort]).size === 3, 'DUPLICATE_FIXTURE_PORT');
  requireThat(Number.isSafeInteger(c.waitMs) && c.waitMs > 0 && c.temporalNamespace === 'intake_test',
    'DISPOSABLE_TEMPORAL_AND_TEST_DEADLINE_REQUIRED');
  requireThat(typeof c.natsUser === 'string' && c.natsUser && typeof c.natsPassword === 'string' && c.natsPassword,
    'FIXTURE_NATS_IDENTITY_REQUIRED');
  for (const r of c.routes) {
    requireThat(['botId', 'chatId', 'threadId'].every(k => /^[1-9][0-9]*$/.test(r[k]) &&
      Number.isSafeInteger(Number(r[k]))) && r.threadId !== '1', 'INVALID_SYNTHETIC_ADDRESS');
    requireThat(uuid.test(r.profileId) && typeof r.ownerId === 'string' && r.ownerId &&
      Number.isInteger(r.uid) && r.uid >= 62000 && r.uid < 64000, 'INVALID_SYNTHETIC_PROFILE');
    requireThat(subjectId.test(r.reader) && subjectId.test(r.inboxReader), 'INVALID_READER');
  }
  for (const field of ['uid', 'profileId', 'ownerId', 'chatId', 'threadId', 'reader', 'inboxReader'])
    requireThat(c.routes[0][field] !== c.routes[1][field], 'DISTINCT_PROFILES_AND_TOPICS_REQUIRED');
}

function job(packet, kind) {
  const matches = Object.values(packet.jobs).filter(value => value.kind === kind);
  requireThat(matches.length === 1, 'WRONG_NUMBER_OF_' + kind.toUpperCase() + '_JOBS');
  return matches[0];
}

async function rpc(nc, subject, body, expectedError) {
  const response = await nc.request(subject, Buffer.from(JSON.stringify(body)), { timeout: 15000 });
  const status = Number(response.headers?.get('Nats-Service-Error-Code') ?? 0);
  if (expectedError) {
    requireThat(expectedError.includes(status), 'EXPECTED_OWNER_DENIAL');
    return;
  }
  if (status) throw Object.assign(Error('RPC_' + status), { status });
  return response.json();
}

async function until(stage, c, check) {
  const start = Date.now();
  do {
    const result = await check();
    if (result) return result;
    await sleep(100);
  } while (Date.now() - start < c.waitMs);
  throw Error(stage + '_TEST_DEADLINE');
}

async function exercise(c, bot, observer, temporal) {
  const captures = new Map();
  const watched = observer.subscribe('brai.intake.v1.ingress.telegram', { callback: (error, msg) => {
    if (error) return;
    const ev = msg.json();
    if (ev.type === 'message.incoming' && ev.data?.text)
      captures.set(ev.data.text, ev);
  } });
  const submitted = new Map();
  const topic = 'brai.hermes.intake.v1.deliver.submit';
  const deliveryCalls = observer.subscribe(topic, { callback: (error, msg) => {
    if (!error) { const payload = msg.json(); submitted.set(payload.packetId, payload); }
  } });
  const getPacket = (route, ev) =>
    rpc(observer, 'brai.intake.v1.get.' + route.reader, { source: ev.source, eventId: ev.eventId });
  const findPacket = (route, ev, state) => until(state.toUpperCase(), c, async () => {
    try {
      const p = await getPacket(route, ev);
      return p.state === state ? p : null;
    } catch (error) { if (error.status !== 404) throw error; }
  });
  const checkMaterial = async (route, packet, foreign, direction) => {
    const ref = packet.inboxRef;
    const provenance = { packetId: packet.id, materialId: packet.original.data.materialId,
      revision: packet.original.data.revision, inputHash: packet.inputHash };
    assert.deepEqual(ref.provenance, provenance);
    const input = { ownerId: route.ownerId, messageId: ref.messageId };
    const record = (await rpc(observer, 'brai.inbox.v1.get.' + route.inboxReader, input)).message;
    assert.deepEqual(record.provenance, provenance);
    assert.equal(record.text, packet.original.data.text);
    assert.equal(record.channel.resolutionId, packet.context.resolutionId);
    assert.equal(record.direction, direction);
    if (direction === 'incoming') {
      assert.equal(record.contact.contactId, packet.contact.contactId);
      assert.equal(packet.contact.ownerId, route.ownerId);
    }
    await rpc(observer, 'brai.inbox.v1.get.' + foreign.inboxReader, input, [403, 404]);
    await rpc(observer, 'brai.intake.v1.get.' + foreign.reader,
      { source: packet.source, eventId: packet.eventId }, [404]);
    const understood = job(packet, 'understand'), memory = job(packet, 'memory');
    assert.equal(understood.state, 'succeeded');
    assert.equal(memory.state, 'succeeded');
    assert.deepEqual(memory.result.provenance, provenance);
    assert.equal(memory.result.understandingRef, understood.result.resultRef);
    const material = await rpc(observer, 'brai.understanding.v1.result.get',
      { ownerId: route.ownerId, resultRef: understood.result.resultRef });
    assert.deepEqual(material.provenance, provenance);
    assert.equal(material.source.inboxRef, ref.messageId);
    assert.equal(material.source.direction, direction);
    assert.ok(material.representations.some(r => r.kind === 'original' && r.text === record.text));
    assert.match(memory.result.resultRef, /^memos:[A-Za-z0-9._:-]+$/);
    return { id: memory.result.resultRef.slice(6), understandingRef: understood.result.resultRef, provenance };
  };
  const cases = [];
  await observer.flush();
  try {
    const ready = await rpc(observer, 'brai.intake.v1.status', {});
    requireThat(ready.jetstream === true && ready.temporal === true, 'INTAKE_NOT_READY');
    for (let i = 0; i < 3; i++) {
      const route = c.routes[i % 2], foreign = c.routes[(i + 1) % 2], lost = i === 2;
      const marker = randomUUID();
      const prompt = 'Ответь одним сообщением. Напиши только этот код без форматирования: ' + marker;
      if (lost) bot.loseNextReply(marker);
      bot.enqueue(route, 100 + i, prompt);
      const ev = await until('NATIVE_POLL_TO_JETSTREAM', c, () => captures.get(prompt));
      assert.equal(ev.ownerId, route.ownerId);
      assert.equal(ev.data.sourceRef.auth.profileId, route.profileId);
      const incoming = await findPacket(route, ev, 'completed');
      assert.equal(incoming.workflowVersion, 2);
      const hermes = job(incoming, 'hermes');
      assert.equal(hermes.state, 'succeeded');
      assert.equal(hermes.result.outputs.length, 1);
      const output = hermes.result.outputs[0];
      assert.equal(output.source, 'hermes');
      const outgoing = await findPacket(route, output, lost ? 'needs_attention' : 'completed');
      assert.notEqual(incoming.id, outgoing.id);
      assert.equal(outgoing.original.causationId, incoming.id);
      assert.equal(outgoing.original.data.replyToMessageId, incoming.inboxRef.messageId);
      assert.equal(outgoing.context.basedOnResolutionId, incoming.context.resolutionId);
      assert.deepEqual(outgoing.context.destination, incoming.context.destination);
      for (const key of ['botId', 'chatId', 'threadId']) assert.equal(outgoing.context.destination[key], route[key]);
      assert.ok(outgoing.original.data.text.includes(marker));
      assert.equal(bot.deliveries(route, marker).length, 1);
      assert.equal(bot.deliveries(foreign, marker).length, 0);
      assert.equal(Object.values(outgoing.jobs).some(j => j.kind === 'hermes'), false);
      const delivered = job(outgoing, 'deliver');
      if (lost) {
        assert.equal(delivered.state, 'unknown');
        const call = submitted.get(outgoing.id);
        requireThat(call?.operationId === delivered.id, 'REAL_DELIVERY_REQUEST_REQUIRED');
        // Повторяем те же байты принятого задания после потери внешней квитанции.
        const retry = await rpc(observer, topic, call);
        assert.equal(retry.receiptRef, delivered.receipt.receiptRef);
        const after = await getPacket(route, output);
        assert.equal(job(after, 'deliver').state, 'unknown');
        assert.equal(bot.deliveries(route, marker).length, 1);
        continue;
      }
      assert.equal(delivered.state, 'succeeded');
      assert.deepEqual(delivered.result.telegram.messageIds, bot.deliveries(route, marker).map(item => item.id));
      const records = [];
      for (const [p, direction] of [[incoming, 'incoming'], [outgoing, 'outgoing']]) {
        const handle = temporal.workflow.getHandle(p.workflowId);
        const workflow = await until('TEMPORAL_COMPLETION', c, async () => {
          const description = await handle.describe();
          return description.status.name === 'COMPLETED' && description;
        });
        assert.equal(workflow.type, 'intakeMessageV2');
        records.push(await checkMaterial(route, p, foreign, direction));
      }
      // Одинаковый вход после потери внутренней квитанции. Следующий конфликт
      // подтверждает прохождение новых публикаций через consumer (а не только PubAck).
      const publish = data => observer.jetstream().publish('brai.intake.v1.ingress.telegram', Buffer.from(JSON.stringify(data)));
      await publish(ev);
      const conflict = await publish({ ...ev, data: { ...ev.data, text: prompt + ' conflict' } });
      await until('INGRESS_CONFLICT', c, async () => {
        try {
          const rejected = await rpc(observer, 'brai.intake.v1.get.' + route.reader, { source: ev.source, sequence: conflict.seq });
          assert.equal(rejected.code, 'EVENT_ID_CONFLICT');
          return true;
        } catch (error) { if (error.status !== 404) throw error; }
      });
      assert.equal((await getPacket(route, ev)).id, incoming.id);
      assert.equal(bot.deliveries(route, marker).length, 1);
      cases.push({ marker, route, records });
    }
    for (const [i, own] of cases.entries()) {
      const other = cases[1 - i];
      const config = { runId: c.runId, ...own.route, marker: own.marker, foreignMarker: other.marker,
        records: [...own.records.map(r => ({ ...r, foreign: false })), ...other.records.map(r => ({ ...r, foreign: true }))] };
      const witness = spawnSync('/usr/bin/setpriv', ['--reuid=' + own.route.uid, '--regid=' + own.route.uid,
        '--clear-groups', '--no-new-privs', '/usr/bin/python3', '-I', '-B', fileURLToPath(new URL('./owner.py', import.meta.url))],
      { input: JSON.stringify(config), encoding: 'utf8', env: {} });
      requireThat(witness.status === 0 && JSON.parse(witness.stdout).state === 'verified', 'NATIVE_OR_OWNER_MEMORY_UNCONFIRMED');
      assert.equal(bot.deliveries(own.route, own.marker).length, 1);
    }
    requireThat(bot.faults.length === 0, 'SYNTHETIC_TELEGRAM_PROTOCOL_FAULT');
  } finally { watched.unsubscribe(); deliveryCalls.unsubscribe(); }
}

async function main() {
  const [configPath] = process.argv.slice(2);
  requireThat(process.argv.length === 3 && configPath, 'ONE_SYNTHETIC_STAND_CONFIG_REQUIRED');
  requireThat(disposableIntakeFixture(), 'DISPOSABLE_NETWORK_NAMESPACE_REQUIRED');
  requireThat(process.getuid() === 0, 'DISPOSABLE_OWNER_WITNESS_UID_LAUNCHER_REQUIRED');
  requireThat(/^\/var\/lib\/brai-tests\/telegram\/[a-f0-9-]{36}\/workflow\/primary\.json$/.test(configPath) &&
    await realpath(configPath) === configPath, 'CONFIG_OUTSIDE_DISPOSABLE_STAND');
  for (let path = dirname(configPath); path !== '/'; path = dirname(path)) {
    const dir = await lstat(path);
    requireThat(dir.isDirectory() && dir.uid === 0 && !(dir.mode & 0o022), 'UNPROTECTED_STAND_DIRECTORY');
  }
  const info = await lstat(configPath);
  requireThat(info.isFile() && info.uid === 0 && !(info.mode & 0o077), 'PROTECTED_FIXTURE_CONFIG_REQUIRED');
  const c = JSON.parse(await readFile(configPath, 'utf8'));
  validate(c);
  const runRoot = '/var/lib/brai-tests/telegram/' + c.runId + '/workflow';
  requireThat(configPath === join(runRoot, 'primary.json'), 'CONFIG_OUTSIDE_DISPOSABLE_STAND');
  // Exclusive per-run start marker also protects against inspecting a previous run's data.
  await writeFile(join(runRoot, 'primary-started'), '', { flag: 'wx', mode: 0o600 });
  const bot = await startTelegram(c.botApiPort, c.routes);
  let nc, connection;
  try {
    nc = await connect({ servers: 'nats://127.0.0.1:' + c.natsPort, user: c.natsUser, pass: c.natsPassword });
    connection = await Connection.connect({ address: '127.0.0.1:' + c.temporalPort });
    console.log(JSON.stringify({ stage: 'telegram-listening', runId: c.runId }));
    await exercise(c, bot, nc, new Client({ connection, namespace: c.temporalNamespace }));
    console.log(JSON.stringify({ state: 'verified', runId: c.runId, routes: 2, nativeAndMemory: true, deliveryUnknown: true }));
  } finally {
    await Promise.allSettled([bot.close(), nc?.close(), connection?.close()]);
  }
}

main().catch(error => {
  const code = /^[A-Z][A-Z_0-9]+$/.test(error.message) ? error.message : (error.code || error.name);
  console.error(JSON.stringify({ state: 'failed', code }));
  process.exitCode = 1;
});
