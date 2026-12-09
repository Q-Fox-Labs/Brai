// ABOUTME: Проверяет восстановление задания и callback без работающего NATS или MemOS.
// ABOUTME: Проверки записи и точного чтения MemOS находятся в соседнем owner test.
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker, usableCallbackStream } from '../intake_memory.mjs';

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(name => JSON.stringify(name) + ':' + canonical(value[name])).join(',') + '}';
  }
  return JSON.stringify(value);
}

function fixture(t, direction = 'incoming') {
  const directory = mkdtempSync(join(tmpdir(), 'intake-memory-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = { stateDirectory: directory, resultSource: 'memory', trustedOwner: true };
  const packetId = '11111111-1111-4111-8111-111111111111';
  const ownerId = 'owner';
  const auth = { userId: ownerId, profileId: '22222222-2222-4222-8222-222222222222',
    generation: 5, role: 'user', authorTelegramId: '42', actorTelegramId: '42' };
  const event = { version: 1, type: 'message.' + direction, ownerId, eventId: 'message-event',
    correlationId: 'correlation', data: { materialId: 'material', revision: 1, sourceRef: { auth } } };
  const provenance = { packetId, materialId: 'material', revision: 1,
    inputHash: createHash('sha256').update(canonical(event)).digest('hex') };
  const resultRef = 'understanding-result';
  const understanding = { version: 1, resultRef, provenance, source: { inboxRef: 'inbox-result', direction },
    representations: [{ text: 'Данные хранятся у владельца' }], summary: { detailed: 'Понимание' }, coverage: [] };
  const input = { packetId, operationId: packetId + '/memory/0', ownerId, scenario: direction + '.v1', event,
    provenance, inboxRef: { messageId: 'inbox-result' }, priorResults: [{ kind: 'understand', result: { resultRef, provenance } }] };
  const memos = { resultRef: 'memos:record-id', provenance, understandingRef: resultRef };
  const published = [];
  const counters = { read: 0, write: 0 };
  const ports = {
    async understanding(owner, ref) {
      assert.equal(owner, ownerId);
      assert.equal(ref, resultRef);
      counters.read++;
      return understanding;
    },
    async memory({ scope, understanding: supplied }) {
      counters.write++;
      assert.equal(scope.generation, 5);
      assert.equal(scope.userId, ownerId);
      assert.deepEqual(supplied, understanding);
      return memos;
    },
    async publish(callback) { published.push(structuredClone(callback)); },
  };
  return { config, input, provenance, understanding, memos, published, ports, counters };
}

test('durable accept binds owner, profile, generation and exact input hash', async t => {
  const f = fixture(t);
  const worker = new Worker(f.config, f.ports);
  const ack = worker.submit(f.input);
  assert.equal(ack.accepted, true);
  assert.equal(ack.ownerId, f.input.ownerId);
  assert.deepEqual(ack.provenance, f.provenance);
  assert.deepEqual(new Worker(f.config, f.ports).submit(f.input), ack);
  assert.throws(() => worker.submit({ ...f.input, ownerId: 'foreign' }), /INVALID_MEMORY_JOB/);
  const bad = structuredClone(f.input);
  bad.event.data.sourceRef.auth.generation++;
  assert.throws(() => worker.submit(bad), /INVALID_MEMORY_JOB/);
  const conflict = structuredClone(f.input);
  conflict.priorResults[0].result.resultRef = 'other-reference';
  assert.throws(() => worker.submit(conflict), /MEMORY_JOB_CONFLICT/);
  assert.equal(f.counters.write, 0);
});

test('restart after publish failure repeats exact callback without rewriting memory', async t => {
  const f = fixture(t, 'outgoing');
  let dropped;
  const first = new Worker(f.config, {
    ...f.ports,
    async publish(callback) {
      dropped = structuredClone(callback);
      throw Error('synthetic bus outage');
    },
  });
  first.submit(f.input);
  await first.sweep(() => {});
  assert.equal(f.counters.write, 1);
  const [filename] = readdirSync(first.pending);
  assert.ok(filename);
  const stored = readFileSync(join(first.pending, filename), 'utf8');
  assert.ok(!stored.includes('Данные хранятся у владельца'));
  const second = new Worker(f.config, f.ports);
  await second.sweep(() => {});
  assert.deepEqual(f.published, [dropped]);
  assert.equal(dropped.ownerId, f.input.ownerId);
  assert.equal(dropped.data.outcome, 'succeeded');
  assert.deepEqual(dropped.data.result, f.memos);
  assert.equal(f.counters.write, 1);
  assert.deepEqual(readdirSync(second.pending), []);
  assert.equal(readdirSync(second.done).length, 1);
});

test('unknown is visible and recovery can confirm the same job', async t => {
  const f = fixture(t);
  let failed = false;
  const worker = new Worker(f.config, { ...f.ports, async memory(args) {
    if (!failed) { failed = true; throw Error('synthetic unavailable'); }
    return f.ports.memory(args);
  } });
  worker.submit(f.input);
  await worker.sweep();
  assert.equal(f.published[0].data.outcome, 'unknown');
  await worker.sweep();
  assert.deepEqual(f.published.map(message => message.data.outcome), ['unknown', 'succeeded']);
  assert.notEqual(f.published[0].eventId, f.published[1].eventId);
  assert.ok(f.published.every(event => event.data.operationId === f.input.operationId));
});

test('owner read-back with mismatched Understanding never reaches MemOS', async t => {
  const f = fixture(t);
  f.understanding.source.inboxRef = 'foreign';
  const worker = new Worker(f.config, f.ports);
  worker.submit(f.input);
  await worker.sweep();
  assert.equal(f.counters.write, 0);
  assert.deepEqual(f.published[0].data, {
    packetId: f.input.packetId, operationId: f.input.operationId,
    outcome: 'failed', result: { code: 'UNDERSTANDING_READBACK_MISMATCH' },
  });
});

test('readiness verifies dependencies and never admits work or publishes a callback', async t => {
  const f = fixture(t);
  const scopes = [];
  const worker = new Worker(f.config, {
    ...f.ports,
    async jetstreamStatus() { return true; },
    async gatewayStatus(input) {
      scopes.push(input);
      return { gatewayJournal: true, memos: true, ownerWriteAdmission: input.scope ? true : null };
    },
  });
  const { actorTelegramId, ...scope } = f.input.event.data.sourceRef.auth;
  assert.deepEqual(await worker.status({}), {
    ready: true, journal: true, gatewayJournal: true, jetstream: true, memos: true, ownerWriteAdmission: null,
  });
  assert.deepEqual(await worker.status({ scope }), {
    ready: true, journal: true, gatewayJournal: true, jetstream: true, memos: true, ownerWriteAdmission: true,
  });
  await assert.rejects(worker.status({ scope: null }), /INVALID_MEMORY_STATUS_REQUEST/);
  await assert.rejects(worker.status({ unexpected: true }), /INVALID_MEMORY_STATUS_REQUEST/);
  assert.deepEqual(scopes, [{}, { scope }]);
  assert.deepEqual(f.counters, { read: 0, write: 0 });
  assert.deepEqual(f.published, []);
  assert.deepEqual(readdirSync(worker.pending), []);
  assert.deepEqual(readdirSync(worker.done), []);
});

test('readiness exposes an unavailable stream and a denied owner separately', async t => {
  const f = fixture(t);
  const worker = new Worker(f.config, {
    ...f.ports,
    async jetstreamStatus() { throw Error('synthetic missing stream'); },
    async gatewayStatus() { return { gatewayJournal: true, memos: true, ownerWriteAdmission: false }; },
  });
  const { actorTelegramId, ...scope } = f.input.event.data.sourceRef.auth;
  assert.deepEqual(await worker.status({ scope }), {
    ready: false, journal: true, gatewayJournal: true, jetstream: false, memos: true, ownerWriteAdmission: false,
  });
});

test('callback readiness requires the live durable writable ingress stream', () => {
  const config = { name: 'BRAI_INTAKE_INGRESS_V1', storage: 'file', retention: 'workqueue',
    subjects: ['brai.intake.v1.ingress.*'] };
  const callback = 'brai.intake.v1.ingress.memory';
  assert.equal(usableCallbackStream({ config }, callback), true);
  assert.equal(usableCallbackStream({ config }, 'brai.intake.v1.dispatch.memory'), false);
  for (const change of [{ sealed: true }, { storage: 'memory' }, { mirror: { name: 'other' } },
    { name: 'other' }, { subjects: ['brai.intake.v1.dispatch.*'] }]) {
    assert.equal(usableCallbackStream({ config: { ...config, ...change } }, callback), false);
  }
});
