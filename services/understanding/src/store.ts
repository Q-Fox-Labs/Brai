// ABOUTME: Хранит версии анализа, подтверждённые представления и недоставленные события.
// ABOUTME: Исключительная сессия PostgreSQL назначает одного исполнителя работы.
import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { Fault, sha, stable, stableId, type Input, type Representation, type Result } from './contract.js';

export interface ModelPolicy {
  ocr: boolean;
  vision: boolean;
  pdf: boolean;
  transcription: boolean;
}
export interface Run {
  operation_id: string; owner_id: string; result_ref: string; input: Input; model_policy: ModelPolicy;
  checkpoint: { audioRequests?: Record<string, string> }; ready_result: Result | null;
}
type Outcome = 'succeeded' | 'failed' | 'unknown';
type Stage = 'ready' | 'terminal';
export interface Publication { operation_id: string; owner_id: string; stage: Stage; event: object }
const view = 'operation_id, owner_id, result_ref, input, model_policy, checkpoint, ready_result';

/** Регистрирует один exact вход. Равный повтор возвращает тот же durable receipt. */
export async function accept(pool: Pool, input: Input, policy: ModelPolicy) {
  const digest = sha(stable(input));
  const { rows } = await pool.query(
    'INSERT INTO understanding.runs (operation_id,owner_id,result_ref,input_digest,input,model_policy) ' +
    "VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (operation_id) DO NOTHING RETURNING result_ref,input_digest,owner_id, input ? 'profileRole' AS has_profile_role",
    [input.operationId, input.ownerId, randomUUID(), digest, input, policy]);
  const row = rows[0] ?? (await pool.query(
    "SELECT result_ref,input_digest,owner_id, input ? 'profileRole' AS has_profile_role FROM understanding.runs WHERE operation_id=$1",
    [input.operationId])).rows[0];
  const { profileRole, ...legacyInput } = input;
  // AIDEV-NOTE: Повтор старой записи сохраняет принятый scope без добавления новых разрешений.
  const legacyMatch = profileRole && !row.has_profile_role && row.input_digest === sha(stable(legacyInput));
  if (row.owner_id !== input.ownerId || (row.input_digest !== digest && !legacyMatch)) {
    throw new Fault('OPERATION_CONFLICT', 409);
  }
  return { accepted: true, ownerId: input.ownerId, operationId: input.operationId,
    provenance: input.provenance, receiptRef: row.result_ref as string };
}

/** Возвращает только сохранённую версию из области владельца. */
export async function readResult(pool: Pool, ownerId: string, ref: string, version?: number): Promise<Result> {
  const { rows } = await pool.query(
    "SELECT CASE WHEN $3::bigint IS NULL THEN COALESCE(result,ready_result) WHEN (result->>'version')::bigint=$3 THEN result " +
    "WHEN (ready_result->>'version')::bigint=$3 THEN ready_result END AS result,last_failure " +
    "FROM understanding.runs WHERE owner_id=$1 AND result_ref=$2", [ownerId, ref, version ?? null]);
  if (!rows.length || (version !== undefined && !rows[0].result)) throw new Fault('NOT_FOUND', 404);
  if (!rows[0].result) throw new Fault(rows[0].last_failure ?? 'RESULT_NOT_READY', 409);
  return rows[0].result as Result;
}

/** Проверяет доступность таблиц под действующей runtime-ролью. */
export async function assertReady(pool: Pool) {
  await pool.query('SELECT result_ref FROM understanding.runs LIMIT 0');
  await pool.query('SELECT content FROM understanding.representations LIMIT 0');
  await pool.query('SELECT event FROM understanding.outbox LIMIT 0');
}

/** Выполняет итерацию под session lock. Потерянная сессия не может записать поздний результат. */
export type Lane = 'prepare' | 'summary' | 'publish';
const lockKey: Record<Lane, number> = { prepare: 742185109, summary: 742185110, publish: 742185111 };
export async function work<T>(pool: Pool, lane: Lane, task: (session: PoolClient) => Promise<T>): Promise<T | undefined> {
  const session = await pool.connect();
  let locked = false;
  let discard = false;
  const disconnected = () => { discard = true; };
  session.on('error', disconnected);
  try {
    locked = (await session.query('SELECT pg_try_advisory_lock($1) AS acquired', [lockKey[lane]])).rows[0].acquired;
    if (locked) return await task(session);
  } catch (error) {
    discard = true;
    throw error;
  } finally {
    if (locked && !discard) {
      try { await session.query('SELECT pg_advisory_unlock($1)', [lockKey[lane]]); } catch { discard = true; }
    }
    session.removeListener('error', disconnected);
    session.release(discard);
  }
}

