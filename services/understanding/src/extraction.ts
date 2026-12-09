// ABOUTME: Извлекает текст из проверенных Артефактов и делегирует аудио Транскрибации.
// ABOUTME: Обрабатывает только разрешённые представления без внешних адресов и fallback моделей.
import { spawn } from 'node:child_process';
import { serviceDataScope } from '../../auth/contracts/service-data-scope.mjs';
import type { Config } from './config.js';
import { Fault, json, saneText, sha, stableId, uuid, type Attachment, type Input, type Representation } from './contract.js';
import type { ModelPolicy } from './store.js';

export interface Artifact { id: string; digest: string; bytes: number; mimeType: string; url: string }

export async function artifactMetadata(config: Config, request: (subject: string, input: unknown) => Promise<unknown>,
  ownerId: string, attachment: Attachment): Promise<Artifact> {
  const value = await request('brai.artifacts.v1.get', { artifactId: attachment.artifactId });
  const expectedUrl = config.artifactsOrigin + '/files/' + attachment.artifactId;
  if (!json(value) || value.artifactId !== attachment.artifactId || value.ownerId !== ownerId) throw new Fault('ARTIFACT_UNAVAILABLE', 404);
  if (value.status !== 'ready' || value.deletedAt || value.internalUrl !== expectedUrl) throw new Fault('ARTIFACT_UNAVAILABLE', 409);
  if (typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256) ||
      typeof value.sizeBytes !== 'number' || !Number.isSafeInteger(value.sizeBytes) || value.sizeBytes < 0 ||
      typeof value.mimeType !== 'string') throw new Fault('INVALID_ARTIFACT_METADATA', 502);
  return { id: attachment.artifactId, digest: value.sha256, bytes: value.sizeBytes, mimeType: value.mimeType.toLowerCase().split(';', 1)[0].trim(), url: expectedUrl };
}

/** Считывает ограниченный поток и всегда отдаёт управление владельцу соединения. */
export async function bounded(response: Response, maximum: number): Promise<Buffer> {
  if (!response.body) throw new Fault('EMPTY_DEPENDENCY_RESPONSE', 502);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maximum) throw new Fault('REPRESENTATION_TOO_LARGE', 413);
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function artifactBytes(config: Config, artifact: Artifact, signal: AbortSignal): Promise<Buffer> {
  if (artifact.bytes > config.maxFileBytes) throw new Fault('ARTIFACT_TOO_LARGE', 413);
  try {
    const response = await fetch(artifact.url, { redirect: 'error', signal: AbortSignal.any([signal,
      AbortSignal.timeout(config.requestTimeoutMs)]) });
    if (!response.ok) throw new Fault('ARTIFACT_READ_UNAVAILABLE', response.status, response.status >= 500);
    const contents = await bounded(response, artifact.bytes);
    if (contents.length !== artifact.bytes || sha(contents) !== artifact.digest) throw new Fault('ARTIFACT_INTEGRITY_ERROR', 409);
    return contents;
  } catch (error) {
    if (error instanceof Fault) throw error;
    throw new Fault('ARTIFACT_READ_UNAVAILABLE', 503, true);
  }
}

/** Запускает фиксированную команду в изоляции и читает только ограниченный stdout. */
function tool(command: string[], input: Buffer, maximum: number, signal: AbortSignal): Promise<Buffer> {
  const args = ['--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr', '--symlink', 'usr/lib', '/lib',
    '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--chdir', '/tmp',
    '--clearenv', '--setenv', 'LC_ALL', 'C.UTF-8', '--setenv', 'OMP_THREAD_LIMIT', '1', '--', ...command];
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/bwrap', args, { signal, killSignal: 'SIGKILL', stdio: ['pipe', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    let spawnFailed = false;
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maximum) { tooLarge = true; child.kill('SIGKILL'); }
      else if (!tooLarge) chunks.push(chunk);
    });
    child.on('error', () => { spawnFailed = true; });
    child.on('close', code => {
      if (signal.aborted) { reject(signal.reason); return; }
      if (tooLarge) { reject(new Fault('REPRESENTATION_TOO_LARGE', 413)); return; }
      if (spawnFailed) { reject(new Fault('EXTRACTOR_UNAVAILABLE', 503)); return; }
      if (code !== 0) { reject(new Fault('EXTRACTION_FAILED', 422)); return; }
      resolve(Buffer.concat(chunks, size));
    });
    child.stdin.end(input);
  });
}

function decodeText(bytes: Buffer, encodingError = 'INVALID_EXTRACTED_TEXT'): string {
  let value: string;
  try { value = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new Fault(encodingError, 422); }
  if (!saneText(value)) throw new Fault('INVALID_EXTRACTED_TEXT', 422);
  return value;
}

function asText(value: string): string {
  if (!saneText(value) || !value.trim()) throw new Fault('NO_READABLE_TEXT', 422);
  return value;
}

