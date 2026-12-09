// ABOUTME: PostgreSQL stores messages, revisions, artifact links and write receipts atomically.
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { inputHash } from './contracts.js';
import { Fault, type Address, type GetRequest, type LookupRequest, type Message, type SaveRequest,
  type SaveResult, type StoredMessage, type Direction, type TelegramLookupRequest,
  type TelegramLookupResult, type TelegramRecordDeliveryRequest, type TelegramRecordDeliveryResult } from './types.js';

interface Identity {
  id: string;
  direction: string;
  channel_id: string;
  conversation_id: string;
  address: Address;
  reply_to_message_id: string | null;
  external_reply_to_id: string | null;
}

function readMessage(scope: string, revision: string): string {
  return `
    WITH selected AS (
      SELECT i.owner_id, i.id, r.revision, r.body,
        (${revision}::integer IS NULL AND i.direction='incoming' AND i.source_id='telegram'
          AND i.material_id ~ '/album/[0-9a-f]{64}$'
          AND i.material_id=concat('telegram/', i.address->>'botId', '/', i.address->>'chatId', '/',
            coalesce(i.address->>'threadId', 'main'), '/album/', right(i.material_id, 64))) AS cumulative
      FROM inbox.inbox i JOIN inbox.inbox_revisions r ON r.owner_id=i.owner_id AND r.message_id=i.id
      WHERE i.owner_id=$1 AND (${scope}) AND (${revision}::integer IS NULL OR r.revision=${revision})
      ORDER BY r.revision DESC LIMIT 1
    )
    SELECT m.id, m.body, COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
        'artifactId', a.artifact_id, 'position', a.display_position, 'filename', a.filename,
        'mimeType', a.mime_type, 'caption', a.caption
      ) ORDER BY a.display_position)
      FROM (
        SELECT a.*, row_number() OVER (ORDER BY a.revision, a.position) - 1 AS display_position
        FROM inbox.inbox_artifacts a
        WHERE a.owner_id=m.owner_id AND a.message_id=m.id
          AND (a.revision=m.revision OR (m.cumulative AND a.revision<m.revision))
      ) a
    ), '[]'::jsonb) AS attachments
    FROM selected m`;
}

const readById = readMessage('i.id=$2', '$3');
const readByMaterial = readMessage('i.channel_id=$2 AND i.source_id=$3 AND i.direction=$4 AND i.material_id=$5', '$6');

function equalId(left: string | null, right: string | null): boolean {
  return left?.toLowerCase() === right?.toLowerCase();
}

interface TelegramLink {
  message_id: string;
  channel_id: string;
  direction: Direction;
  source_id: string;
}

async function findTelegram(db: Pool | PoolClient, request: TelegramLookupRequest): Promise<TelegramLink | null> {
  const { botId, chatId, threadId, telegramMessageId } = request.telegram;
  return (await db.query<TelegramLink>(`
    SELECT a.message_id, m.channel_id, m.direction, m.source_id
    FROM inbox.telegram_messages a JOIN inbox.inbox m
      ON m.owner_id=a.owner_id AND m.id=a.message_id
    WHERE a.owner_id=$1 AND a.bot_id=$2 AND a.chat_id=$3
      AND a.thread_key=$4 AND a.telegram_message_id=$5
      AND ($6::uuid IS NULL OR m.channel_id=$6)`,
  [request.ownerId, botId, chatId, threadId ?? '', telegramMessageId, request.channelId ?? null])).rows[0] ?? null;
}