export async function nextRun(db: PoolClient, lane: 'prepare' | 'summary'): Promise<Run | undefined> {
  return (await db.query<Run>(
    'SELECT ' + view + ' FROM understanding.runs r WHERE outcome IS NULL AND next_run_at <= clock_timestamp() ' +
    (lane === 'prepare' ? 'AND ready_result IS NULL ' :
      "AND ready_result IS NOT NULL AND NOT EXISTS (SELECT 1 FROM understanding.outbox o WHERE o.operation_id=r.operation_id " +
      "AND o.stage='ready' AND o.published_at IS NULL) ") + 'ORDER BY next_run_at,operation_id LIMIT 1')).rows[0];
}
export async function nextPublication(db: PoolClient): Promise<Publication | undefined> {
  return (await db.query<Publication>(
    'SELECT o.operation_id,r.owner_id,o.stage,o.event FROM understanding.outbox o ' +
    'JOIN understanding.runs r USING(operation_id) WHERE o.published_at IS NULL AND o.next_publish_at <= clock_timestamp() ' +
    "AND (o.stage='ready' OR NOT EXISTS (SELECT 1 FROM understanding.outbox pending WHERE pending.operation_id=o.operation_id " +
    "AND pending.stage='ready' AND pending.published_at IS NULL)) ORDER BY o.next_publish_at,o.operation_id LIMIT 1")).rows[0];
}
export async function markPublished(db: PoolClient, item: Publication) {
  await db.query('UPDATE understanding.outbox SET published_at=clock_timestamp() WHERE operation_id=$1 AND stage=$2',
    [item.operation_id, item.stage]);
}
export async function deferRun(db: PoolClient, run: Run, pollMs: number, code: string) {
  await db.query("UPDATE understanding.runs SET next_run_at=clock_timestamp()+$2*interval '1 millisecond',last_failure=$3 WHERE operation_id=$1",
    [run.operation_id, pollMs, code]);
}
export async function deferPublication(db: PoolClient, item: Publication, pollMs: number) {
  await db.query("UPDATE understanding.outbox SET next_publish_at=clock_timestamp()+$3*interval '1 millisecond' WHERE operation_id=$1 AND stage=$2",
    [item.operation_id, item.stage, pollMs]);
}
/** Фиксирует подтверждённый ID Транскрибации, чтобы дальнейшие попытки только читали. */
export async function rememberAudioRequest(db: PoolClient, run: Run, artifactId: string, requestId: string) {
  const audioRequests = { ...run.checkpoint.audioRequests, [artifactId]: requestId };
  await db.query('UPDATE understanding.runs SET checkpoint=$2 WHERE operation_id=$1',
    [run.operation_id, { ...run.checkpoint, audioRequests }]);
  run.checkpoint.audioRequests = audioRequests;
}

export async function fileRepresentation(db: PoolClient, run: Run, artifactId: string): Promise<Representation | undefined> {
  const { input } = run;
  const rows = await db.query('SELECT content FROM understanding.representations WHERE owner_id=$1 AND packet_id=$2 ' +
    'AND input_hash=$3 AND attachment_id=$4', [input.ownerId, input.provenance.packetId, input.provenance.inputHash, artifactId]);
  return rows.rows[0]?.content;
}
export async function saveFile(db: PoolClient, run: Run, artifactId: string, representation: Representation) {
  const { input } = run;
  await db.query('INSERT INTO understanding.representations (owner_id,packet_id,input_hash,attachment_id,content) ' +
    'VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
    [input.ownerId, input.provenance.packetId, input.provenance.inputHash, artifactId, representation]);
}

function resultEvent(run: Run, result: Result, outcome: Outcome | 'ready', code: string | null) {
  const { input } = run;
  return {
    version: 1, eventId: stableId(['understanding/result', run.result_ref, outcome]), type: 'operation.result', source: 'understanding',
    ownerId: input.ownerId, occurredAt: new Date().toISOString(), correlationId: input.correlationId, causationId: input.sourceEventId,
    data: { packetId: input.provenance.packetId, operationId: input.operationId, outcome,
      result: { resultRef: result.resultRef, version: result.version, provenance: result.provenance, agentReady: result.agentReady,
        ...(code ? { code } : {}) } },
  };
}

async function commitEvent(db: PoolClient, run: Run, result: Result, outcome: Outcome | 'ready',
  code: string | null, notify: boolean) {
  const stage = outcome === 'ready' ? 'ready' : 'terminal';
  await db.query('BEGIN');
  try {
    const values = [run.operation_id, result];
    const update = stage === 'ready'
      ? await db.query('UPDATE understanding.runs SET ready_result=$2 WHERE operation_id=$1 AND ready_result IS NULL AND outcome IS NULL', values)
      : await db.query('UPDATE understanding.runs SET result=$2,outcome=$3 WHERE operation_id=$1 AND outcome IS NULL', [...values, outcome]);
    if (notify && update.rowCount) {
      await db.query('INSERT INTO understanding.outbox(operation_id,stage,event) VALUES ($1,$2,$3)',
        [run.operation_id, stage, resultEvent(run, result, outcome, code)]);
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

/** Фиксирует независимый снимок представлений до возможного вызова модели. */
export const saveReady = (db: PoolClient, run: Run, result: Result, notify: boolean) =>
  commitEvent(db, run, result, 'ready', null, notify);
/** Прежде отправки JetStream сохраняет терминальный снимок и неизменяемый envelope. */
export const finish = (db: PoolClient, run: Run, result: Result, outcome: Outcome, code: string | null) =>
  commitEvent(db, run, result, outcome, code, true);
