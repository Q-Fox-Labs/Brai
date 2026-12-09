// ABOUTME: Прогоняет устойчивые записи и доставку Понимания через изолированные PostgreSQL и JetStream.
// ABOUTME: Закрытые модельный и файловый endpoints возвращают фиксированные синтетические данные.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { connect, AckPolicy, StorageType } from 'nats';
import { Pool } from 'pg';
import { configure, envelope, artifactId, ownerId, profileId } from './fixture.mjs';
import { admit, sha, stable, ingress, subjects } from '../dist/contract.js';
import { migrate } from '../dist/migrate.js';
import { accept } from '../dist/store.js';
import { publisher, register, requestFrom } from '../dist/nats.js';
import { runWorker } from '../dist/worker.js';
import { summarySubject } from '../dist/summary.js';
import { Worker as MemoryWorker } from '../../hermes/identity/intake_memory.mjs';

const { UNDERSTANDING_TEST_DISPOSABLE: disposable, UNDERSTANDING_TEST_DATABASE_URL: url,
  UNDERSTANDING_TEST_OWNER_DATABASE_URL: ownerUrl, UNDERSTANDING_TEST_NATS_URL: natsUrl } = process.env;
const skip = disposable !== '1' || !url || !ownerUrl || !natsUrl;
const stream = 'BRAI_INTAKE_INGRESS_V1';
const digest = sha('Извлечённый текст файла');
const body = Buffer.from('Извлечённый текст файла');
const auth = { user: 'fixture', pass: 'understanding-test' };
const workerAuth = { user: 'understanding', pass: 'understanding-test' };

async function waitFor(fn) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const value = await fn();
    if (value) return value;
    await sleep(25);
  }
  assert.fail('fixture did not reach expected state');
}

