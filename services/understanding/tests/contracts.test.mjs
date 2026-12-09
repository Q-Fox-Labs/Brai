// ABOUTME: Проверяет согласованность wire-происхождения, scoped read и результата модели.
// ABOUTME: Все входы синтетические, обращения к рабочим сервисам отсутствуют.
import assert from 'node:assert/strict';
import test from 'node:test';
import { admit, lookup, profileAllowsExternalModel, sha, stable, stableId } from '../dist/contract.js';
import { artifactMetadata, bounded, transcribe } from '../dist/extraction.js';
import { envelope, artifactId, messageId, ownerId, profileId } from './fixture.mjs';

test('native source identifiers and a 255 character conversation preserve the accepted scope', () => {
  const request = envelope({ media: true });
  const decoded = admit(request);
  assert.equal(decoded.conversationId.length, 255);
  assert.equal(decoded.inboxRef, messageId);
  assert.deepEqual(decoded.provenance, request.provenance);
  assert.equal(decoded.sourceEventId, request.event.eventId);
  assert.equal(decoded.correlationId, request.event.correlationId);
  assert.equal(decoded.attachments[0].position, 0);
  assert.equal(decoded.profileId, profileId);
  assert.equal(decoded.profileGeneration, 1);
  assert.equal(decoded.workflowVersion, 2);
  assert.deepEqual(decoded.rules, { version: 'b'.repeat(64), rules: [{ id: 'fixture-rule' }] });
  assert.throws(() => admit({ ...request, event: { ...request.event, eventId: 'x'.repeat(256) } }), /INVALID_ARGUMENT/);
});
test('admission refuses changed provenance, foreign owners and attachments in another order', () => {
  const request = envelope({ media: true });
  const mutate = (callback) => { const other = structuredClone(request); callback(other); return () => admit(other); };
  assert.throws(mutate(other => { other.inboxRef.ownerId = 'owner-b'; }), /INVALID_PROVENANCE/);
  assert.throws(mutate(other => { other.inboxRef.provenance = { ...other.provenance, revision: 2 }; }), /INVALID_PROVENANCE/);
  assert.throws(mutate(other => { other.prepared.attachments[0].position = 1; }), /INVALID_ARGUMENT/);
  assert.throws(mutate(other => { other.prepared.attachments[0].artifactId = messageId; }), /INVALID_ARGUMENT/);
  assert.throws(mutate(other => { other.event.data.sourceRef.auth.userId = 'owner-b'; }), /INVALID_ARGUMENT/);
});
test('read-back key is closed and canonical, downstream ID is deterministic', () => {
  assert.deepEqual(lookup({ ownerId, resultRef: messageId }), { ownerId, resultRef: messageId });
  assert.throws(() => lookup({ ownerId, resultRef: messageId, text: 'injection' }), /INVALID_ARGUMENT/);
  assert.equal(stableId(['file', artifactId]), stableId(['file', artifactId]));
  assert.notEqual(stableId(['file', artifactId]), stableId(['file', messageId]));
});
test('artifact bytes are sought only for an exact owner, ready ID and configured origin', async () => {
  const config = { artifactsOrigin: 'https://artifacts.test' };
  const input = admit(envelope({ media: true }));
  const item = input.attachments[0];
  const meta = { artifactId, ownerId, status: 'ready', internalUrl: config.artifactsOrigin + '/files/' + artifactId,
    sizeBytes: 10, sha256: 'f'.repeat(64), mimeType: 'text/plain' };
  const read = (value) => (subject, params) => {
    assert.equal(subject, 'brai.artifacts.v1.get');
    assert.deepEqual(params, { artifactId });
    return Promise.resolve(value);
  };
  assert.equal((await artifactMetadata(config, read(meta), ownerId, item)).bytes, 10);
  await assert.rejects(artifactMetadata(config, read({ ...meta, ownerId: 'owner-b' }), ownerId, item), /ARTIFACT_UNAVAILABLE/);
  await assert.rejects(artifactMetadata(config, read({ ...meta, internalUrl: 'https://else.test/files/' + artifactId }), ownerId, item), /ARTIFACT_UNAVAILABLE/);
  await assert.rejects(bounded(new Response('too wide'), 4), /REPRESENTATION_TOO_LARGE/);
});

test('transcription preserves trusted profile scope and reads one persisted request until terminal result', async (t) => {
  const input = admit(envelope({ media: true }));
  const config = { requestTimeoutMs: 3000, maxResultBytes: 65536,
    transcription: { origin: 'http://transcription.test', token: 'fixture-bearer' } };
  const requestId = '10000000-0000-4000-a000-000000000009';
  const artifact = { id: artifactId, mimeType: 'audio/ogg', digest: 'a'.repeat(64) };
  const calls = [];
  let resultState = 'available';
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(url, 'http://transcription.test/internal/identity/transcription');
    assert.equal(init.headers.Authorization, 'Bearer fixture-bearer');
    const wire = JSON.parse(init.body);
    assert.equal(wire.principal.ownerId, input.ownerId);
    assert.equal(wire.principal.scopeType, 'user');
    assert.match(wire.principal.scopeId, /^brai-personal-v1:[a-f0-9]{64}$/);
    calls.push(wire.method);
    if (wire.method === 'request.submit') {
      assert.equal(wire.params.audioArtifactId, artifactId);
      assert.equal(wire.params.requestedModel, null);
      return Response.json({ request: { requestId, taskState: 'accepted' } });
    }
    assert.equal(wire.params.requestId, requestId);
    if (wire.method === 'request.get') return Response.json({ request: { requestId, taskState: 'succeeded', resultState } });
    return Response.json({ state: 'available', result: { requestId, text: 'Фактическая транскрипция',
      actualModel: { modelId: 'model', revision: 'rev', profileId: 'local' } } });
  });
  let saved;
  const get = () => transcribe(config, input, messageId, artifact, new AbortController().signal, saved,
    async id => { saved = id; });
  await assert.rejects(get(), /TRANSCRIPTION_PENDING/);
  assert.equal(saved, requestId);
  const result = await get();
  assert.equal(result.text, 'Фактическая транскрипция');
  assert.equal(result.downstreamId, requestId);
  assert.equal(result.model, 'model@rev@local');
  resultState = 'lost';
  await assert.rejects(get(), /TRANSCRIPTION_RESULT_UNAVAILABLE/);
  assert.deepEqual(calls, ['request.submit', 'request.get', 'result.get', 'request.get']);
});

test('only the pinned Auth snapshot selects model privilege; unsigned and legacy scopes fail closed', () => {
  const guest = envelope({ role: 'guest' });
  guest.profileRole = 'admin';
  guest.prepared.sourceRef.auth.role = 'creator';
  assert.equal(admit(guest).profileRole, 'guest');
  assert.equal(profileAllowsExternalModel(admit(guest)), false);
  const tampered = structuredClone(guest);
  tampered.event.data.sourceRef.auth.role = 'user';
  assert.throws(() => admit(tampered), /INVALID_PROVENANCE/);
  assert.equal(profileAllowsExternalModel(admit(envelope())), true);
  delete guest.event.ownerId;
  guest.provenance.inputHash = sha(stable(guest.event));
  assert.equal(admit(guest).profileRole, undefined);
  assert.equal(profileAllowsExternalModel(admit(guest)), false);
});