function pngIsStatic(bytes: Buffer): boolean {
  const signature = Buffer.from('89504e470d0a1a0a', 'hex');
  if (!bytes.subarray(0, signature.length).equals(signature)) return false;
  for (let offset = signature.length; offset + 12 <= bytes.length;) {
    const name = bytes.toString('ascii', offset + 4, offset + 8);
    offset += 12 + bytes.readUInt32BE(offset);
    if (name === 'acTL') return false;
    if (name === 'IEND') return offset === bytes.length;
  }
  return false;
}

function webpIsStatic(bytes: Buffer): boolean {
  if (bytes.length < 12 || bytes.toString('ascii', 0, 4) !== 'RIFF' ||
      bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) !== bytes.length - 8) return false;
  let offset = 12;
  while (offset + 8 <= bytes.length) {
    const name = bytes.toString('ascii', offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    if (name === 'ANIM' || name === 'ANMF' || (name === 'VP8X' && (bytes[offset + 8] & 2))) return false;
    offset += 8 + size + size % 2;
  }
  return offset === bytes.length;
}

function staticRaster(type: string, bytes: Buffer): boolean {
  if (type === 'image/png') return pngIsStatic(bytes);
  if (type === 'image/webp') return webpIsStatic(bytes);
  return bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'));
}

async function ocrText(bytes: Buffer, maximum: number, signal: AbortSignal): Promise<string> {
  return decodeText(await tool(['/usr/bin/tesseract', 'stdin', 'stdout', '-l', 'rus+eng'], bytes, maximum, signal));
}

// AIDEV-NOTE: Poppler writes P5 with Maxval 255. Only a completely white raster counts as a blank page.
function blankPage(bitmap: Buffer): boolean {
  const dimensionsEnd = bitmap.indexOf(10, 3);
  const headerEnd = dimensionsEnd < 0 ? -1 : bitmap.indexOf(10, dimensionsEnd + 1);
  const header = headerEnd < 0 ? '' : bitmap.toString('ascii', 0, headerEnd + 1);
  const match = /^P5\n([1-9][0-9]*) ([1-9][0-9]*)\n255\n$/.exec(header);
  if (!match || Number(match[1]) * Number(match[2]) !== bitmap.length - headerEnd - 1) {
    throw new Fault('PDF_RASTER_INVALID', 422);
  }
  return bitmap.subarray(headerEnd + 1).every(pixel => pixel === 255);
}

async function pdfText(bytes: Buffer, config: Config, ocr: boolean, signal: AbortSignal): Promise<{ text: string; usedOcr: boolean }> {
  if (bytes.toString('ascii', 0, 5) !== '%PDF-') throw new Fault('ARTIFACT_FORMAT_MISMATCH', 422);
  const native = decodeText(await tool(['/usr/bin/pdftotext', '-enc', 'UTF-8', '-', '-'], bytes, config.maxResultBytes, signal));
  const pages = native.split('\f');
  if (pages.at(-1) === '') pages.pop();
  let usedOcr = false;
  let total = 0;
  for (let index = 0; index < pages.length; index++) {
    signal.throwIfAborted();
    if (!pages[index].trim()) {
      const page = String(index + 1);
      const bitmap = await tool(['/usr/bin/pdftoppm', '-f', page, '-l', page, '-gray', '-singlefile', '-'],
        bytes, config.maxFileBytes, signal);
      if (!blankPage(bitmap)) {
        if (!ocr) throw new Fault('PDF_OCR_REQUIRED', 422);
        pages[index] = await ocrText(bitmap, config.maxResultBytes, signal);
        if (!pages[index].trim()) throw new Fault('PDF_PAGE_UNREADABLE', 422);
        usedOcr = true;
      }
    }
    total += Buffer.byteLength(pages[index]) + 1;
    if (total > config.maxResultBytes) throw new Fault('REPRESENTATION_TOO_LARGE', 413);
  }
  return { text: pages.join('\f') + (pages.length ? '\f' : ''), usedOcr };
}

/** Извлекает текст, сохраняя исходный hash и способ обработки в представлении. */
export async function extractFile(config: Config, policy: ModelPolicy, artifact: Artifact, signal: AbortSignal): Promise<Representation> {
  const type = artifact.mimeType.split(';', 1)[0].trim();
  const pdf = type === 'application/pdf' && policy.pdf;
  const image = (type === 'image/jpeg' || type === 'image/png' || type === 'image/webp') && policy.ocr;
  if (type.startsWith('video/')) throw new Fault('VIDEO_TRANSCRIPTION_UNAVAILABLE', 422);
  if (type !== 'text/plain' && !pdf && !image) throw new Fault('UNSUPPORTED_PRESENTATION', 422);
  const timeout = AbortSignal.timeout(config.requestTimeoutMs);
  const deadline = AbortSignal.any([signal, timeout]);
  let text: string;
  let kind: Representation['kind'] = 'extracted_text';
  let handler = 'utf8-v1';
  try {
    const bytes = await artifactBytes(config, artifact, deadline);
    if (pdf) {
      const extracted = await pdfText(bytes, config, policy.ocr, deadline);
      text = extracted.text;
      if (extracted.usedOcr) kind = 'ocr';
      handler = extracted.usedOcr ? 'poppler+tesseract/rus+eng-v1' : 'poppler/pdftotext-v1';
    } else if (image) {
      if (!staticRaster(type, bytes)) throw new Fault('ARTIFACT_FORMAT_UNSUPPORTED', 422);
      text = await ocrText(bytes, config.maxResultBytes, deadline);
      kind = 'ocr';
      handler = 'tesseract/rus+eng-v1';
    } else {
      text = decodeText(bytes, 'INVALID_UTF8_DOCUMENT');
    }
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) throw new Fault('EXTRACTION_TIMEOUT', 504);
    throw error;
  }
  return { kind, text: asText(text), artifactId: artifact.id, sha256: artifact.digest, handler, model: null };
}

