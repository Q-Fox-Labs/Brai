// ABOUTME: Uses a disposable loopback PostgreSQL and NATS instance in a private network namespace.
import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'nats';
import { Pool } from 'pg';
import { prepared, channelId } from './fixture.mjs';

const enabled = process.env.INBOX_TEST_DISPOSABLE === '1';
const run = promisify(execFile);

function inputs() {
  const interfaces = readFileSync('/proc/net/dev', 'utf8').trimEnd().split('\n').slice(2)
    .map(line => line.split(':', 1)[0].trim());
  assert.deepEqual(interfaces, ['lo']);
  const db = process.env.INBOX_TEST_DATABASE_URL;
  const owner = process.env.INBOX_TEST_OWNER_DATABASE_URL;
  const nats = process.env.INBOX_TEST_NATS_URL;
  for (const raw of [owner, db]) {
    const url = new URL(raw);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.pathname, '/brai_inbox_test');
  }
  const address = new URL(nats);
  assert.equal(address.hostname, '127.0.0.1');
  assert.notEqual(address.port, '');
  return { db, owner, nats };
}

const main = fileURLToPath(new URL('../dist/main.js', import.meta.url));
const migration = fileURLToPath(new URL('../dist/migrate.js', import.meta.url));
const health = fileURLToPath(new URL('../dist/health.js', import.meta.url));

