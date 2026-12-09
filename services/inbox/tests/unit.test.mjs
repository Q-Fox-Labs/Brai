import assert from 'node:assert/strict';
import test from 'node:test';
import { inputHash, validateRequest } from '../dist/contracts.js';
import { createService } from '../dist/domain.js';
import { parseConfig } from '../dist/config.js';
import { channelId, prepared } from './fixture.mjs';

function config(overrides = {}) {
  return parseConfig({
    databaseUrl: 'postgresql://127.0.0.1/inbox',
    natsUrl: 'nats://127.0.0.1',
    natsOptionsFile: '/tmp/inbox/nats.json',
    callers: {intake: {ownerIds: ['owner'], sourceIds: ['telegram'], channelIds: [channelId], operations: ['get','save'], ...overrides}},
  }).callers;
}

test('closed save schema uses the owner schemas and the receipt provenance', () => {
  const request = prepared();
  assert.deepEqual(validateRequest('save', request), request);
  assert.throws(() => validateRequest('save', {...request, arbitrary: true}), {code: 'INVALID_REQUEST'});
  assert.throws(() => validateRequest('save', {...request, text: 'fixture\u0000'}), {code: 'INVALID_REQUEST'});
  assert.throws(() => validateRequest('save', {...request, text: '\ud800'}), {code: 'INVALID_REQUEST'});
  assert.equal(validateRequest('save', {...request, text: 'Файл 📄'}).text, 'Файл 📄');
  assert.throws(() => validateRequest('save', {
    ...request, channel: {...request.channel, destination: {...request.channel.destination, token: 'synthetic'}},
  }), {code: 'INVALID_REQUEST'});
  assert.throws(() => validateRequest('save', {
    ...request, contact: {...request.contact, senderSnapshot: {...request.contact.senderSnapshot, extra: 'fixture'}},
  }), {code: 'INVALID_REQUEST'});
  assert.equal(inputHash({b: 2, a: ['first','second']}), inputHash({a: ['first','second'], b: 2}));
  assert.notEqual(inputHash({a: ['first','second']}), inputHash({a: ['second','first']}));
});

test('owner, source, channel and route bindings reject writes ahead of SQL', async () => {
  let calls = 0;
  const service = createService({save() { calls++; }}, config());
  for (const request of [
    prepared({ownerId: 'foreign'}),
    {...prepared(), sourceId: 'foreign'},
    (() => { const request = prepared(); request.channel.channelId = '11111111-1111-4111-8111-111111111111'; return request; })(),
  ]) {
    await assert.rejects(service.execute('save', 'intake', request), {code: 'FORBIDDEN'});
  }
  const valid = prepared();
  for (const request of [
    {...valid, channel: {...valid.channel, ownerId: 'foreign'}},
    {...valid, channel: {...valid.channel, asOf: '2026-12-09T10:00:00.000002Z'}},
    {...valid, attachments: valid.attachments.toReversed()},
    {...valid, contact: null},
    {...valid, author: {kind: 'agent',id: 'hermes'}},
  ]) {
    await assert.rejects(service.execute('save', 'intake', request), {code: 'INVALID_REQUEST'});
  }
  await assert.rejects(service.execute('save', 'unknown', valid), {code: 'FORBIDDEN'});
  assert.equal(calls, 0);
});

test('scoped reads conceal messages from another channel', async () => {
  const message = {...prepared(), messageId: '11111111-1111-4111-8111-111111111111'};
  let queries = 0;
  const service = createService({get() { queries++; return message; }}, config({channelIds: []}));
  await assert.rejects(service.execute('get', 'intake', {ownerId: 'foreign', messageId: message.messageId}), {code: 'FORBIDDEN'});
  assert.equal(queries, 0);
  await assert.rejects(service.execute('get', 'intake', {ownerId: 'owner', messageId: message.messageId}), {code: 'NOT_FOUND'});
  assert.equal(queries, 1);
});
