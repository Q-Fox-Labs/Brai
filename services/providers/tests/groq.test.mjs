// ABOUTME: Проверяет закрытый порт Groq на синтетическом звуке без внешних запросов.
// ABOUTME: Отказы и общая пауза поставщика не раскрывают содержимое запросов и ответов.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { groqSpeech } from '../dist/groq.js';
import { v1Validator } from '../dist/v1-schema.js';

const input = { ownerId: 'owner', operationId: randomUUID(), audioArtifactId: randomUUID(),
  deadlineAt: new Date(Date.now() + 60_000).toISOString() };
const audio = async (owner, id) => {
  assert.equal(owner, input.ownerId);
  assert.equal(id, input.audioArtifactId);
  return { bytes: Buffer.from('synthetic'), extension: 'ogg' };
};

test('Groq speech accepts one owned artifact and sends no owner or path', async () => {
  const valid = v1Validator('speechRequest');
  assert.ok(valid(input));
  assert.ok(!valid({ ...input, url: 'file:///etc/passwd' }));
  const speech = groqSpeech('fake', audio, async (url, init) => {
    assert.equal(url, 'https://api.groq.com/openai/v1/audio/transcriptions');
    assert.equal(init.redirect, 'error');
    assert.deepEqual([...init.body.keys()], ['file', 'model']);
    assert.equal(init.body.get('model'), 'whisper-large-v3-turbo');
    assert.equal(init.body.get('file').name, 'audio.ogg');
    assert.equal(await init.body.get('file').text(), 'synthetic');
    return Response.json({ text: 'Привет', id: 'private' });
  });
  const result = await speech(input);
  assert.ok(v1Validator('speechResult')(result));
  assert.deepEqual(result, { operationId: input.operationId, text: 'Привет' });
});

test('429 suppresses repeated traffic during Retry-After for other profiles', async () => {
  let calls = 0;
  const speech = groqSpeech('fake', audio, async () => {
    calls++;
    return new Response('private', { status: 429, headers: { 'retry-after': '30' } });
  });
  for (const ownerId of ['owner','second']) {
    assert.deepEqual(await speech({ ...input, ownerId }), { errorCode: 'GROQ_QUOTA' });
  }
  assert.equal(calls, 1);
});

test('refusal, missing speech, invalid JSON, artifact and network failures are closed', async () => {
  for (const [send, errorCode] of [
    [async () => new Response('private', { status: 403 }), 'GROQ_REJECTED'],
    [async () => Response.json({ text: '  ' }), 'GROQ_INVALID_RESULT'],
    [async () => new Response('private'), 'GROQ_UNAVAILABLE'],
    [async () => { throw Error('private'); }, 'GROQ_UNAVAILABLE'],
  ]) {
    assert.deepEqual(await groqSpeech('fake', audio, send)(input), { errorCode });
  }
  let sent = false;
  const speech = groqSpeech('fake', async () => { throw Error('private'); }, async () => { sent = true; });
  assert.deepEqual(await speech(input), { errorCode: 'GROQ_UNAVAILABLE' });
  assert.equal(sent, false);
});