export async function transcribe(config: Config, input: Input, receiptRef: string,
  artifact: Artifact, signal: AbortSignal, savedRequestId: string | undefined,
  saveRequestId: (id: string) => Promise<void>): Promise<Representation> {
  const setup = config.transcription;
  if (!setup || !input.profileId) throw new Fault('TRANSCRIPTION_PROFILE_UNAVAILABLE', 422);
  const principal = { scopeType: 'user', scopeId: serviceDataScope(input.profileId),
    ownerId: input.ownerId, permissions: ['transcription:use'] };
  async function call(method: string, params: object) {
    try {
      const response = await fetch(setup!.origin + '/internal/identity/transcription', { method: 'POST', redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(config.requestTimeoutMs)]),
        headers: { Authorization: 'Bearer ' + setup!.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ method, params, principal }) });
      const obj: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await bounded(response, config.maxResultBytes)));
      if (!response.ok) throw new Fault(response.status === 401 || response.status === 403
        ? 'TRANSCRIPTION_SCOPE_REJECTED' : 'TRANSCRIPTION_REQUEST_REJECTED', response.status, response.status >= 500 || response.status === 429);
      if (!json(obj)) throw new Fault('TRANSCRIPTION_PROTOCOL', 502);
      return obj;
    } catch (error) {
      if (error instanceof Fault) throw error;
      throw new Fault('TRANSCRIPTION_UNAVAILABLE', 503, true);
    }
  }
  const key = stableId(['understanding/transcript', receiptRef, artifact.id, artifact.digest]);
  const reply = savedRequestId ? await call('request.get', { requestId: savedRequestId })
    : await call('request.submit', { clientIdempotencyKey: key, audioArtifactId: artifact.id,
      requestedModel: null, deadlineAt: null });
  if (!json(reply.request) || !uuid(reply.request.requestId) ||
      (savedRequestId && savedRequestId !== reply.request.requestId)) throw new Fault('TRANSCRIPTION_PROTOCOL', 502);
  const id = reply.request.requestId;
  if (!savedRequestId) await saveRequestId(id);
  const latest = reply.request;
  // AIDEV-NOTE: Не удерживаем исполнителя во время распознавания. Та же операция продолжает чтение.
  if (latest.taskState === 'accepted' || latest.taskState === 'dispatching' || latest.taskState === 'running') {
    throw new Fault('TRANSCRIPTION_PENDING', 503, true);
  }
  if (latest.taskState === 'outcome_unknown') throw new Fault('TRANSCRIPTION_OUTCOME_UNKNOWN', 409);
  if (latest.taskState !== 'succeeded') {
    const reason = latest.errorCode;
    const code = typeof reason === 'string' && /^[A-Z0-9_]{1,44}$/.test(reason)
      ? 'TRANSCRIPTION_' + reason : 'TRANSCRIPTION_FAILED';
    throw new Fault(code, 422);
  }
  if (latest.resultState === 'lost' || latest.resultState === 'expired') throw new Fault('TRANSCRIPTION_RESULT_UNAVAILABLE', 409);
  const body = await call('result.get', { requestId: id });
  if (body.state === 'not_ready' || body.state === 'delivery_unknown') throw new Fault('TRANSCRIPTION_PENDING', 503, true);
  if (body.state !== 'available' || !json(body.result) || body.result.requestId !== id ||
      !saneText(body.result.text) || !json(body.result.actualModel)) throw new Fault('TRANSCRIPTION_RESULT_UNAVAILABLE', 409);
  const model = body.result.actualModel;
  if (![model.modelId, model.revision, model.profileId].every(value => typeof value === 'string' && /^[A-Za-z0-9:/._@+-]+$/.test(value))) {
    throw new Fault('TRANSCRIPTION_PROTOCOL', 502);
  }
  return { kind: 'transcript', text: asText(body.result.text), artifactId: artifact.id,
    sha256: artifact.digest, downstreamId: id, handler: 'transcription/local-ai',
    model: [model.modelId, model.revision, model.profileId].join('@') };
}