/** Native IDs are immutable aliases. A conflict rolls the whole transaction back. */
async function linkTelegramIds(
  db: PoolClient, ownerId: string, address: Address, messageIds: string[], messageId: string,
  revision: number, deliveryOperationId: string | null,
): Promise<void> {
  const route = [ownerId, address.botId, address.chatId, address.threadId ?? '', messageIds];
  await db.query(`
    INSERT INTO inbox.telegram_messages
      (owner_id,bot_id,chat_id,thread_key,telegram_message_id,message_id,first_revision,delivery_operation_id)
    SELECT $1,$2,$3,$4,id,$6,$7,$8 FROM unnest($5::text[]) AS ids(id) ORDER BY id
    ON CONFLICT DO NOTHING`, [...route, messageId, revision, deliveryOperationId]);
  const found = await db.query<{ message_id: string }>(`
    SELECT message_id FROM inbox.telegram_messages
    WHERE owner_id=$1 AND bot_id=$2 AND chat_id=$3 AND thread_key=$4 AND telegram_message_id=ANY($5::text[])`, route);
  if (found.rowCount !== messageIds.length || found.rows.some(row => !equalId(row.message_id, messageId))) {
    throw new Fault('TELEGRAM_ID_CONFLICT');
  }
}

async function incomingReply(db: PoolClient, message: Message, existing: Identity | undefined): Promise<string | null> {
  if (message.direction === 'outgoing') return message.replyToMessageId;
  if (existing && message.externalReplyToId !== undefined && existing.external_reply_to_id !== message.externalReplyToId) {
    throw new Fault('MESSAGE_CONFLICT');
  }
  if (!message.externalReplyToId) {
    if (message.replyToMessageId !== null) throw new Fault('INVALID_REPLY');
    return existing?.reply_to_message_id ?? null;
  }
  const target = await findTelegram(db, {
    ownerId: message.ownerId, channelId: message.channel.channelId,
    telegram: { ...message.sourceRef, telegramMessageId: message.externalReplyToId },
  });
  if (message.replyToMessageId !== null) {
    if (!target) throw new Fault('REPLY_NOT_READY');
    if (!equalId(target.message_id, message.replyToMessageId)) throw new Fault('INVALID_REPLY');
  }
  // A revision cannot retroactively change the link selected for its logical message.
  return existing ? existing.reply_to_message_id : target?.message_id ?? null;
}

async function checkReply(db: PoolClient, message: Message): Promise<void> {
  if (message.replyToMessageId === null) {
    if (message.direction === 'outgoing') throw new Fault('INVALID_REPLY');
    return;
  }
  const parent = (await db.query<Identity>(`
    SELECT id,direction,channel_id,conversation_id,address,reply_to_message_id,external_reply_to_id
    FROM inbox.inbox WHERE owner_id=$1 AND id=$2`, [message.ownerId, message.replyToMessageId])).rows[0];
  if (!parent) throw new Fault('REPLY_NOT_READY');
  if (!equalId(message.channel.channelId, parent.channel_id) ||
      message.conversationId !== parent.conversation_id ||
      inputHash(message.sourceRef) !== inputHash(parent.address)) {
    throw new Fault('INVALID_REPLY');
  }
  if (message.direction === 'outgoing') {
    if (parent.direction !== 'incoming' || message.causationPacketId === null) throw new Fault('INVALID_REPLY');
    const resolved = (await db.query<{ resolution_id: string }>(`
      SELECT body #>> '{channel,resolutionId}' AS resolution_id
      FROM inbox.inbox_revisions WHERE owner_id=$1 AND message_id=$2 AND packet_id=$3`,
    [message.ownerId, parent.id, message.causationPacketId])).rows[0];
    if (!resolved || !equalId(resolved.resolution_id, message.channel.basedOnResolutionId)) {
      throw new Fault('INVALID_REPLY');
    }
  }
}