test('exact read-back survives restart and guest memory does not need external summary',
  { skip, timeout: 20000 }, async (t) => {
    const pg = new Pool({ connectionString: url });
    const owner = new Pool({ connectionString: ownerUrl });
    const nc = await connect({ ...workerAuth, servers: natsUrl });
    const client = await connect({ ...auth, servers: natsUrl });
    const server = createServer((req, res) => {
      assert.equal(req.url, '/files/' + artifactId);
      res.end(body);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const artifactOrigin = 'http://127.0.0.1:' + server.address().port;
    const cfg = configure({ url, natsUrl, artifactOrigin });
    let controller = new AbortController();
    let work;
    let completeSummary = false;
    let heldDelivery;
    let modelCalls = 0;
    const controllerSet = [];
    t.after(async () => {
      for (const timer of controllerSet) timer.abort();
      await work;
      await nc.close(); await client.close(); await pg.end(); await owner.end();
      await new Promise(resolve => server.close(resolve));
    });
    await migrate(owner, 'understanding_test');
    await migrate(owner, 'understanding_test');
    const jsm = await client.jetstreamManager();
    await jsm.streams.add({ name: stream, subjects: [ingress], storage: StorageType.File });
    await jsm.consumers.add(stream, { durable_name: 'fixture_result', ack_policy: AckPolicy.Explicit });
    const reader = await client.jetstream().consumers.get(stream, 'fixture_result');

    client.subscribe('brai.artifacts.v1.get', { callback: (_error, message) => {
      message.respond(JSON.stringify({ artifactId, ownerId, status: 'ready', mimeType: 'text/plain',
        sizeBytes: body.length, sha256: digest, internalUrl: artifactOrigin + '/files/' + artifactId }));
    } });
    client.subscribe(summarySubject, { callback: (_error, message) => {
      modelCalls++;
      const input = message.json();
      assert.equal(input.profileId, profileId);
      assert.equal(input.sourceEventId, 'tg-message:stable:ref:777');
      assert.ok(input.material.some(part => part.text === body.toString()));
      message.respond(JSON.stringify(completeSummary
        ? { state: 'succeeded', operationId: input.operationId, materialHash: sha(stable(input.material)),
          model: 'gpt-6.1-terra', handler: 'hermes.profile-summary.v1', responseId: 'fixture-response',
          title: 'Заголовок', short: 'Краткое саммари', detailed: 'Подробное саммари' }
        : { state: 'pending' }));
    } });
    await client.flush();
    await register(nc, pg, cfg);
    const healthRoot = await mkdtemp(join(tmpdir(), 'understanding-health-'));
    try {
      const options = join(healthRoot, 'nats.json');
      const config = join(healthRoot, 'config.json');
      await writeFile(options, JSON.stringify(workerAuth), { mode: 0o600 });
      await writeFile(config, JSON.stringify({ databaseUrl: url, natsUrl, natsOptionsFile: options,
        artifactsOrigin: artifactOrigin, requestTimeoutMs: cfg.requestTimeoutMs, maxFileBytes: cfg.maxFileBytes,
        maxResultBytes: cfg.maxResultBytes, pollMs: cfg.pollMs, tools: { ocr: false, pdf: false, vision: false } }),
      { mode: 0o600 });
      await promisify(execFile)(process.execPath, ['services/understanding/dist/health.js'], {
        env: { PATH: process.env.PATH, UNDERSTANDING_CONFIG_FILE: config },
      });
    } finally { await rm(healthRoot, { recursive: true }); }
    const send = async (subject, data) => {
      const reply = await client.request(subject, JSON.stringify(data), { timeout: 3000 });
      return { body: reply.json(), status: reply.headers?.get('Nats-Service-Error-Code') };
    };
    const input = envelope({ media: true });
    const accepted = (await send(subjects.understand, input)).body;
    assert.equal(accepted.accepted, true);
    assert.deepEqual((await send(subjects.understand, input)).body, accepted);
    const different = structuredClone(input);
    different.event.data.text = different.prepared.text = 'Другое содержание';
    different.provenance.inputHash = sha(stable(different.event));
    assert.equal((await send(subjects.understand, different)).status, '409');
    const read = () => send(subjects.result, { ownerId, resultRef: accepted.receiptRef });
    assert.equal((await read()).body.code, 'RESULT_NOT_READY');
    assert.equal((await send(subjects.result, { ownerId: 'owner-b', resultRef: accepted.receiptRef })).status, '404');

    const publish = publisher(nc, cfg);
    controllerSet.push(controller);
    work = runWorker(pg, cfg, requestFrom(nc, cfg), async (event, ownerId) => {
      if (event.data.outcome === 'succeeded') {
        if (!heldDelivery) { await publish(event, ownerId); heldDelivery = event; }
        throw Error('synthetic lost broker response');
      }
      await publish(event, ownerId);
    }, controller.signal);
    const ready = await reader.next({ expires: 5000 });
    assert.ok(ready);
    assert.equal(ready.json().data.outcome, 'ready');
    assert.equal(ready.json().data.result.agentReady, true);
    assert.equal(ready.json().data.result.version, 1);
    ready.ack();
    const early = (await read()).body;
    assert.equal(early.version, 1);
    assert.equal(early.summary, null);
    assert.equal(early.representations.find(rep => rep.artifactId === artifactId && rep.kind === 'extracted_text').text,
      body.toString());
    await waitFor(() => modelCalls > 0);
    completeSummary = true;
    await waitFor(() => heldDelivery);
    const saved = (await read()).body;
    assert.equal(saved.version, 2);
    assert.equal(saved.summary.detailed, 'Подробное саммари');
    assert.equal(saved.resultRef, early.resultRef);
    assert.deepEqual(saved.representations, early.representations);
    assert.deepEqual((await send(subjects.result, { ownerId, resultRef: accepted.receiptRef, version: 1 })).body, early);
    assert.equal((await send(subjects.result, { ownerId, resultRef: accepted.receiptRef, version: 3 })).status, '404');
    controller.abort();
    await work;
    const afterStopCalls = modelCalls;
    controller = new AbortController();
    controllerSet.push(controller);
    work = runWorker(pg, cfg, requestFrom(nc, cfg), publish, controller.signal);
    const completed = await reader.next({ expires: 5000 });
    assert.ok(completed);
    const delivered = completed.json();
    completed.ack();
    assert.deepEqual(delivered, heldDelivery);
    assert.equal(delivered.data.outcome, 'succeeded');
    assert.equal(delivered.data.result.version, 2);
    await waitFor(async () => (await pg.query(
      "SELECT published_at IS NOT NULL AS acknowledged FROM understanding.outbox WHERE stage='terminal'")).rows[0]?.acknowledged);
    assert.equal((await jsm.streams.info(stream)).state.messages, 2);
    assert.equal(modelCalls, afterStopCalls);
    const guest = envelope({ role: 'guest', packet: '10000000-0000-4000-a000-000000000070' });
    const guestAck = (await send(subjects.understand, guest)).body;
    const guestDelivery = await reader.next({ expires: 5000 });
    assert.ok(guestDelivery);
    const guestEvent = guestDelivery.json();
    guestDelivery.ack();
    assert.equal(guestEvent.data.packetId, guest.packetId);
    assert.equal(guestEvent.data.outcome, 'succeeded');
    const guestResult = (await send(subjects.result, { ownerId, resultRef: guestAck.receiptRef })).body;
    assert.equal(guestResult.agentReady, true);
    assert.equal(guestResult.summary, null);
    assert.equal(guestResult.summaryFailure, 'SUMMARY_SCOPE_REJECTED');
    assert.equal((await send(subjects.result, { ownerId: 'owner-b', resultRef: guestAck.receiptRef })).status, '404');
    assert.equal(modelCalls, afterStopCalls);
    assert.ok(!JSON.stringify(guestEvent).includes(guest.event.data.text));

    const memoryDir = await mkdtemp(join(tmpdir(), 'understanding-guest-memory-'));
    try {
      const writes = [];
      const memory = new MemoryWorker({ stateDirectory: memoryDir, resultSource: 'memory', trustedOwner: true }, {
        async understanding(owner, ref) {
          assert.equal(owner, ownerId);
          return (await send(subjects.result, { ownerId: owner, resultRef: ref, version: guestResult.version })).body;
        },
        async memory(value) {
          writes.push(value);
          return { resultRef: 'memos:guest-fixture', provenance: guest.provenance, understandingRef: guestResult.resultRef };
        },
        async publish(event) { assert.ok(!JSON.stringify(event).includes(guest.event.data.text)); },
      });
      memory.submit({ ...guest, operationId: guest.packetId + '/memory/0', scenario: 'incoming.v1',
        priorResults: [{ kind: 'understand', result: guestEvent.data.result }] });
      await memory.sweep();
      assert.equal(writes.length, 1);
      assert.equal(writes[0].scope.role, 'guest');
      assert.equal(writes[0].understanding.representations[0].text, guest.event.data.text);
      assert.equal(writes[0].understanding.summary, null);
    } finally { await rm(memoryDir, { recursive: true, force: true }); }

    const legacy = envelope({ packet: '10000000-0000-4000-a000-000000000071' });
    const { profileRole, ...savedWithoutRole } = admit(legacy);
    assert.equal(profileRole, 'user');
    const oldReceipt = await accept(pg, savedWithoutRole, cfg.policy);
    assert.deepEqual((await send(subjects.understand, legacy)).body, oldReceipt);
    const legacyResult = await waitFor(async () => {
      const reply = await send(subjects.result, { ownerId, resultRef: oldReceipt.receiptRef });
      return reply.body.version === 2 && reply.body;
    });
    assert.equal(legacyResult.summaryFailure, 'SUMMARY_SCOPE_REJECTED');
    assert.equal(modelCalls, afterStopCalls);
  });