test('PostgreSQL and NATS preserve revisions, reply links and write receipts across restarts',
  { skip: !enabled }, async t => {
    const cfg = inputs();
    const temp = await mkdtemp(join(tmpdir(), 'brai-inbox-test-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const owner = new Pool({ connectionString: cfg.owner });
    const pool = new Pool({ connectionString: cfg.db });
    t.after(() => Promise.all([pool.end(), owner.end()]));
    const nc = await connect({ servers: cfg.nats, user: 'fixture', pass: 'inbox-test' });
    t.after(() => nc.close());
    const setup = () => run(process.execPath, [migration], {
      env: { PATH: process.env.PATH, INBOX_OWNER_DATABASE_URL: cfg.owner, INBOX_RUNTIME_ROLE: 'inbox_test' },
    });
    await setup();
    await setup();

    const natsOptionsFile = join(temp, 'nats.json');
    const configPath = join(temp, 'config.json');
    await writeFile(natsOptionsFile, JSON.stringify({user: 'inbox', pass: 'inbox-test'}), {mode: 0o600});
    await writeFile(configPath, JSON.stringify({
      databaseUrl: cfg.db, natsUrl: cfg.nats, natsOptionsFile,
      callers: {
        intake: {ownerIds: null, sourceIds: ['telegram','hermes_reply'], channelIds: null, operations: ['save','get','lookup']},
        scoped: {ownerIds: ['owner'], sourceIds: ['telegram'], channelIds: [channelId], operations: ['get','lookup','telegram.lookup']},
        gateway: {ownerIds: null, sourceIds: ['telegram','hermes_reply'], channelIds: null, operations: ['telegram.lookup']},
        delivery: {ownerIds: ['owner'], sourceIds: ['hermes_reply'], channelIds: [channelId], operations: ['telegram.record-delivery']},
      },
    }), {mode: 0o600});
    let child;
    async function stop() {
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const done = once(child, 'exit');
      child.kill('SIGTERM');
      await done;
    }
    t.after(stop);
    async function rpc(operation, value, caller = 'intake') {
      const suffix = operation === 'status' ? '' : '.' + caller;
      const response = await nc.request('brai.inbox.v1.' + operation + suffix, Buffer.from(JSON.stringify(value)));
      const result = JSON.parse(Buffer.from(response.data).toString());
      if (response.headers?.get('Nats-Service-Error-Code')) {
        throw Object.assign(Error(result.code), result, {status: Number(response.headers.get('Nats-Service-Error-Code'))});
      }
      return result;
    }
    async function start() {
      child = spawn(process.execPath, [main], {
        env: { PATH: process.env.PATH, INBOX_CONFIG: configPath },
        stdio: ['ignore','ignore','inherit'],
      });
      while (child.exitCode === null && child.signalCode === null) {
        try { if ((await rpc('status', {})).ready) return; } catch {}
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.fail('Inbox did not become ready');
    }
    const check = () => run(process.execPath, [health], {env: {PATH: process.env.PATH, INBOX_CONFIG: configPath}});
    await assert.rejects(check(), {code: 1});
    await start();
    await check();

    const request = prepared({native: {messageIds: ['100','101']}});
    const concurrent = await Promise.all(Array.from({length: 8}, () => rpc('save', request)));
    const receipt = concurrent[0];
    for (const item of concurrent) assert.deepEqual(item, receipt);
    assert.deepEqual(receipt, {
      ownerId: request.ownerId, operationId: request.operationId, provenance: request.provenance, messageId: receipt.messageId,
    });
    await assert.rejects(rpc('save', {...request, text: 'different'}), {code: 'OPERATION_CONFLICT', status: 409});
    const alias = await rpc('save', {...request, operationId: randomUUID()});
    assert.equal(receipt.messageId, alias.messageId);

    const select = {ownerId: request.ownerId, channelId, sourceId: request.sourceId, direction: 'incoming', materialId: request.provenance.materialId};
    const revision3 = prepared({provenance: {materialId: request.provenance.materialId, revision: 3},
      text: 'Latest', native: {messageIds: ['100','102']}});
    const revision2 = prepared({provenance: {materialId: request.provenance.materialId, revision: 2},
      text: 'Late', native: {messageIds: ['100','103']}});
    await rpc('save', revision3);
    await rpc('save', revision2);
    assert.equal((await rpc('lookup', select)).message.text, 'Latest');
    assert.equal((await rpc('lookup', {...select, revision: 2})).message.text, 'Late');
    const original = (await rpc('get', {ownerId: request.ownerId, messageId: receipt.messageId, revision: 1}, 'scoped')).message;
    assert.deepEqual(original.attachments, request.attachments);
    assert.deepEqual(original.contact, request.contact);
    await assert.rejects(rpc('save', {...revision3, operationId: randomUUID(), text: 'changed'}), {code: 'REVISION_CONFLICT'});

    assert.deepEqual((await rpc('lookup', select)).message.attachments, revision3.attachments);

    const albumConversation = `telegram/${request.sourceRef.botId}/${request.sourceRef.chatId}/${request.sourceRef.threadId}`;
    const albumMaterial = `${albumConversation}/album/${'a'.repeat(64)}`;
    const album = prepared({conversationId: albumConversation, provenance: {materialId: albumMaterial},
      native: {messageIds: ['701','702']}});
    const albumLate = prepared({conversationId: albumConversation, provenance: {materialId: albumMaterial, revision: 3},
      native: {messageIds: ['704']}, attachments: [
        {...album.attachments[0], position: 0, filename: 'reused.jpg', caption: 'Same artifact, new album item'},
      ], text: 'Third fragment'});
    const albumMiddle = prepared({conversationId: albumConversation, provenance: {materialId: albumMaterial, revision: 2},
      native: {messageIds: ['703']}, attachments: [
        {...revision2.attachments[0], position: 0, filename: 'middle.jpg', caption: 'Middle fragment'},
      ]});
    const albumSaved = await rpc('save', album);
    const albumSavedLate = await rpc('save', albumLate);
    const albumById = {ownerId: album.ownerId, messageId: albumSaved.messageId};
    const albumByMaterial = {...select, materialId: albumMaterial};
    assert.equal(albumSavedLate.messageId, albumSaved.messageId);
    assert.deepEqual(await rpc('save', albumLate), albumSavedLate);
    assert.equal((await rpc('save', {...albumLate, operationId: randomUUID()})).messageId, albumSaved.messageId);
    assert.deepEqual((await rpc('get', albumById)).message.attachments,
      [...album.attachments, ...albumLate.attachments].map((item, position) => ({...item, position})));
    assert.equal((await rpc('save', albumMiddle)).messageId, albumSaved.messageId);
    const completeAlbum = [...album.attachments, ...albumMiddle.attachments, ...albumLate.attachments]
      .map((item, position) => ({...item, position}));
    const current = (await rpc('get', albumById)).message;
    assert.deepEqual(current.attachments, completeAlbum);
    assert.deepEqual(current.provenance, albumLate.provenance);
    assert.equal(current.text, albumLate.text);
    assert.deepEqual((await rpc('lookup', albumByMaterial)).message, current);
    for (const fragment of [album, albumMiddle, albumLate]) {
      const {revision} = fragment.provenance;
      const historic = (await rpc('get', {...albumById, revision})).message;
      assert.deepEqual(historic.attachments, fragment.attachments);
      assert.deepEqual(historic.provenance, fragment.provenance);
      assert.deepEqual((await rpc('lookup', {...albumByMaterial, revision})).message, historic);
    }

    const reply1 = prepared({direction: 'outgoing', replyToMessageId: receipt.messageId}, request);
    const reply2 = prepared({direction: 'outgoing', replyToMessageId: receipt.messageId}, request);
    const first = await rpc('save', reply1), second = await rpc('save', reply2);
    assert.notEqual(first.messageId, second.messageId);
    for (const reply of [first, second]) {
      const stored = (await rpc('get', {ownerId: request.ownerId, messageId: reply.messageId})).message;
      assert.equal(stored.replyToMessageId, receipt.messageId);
      assert.equal(stored.contact, null);
      assert.equal(stored.author.kind, 'agent');
      await assert.rejects(rpc('get', {ownerId: request.ownerId, messageId: reply.messageId}, 'scoped'), {code: 'NOT_FOUND'});
    }
    await assert.rejects(rpc('save', prepared({
      direction: 'outgoing', ownerId: 'foreign', replyToMessageId: receipt.messageId,
    }, request)), {code: 'REPLY_NOT_READY', retryable: true});
    await assert.rejects(rpc('save', prepared({
      direction: 'outgoing', replyToMessageId: receipt.messageId, causationPacketId: randomUUID(),
    }, request)), {code: 'INVALID_REPLY'});
    await assert.rejects(rpc('get', {ownerId: 'foreign', messageId: receipt.messageId}), {code: 'NOT_FOUND'});
    await assert.rejects(rpc('get', {ownerId: 'foreign', messageId: receipt.messageId}, 'scoped'), {code: 'FORBIDDEN'});

    const native = (request, telegramMessageId, changes = {}, caller = 'gateway') => rpc('telegram.lookup', {
      ownerId: request.ownerId, telegram: {...request.sourceRef, telegramMessageId}, ...changes,
    }, caller);
    for (const id of ['100','101','102','103']) {
      assert.deepEqual(await native(request, id), {
        ownerId: request.ownerId, messageId: receipt.messageId, channelId, direction: 'incoming',
        telegram: {...request.sourceRef, telegramMessageId: id},
      });
    }
    assert.deepEqual(original.native, {messageIds: ['100','101']});
    await assert.rejects(native(request, '100', {channelId: randomUUID()}), {code: 'NOT_FOUND'});
    await assert.rejects(native(request, '100', {ownerId: 'foreign'}), {code: 'NOT_FOUND'});
    await assert.rejects(native(request, '100', {telegram: {...request.sourceRef, chatId: '-777', telegramMessageId: '100'}}),
      {code: 'NOT_FOUND'});
    await assert.rejects(native(request, '100', {telegram: {...request.sourceRef, threadId: null, telegramMessageId: '100'}}),
      {code: 'NOT_FOUND'});
    for (const entry of [
      prepared({ownerId: 'foreign', native: {messageIds: ['100']}}),
      prepared({sourceRef: {...request.sourceRef, botId: '901'}, native: {messageIds: ['100']}}),
      prepared({sourceRef: {...request.sourceRef, chatId: '-777'}, native: {messageIds: ['100']}}),
      prepared({sourceRef: {...request.sourceRef, threadId: null}, native: {messageIds: ['100']}}),
    ]) {
      const separate = await rpc('save', entry);
      assert.notEqual(separate.messageId, receipt.messageId);
      assert.equal((await native(entry, '100')).messageId, separate.messageId);
    }
    const conflict = prepared({native: {messageIds: ['99','100']}});
    await assert.rejects(rpc('save', conflict), {code: 'TELEGRAM_ID_CONFLICT', status: 409});
    await assert.rejects(native(request, '99'), {code: 'NOT_FOUND'});
    assert.equal((await owner.query('SELECT 1 FROM inbox.inbox_revisions WHERE packet_id=$1', [conflict.provenance.packetId])).rowCount, 0);

    const delivery = {
      ...first, operationId: reply1.provenance.packetId + '/deliver/1', receiptRef: 'telegram-receipt:' + randomUUID(),
      telegram: {...reply1.sourceRef, messageIds: ['301','302']},
    };
    const record = value => rpc('telegram.record-delivery', value, 'delivery');
    const {telegram: _, ...deliveryReceipt} = delivery;
    await assert.rejects(native(reply1, '301'), {code: 'NOT_FOUND'});
    await assert.rejects(record({...delivery, ownerId: 'foreign'}), {code: 'FORBIDDEN'});
    await assert.rejects(record({...delivery, telegram: {...delivery.telegram, threadId: '8'}}), {code: 'INVALID_DELIVERY'});
    await assert.rejects(record({...delivery, telegram: {...delivery.telegram, botId: '901'}}), {code: 'INVALID_DELIVERY'});
    await assert.rejects(record({...delivery, provenance: {...delivery.provenance, inputHash: 'a'.repeat(64)}}),
      {code: 'INVALID_DELIVERY'});
    await assert.rejects(record({...delivery, operationId: reply2.provenance.packetId + '/deliver/1'}), {code: 'INVALID_DELIVERY'});
    await assert.rejects(record({...delivery, telegram: {...delivery.telegram, messageIds: ['100','301']}}),
      {code: 'TELEGRAM_ID_CONFLICT'});
    await assert.rejects(native(reply1, '301'), {code: 'NOT_FOUND'});
    assert.deepEqual(await record(delivery), deliveryReceipt);
    assert.deepEqual(await record(delivery), deliveryReceipt);
    await assert.rejects(record({...delivery, receiptRef: 'different-receipt'}), {code: 'OPERATION_CONFLICT'});
    await assert.rejects(record({...delivery, operationId: reply1.provenance.packetId + '/deliver/2', receiptRef: 'second-send'}),
      {code: 'OPERATION_CONFLICT'});
    for (const id of ['301','302']) {
      assert.equal((await native(reply1, id)).messageId, first.messageId);
      assert.equal((await native(reply1, id)).direction, 'outgoing');
    }
    await assert.rejects(native(reply1, '301', {}, 'scoped'), {code: 'NOT_FOUND'});
    await assert.rejects(native(reply1, '301', {ownerId: 'foreign'}), {code: 'NOT_FOUND'});

    const incomingReply = prepared({externalReplyToId: '302', native: {messageIds: ['401']}});
    await assert.rejects(rpc('save', {...incomingReply, replyToMessageId: second.messageId}), {code: 'INVALID_REPLY'});
    const answered = await rpc('save', incomingReply);
    const linked = await rpc('get', {ownerId: incomingReply.ownerId, messageId: answered.messageId});
    assert.equal(linked.message.replyToMessageId, first.messageId);
    assert.equal(linked.message.externalReplyToId, '302');
    const incomingReplyRevision = prepared({
      provenance: {materialId: incomingReply.provenance.materialId, revision: 2}, native: {messageIds: ['402']},
    });
    assert.equal((await rpc('save', incomingReplyRevision)).messageId, answered.messageId);
    assert.equal((await native(incomingReply, '402')).messageId, answered.messageId);
    const updatedLink = await rpc('get', {ownerId: incomingReply.ownerId, messageId: answered.messageId});
    assert.equal(updatedLink.message.replyToMessageId, first.messageId);
    assert.equal(updatedLink.message.externalReplyToId, '302');
    const direct = prepared({externalReplyToId: '101', replyToMessageId: receipt.messageId});
    const directReceipt = await rpc('save', direct);
    assert.equal((await rpc('get', {ownerId: direct.ownerId, messageId: directReceipt.messageId})).message.replyToMessageId,
      receipt.messageId);
    await assert.rejects(rpc('save', prepared({replyToMessageId: first.messageId})), {code: 'INVALID_REPLY'});
    const crossThread = prepared({externalReplyToId: '302', sourceRef: {...request.sourceRef, threadId: '8'}});
    const crossThreadReceipt = await rpc('save', crossThread);
    assert.equal((await rpc('get', {ownerId: crossThread.ownerId, messageId: crossThreadReceipt.messageId})).message.replyToMessageId,
      null);

    // Fixture trigger forces a rollback after the message and revision inserts, before the receipt.
    await owner.query(`
      CREATE FUNCTION inbox.fixture_abort() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'fixture rollback'; END;
      $$;
      CREATE TRIGGER fixture_abort BEFORE INSERT ON inbox.inbox_artifacts
      FOR EACH ROW EXECUTE FUNCTION inbox.fixture_abort();
    `);
    const uncertain = prepared();
    await assert.rejects(rpc('save', uncertain), {code: 'INTERNAL'});
    await owner.query('DROP TRIGGER fixture_abort ON inbox.inbox_artifacts; DROP FUNCTION inbox.fixture_abort()');
    assert.equal((await owner.query('SELECT 1 FROM inbox.inbox_revisions WHERE packet_id=$1', [uncertain.provenance.packetId])).rowCount, 0);

    // Publish without consuming the reply, then reconnect after observing the committed operation.
    const lost = prepared();
    nc.publish('brai.inbox.v1.save.intake', Buffer.from(JSON.stringify(lost)), {reply: '_INBOX.fixture.discard'});
    await nc.flush();
    let persisted;
    while (!persisted) {
      persisted = (await owner.query('SELECT receipt FROM inbox.inbox_operations WHERE owner_id=$1 AND operation_id=$2',
        [lost.ownerId, lost.operationId])).rows[0]?.receipt;
      if (!persisted) await new Promise(resolve => setTimeout(resolve, 25));
    }
    await stop();
    await start();
    assert.deepEqual(await rpc('save', lost), persisted);
    assert.deepEqual(await rpc('save', request), receipt);
    assert.equal((await rpc('lookup', select)).message.provenance.revision, 3);
    assert.equal((await native(request, '103')).messageId, receipt.messageId);
    assert.equal((await native(reply1, '301')).messageId, first.messageId);
    assert.deepEqual(await record(delivery), deliveryReceipt);
    assert.deepEqual((await rpc('get', albumById)).message.attachments, completeAlbum);
    for (const query of [
      'UPDATE inbox.inbox SET material_id=material_id',
      'DELETE FROM inbox.inbox_operations',
      'UPDATE inbox.telegram_messages SET telegram_message_id=telegram_message_id',
      'DELETE FROM inbox.telegram_delivery_receipts',
      'CREATE TABLE inbox.forbidden (id integer)',
    ]) await assert.rejects(pool.query(query), {code: '42501'});
  });