async function saveMessage(db: PoolClient, request: SaveRequest): Promise<SaveResult> {
  const { operationId, ...submitted } = request;
  const { ownerId, provenance, channel, direction, sourceId, conversationId, sourceRef } = submitted;
  const key = inputHash(submitted);
  // A transaction lock covers the interval before the first receipt exists.
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [JSON.stringify(['inbox.save', ownerId, operationId])]);
  const operation = (await db.query<{ request_hash: string; receipt: SaveResult }>(`
    SELECT request_hash,receipt FROM inbox.inbox_operations WHERE owner_id=$1 AND operation_id=$2`,
  [ownerId, operationId])).rows[0];
  if (operation) {
    if (operation.request_hash !== key) throw new Fault('OPERATION_CONFLICT');
    return operation.receipt;
  }

  const identity = [ownerId, channel.channelId.toLowerCase(), sourceId, direction, provenance.materialId];
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [JSON.stringify(['inbox.material', ...identity])]);
  const existing = (await db.query<Identity>(`
    SELECT id,direction,channel_id,conversation_id,address,reply_to_message_id,external_reply_to_id FROM inbox.inbox
    WHERE owner_id=$1 AND channel_id=$2 AND source_id=$3 AND direction=$4 AND material_id=$5`, identity)).rows[0];
  const replyToMessageId = await incomingReply(db, submitted, existing);
  const message = { ...submitted, replyToMessageId };
  if (existing?.external_reply_to_id) message.externalReplyToId = existing.external_reply_to_id;
  const messageId = existing?.id ?? randomUUID();
  if (equalId(messageId, replyToMessageId)) throw new Fault('INVALID_REPLY');
  if (existing && (existing.conversation_id !== conversationId || inputHash(existing.address) !== inputHash(sourceRef) ||
      !equalId(existing.reply_to_message_id, replyToMessageId))) {
    throw new Fault('MESSAGE_CONFLICT');
  }
  await checkReply(db, message);
  if (!existing) await db.query(`
    INSERT INTO inbox.inbox (owner_id,channel_id,source_id,direction,material_id,id,
      conversation_id,address,reply_to_message_id,external_reply_to_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
  [...identity, messageId, conversationId, sourceRef, replyToMessageId, message.externalReplyToId ?? null]);

  const { attachments, ...body } = message;
  const revisionKey = [ownerId, messageId, provenance.revision];
  const revision = await db.query(`
    INSERT INTO inbox.inbox_revisions (owner_id,message_id,revision,source_id,event_id,packet_id,received_at,request_hash,body)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
  [...revisionKey, sourceId, message.eventId, provenance.packetId, message.receivedAt, key, body]);
  if (revision.rowCount) {
    await db.query(`
      INSERT INTO inbox.inbox_artifacts (owner_id,message_id,revision,position,artifact_id,filename,mime_type,caption)
      SELECT $1,$2,$3,a.position,a."artifactId",a.filename,a."mimeType",a.caption
      FROM jsonb_to_recordset($4::jsonb) AS a(position integer,"artifactId" uuid,filename text,"mimeType" text,caption text)`,
    [...revisionKey, JSON.stringify(attachments)]);
  } else {
    const saved = (await db.query<{ request_hash: string }>(`
      SELECT request_hash FROM inbox.inbox_revisions WHERE owner_id=$1 AND message_id=$2 AND revision=$3`,
    revisionKey)).rows[0];
    if (saved?.request_hash !== key) throw new Fault('REVISION_CONFLICT');
  }

  if (message.native) {
    await linkTelegramIds(db, ownerId, sourceRef, message.native.messageIds, messageId, provenance.revision, null);
  }
  const receipt = { ownerId, operationId, provenance, messageId };
  await db.query(`
    INSERT INTO inbox.inbox_operations (owner_id,message_id,revision,operation_id,request_hash,receipt)
    VALUES ($1,$2,$3,$4,$5,$6)`, [...revisionKey, operationId, key, receipt]);
  return receipt;
}

