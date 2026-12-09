// ABOUTME: Ведёт этапы распознавания, долговечную фиксацию и JetStream-доставку результата.
// ABOUTME: Повтор публикации не повторяет вычисление и использует прежний event ID.
import type { Pool, PoolClient } from 'pg';
import { setTimeout as sleep } from 'node:timers/promises';
import { Fault, profileAllowsExternalModel, type Attachment, type Coverage, type Input, type Representation, type Result } from './contract.js';
import { artifactMetadata, extractFile, transcribe, type Artifact } from './extraction.js';
import { describeImage, isVisionImage } from './media-vision.js';
import { summarize } from './summary.js';
import { deferPublication, deferRun, fileRepresentation, finish, markPublished, nextPublication, nextRun,
  rememberAudioRequest, saveFile, saveReady, work, type Lane, type ModelPolicy, type Run } from './store.js';
import type { Config } from './config.js';

export type Request = (subject: string, input: unknown) => Promise<unknown>;
export type Publish = (event: object, ownerId: string) => Promise<void>;

/** Готовит файл указанным владельцем и использует внешнюю модель только для допущенной роли. */
export function representDocument(cfg: Config, policy: ModelPolicy, input: Input, item: Attachment, artifact: Artifact,
  request: Request, signal: AbortSignal): Promise<Representation> {
  if (policy.vision && isVisionImage(artifact.mimeType) && profileAllowsExternalModel(input)) {
    return describeImage(input, { ...item, mimeType: artifact.mimeType }, artifact.digest, request);
  }
  return extractFile(cfg, policy, artifact, signal);
}

// AIDEV-NOTE: Входящие режимы файлов не выбирают провайдера и не повышают полномочия.
async function prepare(db: PoolClient, cfg: Config, run: Run, request: Request, signal: AbortSignal) {
  const { input, model_policy: policy } = run;
  const representations: Representation[] = [];
  const coverage: Coverage[] = [];
  let pending: Fault | undefined;
  if (input.text?.trim()) representations.push({ kind: 'original', text: input.text, artifactId: null, handler: 'inbox', model: null });
  for (const item of input.attachments) {
    signal.throwIfAborted();
    if (item.caption?.trim()) representations.push({ kind: 'caption', text: item.caption, artifactId: item.artifactId, position: item.position, handler: 'inbox', model: null });
    try {
      let rep = await fileRepresentation(db, run, item.artifactId);
      if (!rep) {
        const artifact = await artifactMetadata(cfg, request, input.ownerId, item);
        if (policy.transcription && artifact.mimeType.startsWith('audio/')) {
          rep = await transcribe(cfg, input, run.result_ref, artifact, signal, run.checkpoint.audioRequests?.[artifact.id],
            id => rememberAudioRequest(db, run, artifact.id, id));
        } else {
          rep = await representDocument(cfg, policy, input, item, artifact, request, signal);
        }
        if (Buffer.byteLength(JSON.stringify(rep)) > cfg.maxResultBytes) throw new Fault('REPRESENTATION_TOO_LARGE', 413);
        await saveFile(db, run, item.artifactId, rep);
      }
      representations.push({ ...rep, position: item.position });
      coverage.push({ artifactId: item.artifactId, position: item.position, status: 'covered', code: null });
    } catch (error) {
      if (!(error instanceof Fault)) throw error;
      if (error.wait) { pending ??= error; continue; }
      coverage.push({ artifactId: item.artifactId, position: item.position, status: 'unavailable', code: error.code });
    }
  }
  if (pending) throw pending;
  const version = Number(input.operationId.split('/').at(-1)) * 2 + 1;
  const result: Result = { resultRef: run.result_ref, version, provenance: input.provenance,
    agentReady: representations.length > 0 && coverage.every(item => item.status === 'covered'),
    representations, coverage, summary: null, summaryFailure: null,
    source: { inboxRef: input.inboxRef, direction: input.direction } };
  if (Buffer.byteLength(JSON.stringify(result)) > cfg.maxResultBytes) {
    // AIDEV-NOTE: Полные данные в checkpoints сохраняются, публичный результат не усекается.
    await finish(db, run, { ...result, representations: [], agentReady: false, summaryFailure: 'RESULT_TOO_LARGE' }, 'failed', 'RESULT_TOO_LARGE');
    return;
  }
  if (!result.agentReady) {
    const code = coverage.some(item => item.code?.endsWith('_OUTCOME_UNKNOWN')) ? 'MEDIA_OUTCOME_UNKNOWN' :
      coverage.some(item => item.status === 'unavailable') ? 'MEDIA_NOT_UNDERSTOOD' : 'NO_READABLE_MATERIAL';
    await finish(db, run, result, code === 'MEDIA_OUTCOME_UNKNOWN' ? 'unknown' : 'failed', code);
    return;
  }
  const notify = input.attachments.length > 0 && input.direction === 'incoming' && input.workflowVersion === 2;
  await saveReady(db, run, result, notify);
}

async function completeAnalysis(db: PoolClient, cfg: Config, run: Run, request: Request) {
  const prepared = run.ready_result!;
  const result = { ...prepared, version: prepared.version + 1 };
  try {
    result.summary = await summarize(run.input, result.representations, request);
    if (Buffer.byteLength(JSON.stringify(result)) > cfg.maxResultBytes) {
      result.summary = null;
      result.summaryFailure = 'RESULT_TOO_LARGE';
    }
  } catch (error) {
    if (!(error instanceof Fault) || error.wait) throw error;
    result.summaryFailure = error.code;
  }
  await finish(db, run, result, 'succeeded', null);
}

/** Обрабатывает независимые очереди, чтобы саммари не блокировало представления и доставку. */
export async function runWorker(pool: Pool, cfg: Config, request: Request, publish: Publish, signal: AbortSignal) {
  const loop = async (lane: Lane, task: (db: PoolClient) => Promise<boolean>) => {
    while (!signal.aborted) {
      let busy = false;
      try { busy = (await work(pool, lane, task)) ?? false; }
      catch { if (!signal.aborted) console.error('UNDERSTANDING_WORK_UNAVAILABLE', lane); }
      if (!busy && !signal.aborted) await sleep(cfg.pollMs, undefined, { signal }).catch(() => {});
    }
  };
  const process = (lane: 'prepare' | 'summary') => loop(lane, async db => {
    const job = await nextRun(db, lane);
    if (!job) return false;
    try {
      if (lane === 'prepare') await prepare(db, cfg, job, request, signal);
      else await completeAnalysis(db, cfg, job, request);
    } catch (error) {
      if (!(error instanceof Fault) || !error.wait) throw error;
      await deferRun(db, job, cfg.pollMs, error.code);
    }
    return true;
  });
  await Promise.all([process('prepare'), process('summary'), loop('publish', async db => {
    const item = await nextPublication(db);
    if (!item) return false;
    try { await publish(item.event, item.owner_id); }
    catch { await deferPublication(db, item, cfg.pollMs); return true; }
    await markPublished(db, item);
    return true;
  })]);
}
