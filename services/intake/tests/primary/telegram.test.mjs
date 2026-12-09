// ABOUTME: Проверяет квитанции и разрыв соединения в локальном Telegram Bot API.
// ABOUTME: Проверяются точный топик, потерянная квитанция и граница PTB offset.
import test from 'node:test';
import assert from 'node:assert/strict';
import { startTelegram } from './telegram.mjs';

test('Telegram fixture retains accepted sends after connection loss and acknowledges polling offsets', async () => {
  const a = { botId: '7512', chatId: '2001', threadId: '22' };
  const b = { ...a, chatId: '2002', threadId: '23' };
  const api = await startTelegram(0, [a, b]);
  const post = (name, fields) => fetch('http://127.0.0.1:' + api.port + '/bot7512:synthetic/' + name, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields),
  });
  try {
    const poll = post('getUpdates', { timeout: '15' });
    api.enqueue(a, 101, 'synthetic');
    const updates = (await (await poll).json()).result;
    assert.equal(updates[0].message.message_thread_id, 22);
    assert.deepEqual((await (await post('getUpdates', { offset: 101 })).json()).result, updates);
    assert.deepEqual((await (await post('getUpdates', { offset: 102 })).json()).result, []);
    const bytes = Buffer.from('synthetic original');
    api.enqueue(b, 102, 'document', {kind:'document',filename:'example.txt',mimeType:'text/plain',bytes});
    const document = (await (await post('getUpdates', {offset:102})).json()).result[0].message.document;
    const file = (await (await post('getFile', {file_id:document.file_id})).json()).result;
    const actual = await fetch('http://127.0.0.1:' + api.port + '/file/bot7512%3Asynthetic/' + file.file_path);
    assert.deepEqual(Buffer.from(await actual.arrayBuffer()),bytes);
    const data = { chat_id: a.chatId, message_thread_id: a.threadId, text: 'a\\-b', parse_mode: 'MarkdownV2' };
    api.loseNextReply('a-b');
    await assert.rejects(() => post('sendMessage', data));
    assert.equal(api.deliveries(a, 'a-b').length, 1);
    assert.equal(api.deliveries(b, 'a-b').length, 0);
    const sent = await (await post('sendMessage', { ...data, text: 'second' })).json();
    assert.equal(sent.result.message_thread_id, 22);
    assert.notEqual(String(sent.result.message_id), api.deliveries(a, 'a-b')[0].id);
    assert.deepEqual(api.faults, []);
  } finally { await api.close(); }
});