async function recordTelegramDelivery(
  db: PoolClient, request: TelegramRecordDeliveryRequest,
): Promise<TelegramRecordDeliveryResult> {
  const { ownerId, operationId, provenance, messageId, receiptRef, telegram } = request;
  const { messageIds, ...address } = telegram;
  if (!operationId.startsWith(provenance.packetId + '/deliver/') ||
      !/^\d+$/.test(operationId.slice(provenance.packetId.length + '/deliver/'.length))) {
    throw new Fault('INVALID_DELIVERY');
  }
  const key = inputHash(request);
  await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [JSON.stringify(['inbox.telegram.delivery', ownerId, operationId])]);
  const old = (await db.query<{ request_hash: string; receipt: TelegramRecordDeliveryResult }>(`
    SELECT request_hash,receipt FROM inbox.telegram_delivery_receipts WHERE owner_id=$1 AND operation_id=$2`,
  [ownerId, operationId])).rows[0];
  if (old) {
    if (old.request_hash !== key) throw new Fault('OPERATION_CONFLICT');
    return old.receipt;
  }
  const revisionKey = [ownerId, messageId, provenance.revision];
  const target = (await db.query<{ body: Message }>(`
    SELECT r.body FROM inbox.inbox m JOIN inbox.inbox_revisions r
      ON r.owner_id=m.owner_id AND r.message_id=m.id
    WHERE m.owner_id=$1 AND m.id=$2 AND r.revision=$3 AND m.direction='outgoing'`,
  revisionKey)).rows[0]?.body;
  if (!target || inputHash(target.provenance) !== inputHash(provenance) ||
      inputHash(target.sourceRef) !== inputHash(address)) throw new Fault('INVALID_DELIVERY');

  const receipt = { ownerId, operationId, provenance, messageId, receiptRef };
  const inserted = await db.query(`
    INSERT INTO inbox.telegram_delivery_receipts
      (owner_id,message_id,revision,operation_id,receipt_ref,request_hash,receipt,telegram)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
  [...revisionKey, operationId, receiptRef, key, receipt, telegram]);
  if (inserted.rowCount !== 1) throw new Fault('OPERATION_CONFLICT');
  await linkTelegramIds(db, ownerId, address, messageIds, messageId, provenance.revision, operationId);
  return receipt;
}

export function createStore(pool: Pool) {
  async function read(query: string, parameters: unknown[]): Promise<StoredMessage | null> {
    const row = (await pool.query<{
      id: string;
      body: Omit<Message, 'attachments'>;
      attachments: Message['attachments'];
    }>(query, parameters)).rows[0];
    return row ? { ...row.body, messageId: row.id, attachments: row.attachments } : null;
  }

  async function transaction<T>(work: (db: PoolClient) => Promise<T>): Promise<T> {
    const db = await pool.connect();
    let releaseError: Error | undefined;
    try {
      await db.query('BEGIN');
      const receipt = await work(db);
      await db.query('COMMIT');
      return receipt;
    } catch (error) {
      await db.query('ROLLBACK').catch(() => { releaseError = new Error('Rollback failed'); });
      throw error;
    } finally {
      db.release(releaseError);
    }
  }

  return {
    save(request: SaveRequest): Promise<SaveResult> {
      return transaction(db => saveMessage(db, request));
    },
    recordDelivery(request: TelegramRecordDeliveryRequest): Promise<TelegramRecordDeliveryResult> {
      return transaction(db => recordTelegramDelivery(db, request));
    },
    async telegramLookup(request: TelegramLookupRequest): Promise<(TelegramLookupResult & { sourceId: string }) | null> {
      const row = await findTelegram(pool, request);
      return row ? { ownerId: request.ownerId, telegram: request.telegram, messageId: row.message_id,
        channelId: row.channel_id, direction: row.direction, sourceId: row.source_id } : null;
    },
    get(request: GetRequest): Promise<StoredMessage | null> {
      return read(readById,
        [request.ownerId, request.messageId, request.revision ?? null]);
    },
    lookup(request: LookupRequest): Promise<StoredMessage | null> {
      return read(readByMaterial,
      [request.ownerId, request.channelId, request.sourceId, request.direction, request.materialId, request.revision ?? null]);
    },
    async ready(): Promise<void> {
      await pool.query(`SELECT 1 FROM inbox.inbox LIMIT 0`);
      await pool.query(`SELECT 1 FROM inbox.inbox_revisions LIMIT 0`);
      await pool.query(`SELECT 1 FROM inbox.inbox_artifacts LIMIT 0`);
      await pool.query(`SELECT 1 FROM inbox.inbox_operations LIMIT 0`);
      await pool.query(`SELECT 1 FROM inbox.telegram_messages LIMIT 0`);
      await pool.query(`SELECT 1 FROM inbox.telegram_delivery_receipts LIMIT 0`);
    },
  };
}
