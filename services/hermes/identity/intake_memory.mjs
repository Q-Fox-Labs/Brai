// ABOUTME: Принимает задания Приёма и публикует подтверждённый результат памяти через JetStream.
// ABOUTME: Локальный журнал содержит ссылки и квитанции, а само понимание сохраняется только в MemOS.
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import { request as httpRequest } from 'node:http';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

export const subject = 'brai.hermes.v1.intake.memory';
export const statusSubject = subject + '.status';
const callbackStream = 'BRAI_INTAKE_INGRESS_V1';
const callbackStreamInfo = '$JS.API.STREAM.INFO.' + callbackStream;
const understandingSubject = 'brai.understanding.v1.result.get';
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value);
const sourceName = /^[a-z][a-z0-9_]{0,63}$/;
const jobName = /^[0-9a-f]{64}\.json$/;
const brokerTimeout = 15_000; // Тот же бюджет запроса соседнего порта, что у Приёма.
const gatewayTimeout = 125_000; // Соответствует закрытому HTTP listener памяти.
const retryInterval = 2_000; // Штатный интервал восстановления постоянных заданий Hermes.
const decode = new TextDecoder('utf-8', { fatal: true });

class Fault extends Error {
  constructor(code, retryable = false) {
    super(code);
    this.code = code;
    this.retryable = retryable;
  }
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => typeof value === 'string' && !!value.trim() && !value.includes('\0');
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (object(value)) {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const same = (left, right) => canonical(left) === canonical(right);
const encode = value => Buffer.from(JSON.stringify(value));

function validScope(scope) {
  return object(scope) && text(scope.userId) && uuid(scope.profileId) && text(scope.authorTelegramId)
    && /^[1-9][0-9]*$/.test(scope.authorTelegramId) && Number.isSafeInteger(scope.generation)
    && scope.generation >= 0 && ['creator', 'admin', 'user', 'guest'].includes(scope.role);
}

export function usableCallbackStream(value, subject) {
  const config = value?.config;
  return !value?.error && config?.name === callbackStream && config.storage === 'file'
    && config.retention === 'workqueue' && config.sealed !== true && !config.mirror
    && Array.isArray(config.subjects)
    && config.subjects.some(item => item === subject || (item === 'brai.intake.v1.ingress.*'
      && /^brai\.intake\.v1\.ingress\.[a-z][a-z0-9_]{0,63}$/.test(subject)));
}

function admit(input) {
  if (!object(input) || !uuid(input.packetId) || !text(input.ownerId) || !text(input.operationId)) {
    throw new Fault('INVALID_MEMORY_JOB');
  }
  const { ownerId, operationId, packetId, scenario, provenance, event, priorResults, inboxRef } = input;
  if (!operationId.startsWith(packetId + '/memory/') || !/^(0|[1-9][0-9]*)$/.test(operationId.slice(packetId.length + 8))
      || operationId.length > 255 || !object(event) || !object(event.data) || !object(provenance)) {
    throw new Fault('INVALID_MEMORY_JOB');
  }
  const direction = scenario === 'incoming.v1' ? 'incoming' : scenario === 'outgoing.v1' ? 'outgoing' : null;
  const { materialId, revision, sourceRef } = event.data;
  const scope = sourceRef?.auth;
  if (!direction || event.version !== 1 || event.type !== 'message.' + direction
      || !text(event.eventId) || !text(event.correlationId)
      || !text(materialId) || materialId.length > 255 || !Number.isInteger(revision) || revision < 1 || revision > 2147483647
      || !same(provenance, { packetId, materialId, revision, inputHash: digest(event) })
      || !validScope(scope) || scope.userId !== ownerId || (event.ownerId !== undefined && event.ownerId !== ownerId)
      || !object(inboxRef) || !text(inboxRef.messageId) || !Array.isArray(priorResults) || priorResults.length !== 1) {
    throw new Fault('INVALID_MEMORY_JOB');
  }
  const prior = priorResults[0];
  if (!object(prior) || prior.kind !== 'understand' || !object(prior.result) || !same(prior.result.provenance, provenance)
      || !text(prior.result.resultRef) || prior.result.resultRef.length > 255) {
    throw new Fault('INVALID_UNDERSTANDING_REFERENCE');
  }
  const { userId, profileId, role, generation, authorTelegramId } = scope;
  return { operationId, ownerId, direction, provenance, scope: { userId, profileId, role, generation, authorTelegramId },
    understandingRef: prior.result.resultRef, inboxRef: inboxRef.messageId, correlationId: event.correlationId,
    causationId: event.eventId };
}

function syncDirectory(path) {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function put(path, value) {
  const temporary = join(dirname(path), '.pending-' + randomUUID());
  try {
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, encode(value));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    fs.renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally { fs.rmSync(temporary, { force: true }); }
}

function get(path) {
  try { return JSON.parse(fs.readFileSync(path, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

function protectedPath(path, kind) {
  if (!text(path) || !isAbsolute(path) || resolve(path) !== path) throw new Error('INVALID_MEMORY_CONFIGURATION');
  for (let entry = path; ; entry = dirname(entry)) {
    const info = fs.lstatSync(entry);
    const parent = entry !== path;
    const directory = parent || kind === 'directory';
    const type = directory ? info.isDirectory() : kind === 'socket' ? info.isSocket() : info.isFile();
    if (!type || info.uid !== 0 || info.mode & (parent ? 0o022 : 0o077) || (!directory && info.nlink !== 1)) {
      throw new Error('UNPROTECTED_MEMORY_CONFIGURATION');
    }
    if (entry === '/') return path;
  }
}

export class Worker {
  constructor(config, ports) {
    this.config = config;
    this.ports = ports;
    this.pending = join(config.stateDirectory, 'pending');
    this.done = join(config.stateDirectory, 'done');
    for (const path of [this.pending, this.done]) {
      try { fs.mkdirSync(path, { mode: 0o700 }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
    }
    syncDirectory(config.stateDirectory);
  }

  submit(input) {
    const job = admit(input);
    if (!this.config.trustedOwner && job.ownerId !== this.config.ownerId) throw new Fault('MEMORY_OWNER_DENIED');
    const key = digest(job.operationId);
    const filename = key + '.json';
    const path = join(this.pending, filename);
    const existing = get(join(this.done, filename)) ?? get(path);
    if (existing && !same(existing.job, job)) throw new Fault('MEMORY_JOB_CONFLICT');
    if (!existing) put(path, { job });
    return { accepted: true, ownerId: job.ownerId, operationId: job.operationId,
      provenance: job.provenance, receiptRef: 'hermes-memory-job:' + key };
  }

  journalReady() {
    try {
      for (const path of [this.config.stateDirectory, this.pending, this.done]) {
        const info = fs.lstatSync(path);
        if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) return false;
        fs.accessSync(path, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  }

  async status(input) {
    if (!object(input) || Object.keys(input).some(key => key !== 'scope')
        || (Object.hasOwn(input, 'scope') && (!validScope(input.scope)
          || Object.keys(input.scope).length !== 5
          || !this.config.trustedOwner && input.scope.userId !== this.config.ownerId))) {
      throw new Fault('INVALID_MEMORY_STATUS_REQUEST');
    }
    const scopeRequested = Object.hasOwn(input, 'scope');
    const [stream, gateway] = await Promise.allSettled([
      this.ports.jetstreamStatus(), this.ports.gatewayStatus(input),
    ]);
    const health = gateway.status === 'fulfilled' && gateway.value;
    const journal = this.journalReady();
    const gatewayJournal = health?.gatewayJournal === true;
    const jetstream = stream.status === 'fulfilled' && stream.value === true;
    const memos = health?.memos === true;
    const ownerWriteAdmission = scopeRequested ? health?.ownerWriteAdmission === true : null;
    return { ready: journal && gatewayJournal && jetstream && memos && ownerWriteAdmission !== false,
      journal, gatewayJournal, jetstream, memos, ownerWriteAdmission };
  }

  event(job, outcome, result) {
    const event = {
      version: 1,
      source: this.config.resultSource,
      eventId: digest([this.config.resultSource, job.operationId, outcome]),
      type: 'operation.result',
      occurredAt: new Date().toISOString(),
      correlationId: job.correlationId,
      causationId: job.causationId,
      data: { packetId: job.provenance.packetId, operationId: job.operationId, outcome, result },
    };
    if (this.config.trustedOwner) event.ownerId = job.ownerId;
    return event;
  }

  async outcome(job) {
    const understood = await this.ports.understanding(job.ownerId, job.understandingRef);
    if (!object(understood) || understood.resultRef !== job.understandingRef
        || !same(understood.provenance, job.provenance) || understood.source?.direction !== job.direction
        || understood.source?.inboxRef !== job.inboxRef) {
      throw new Fault('UNDERSTANDING_READBACK_MISMATCH');
    }
    const result = await this.ports.memory({ scope: job.scope, understanding: understood });
    if (!object(result) || Object.keys(result).length !== 3 || !text(result.resultRef)
        || !/^memos:[A-Za-z0-9._:-]{1,128}$/.test(result.resultRef)
        || !same(result.provenance, job.provenance) || result.understandingRef !== job.understandingRef) {
      throw new Fault('MEMORY_READBACK_MISMATCH', true);
    }
    return result;
  }

  async process(path) {
    const state = get(path);
    if (!state) return;
    const { job } = state;
    if (!state.final) {
      if (state.unknown && !state.unknownPublished) {
        await this.ports.publish(state.unknown);
        state.unknownPublished = true;
        put(path, state);
      }
      try {
        state.final = this.event(job, 'succeeded', await this.outcome(job));
      } catch (error) {
        if (!(error instanceof Fault) || error.retryable) {
          if (!state.unknown) {
            state.unknown = this.event(job, 'unknown', { code: 'MEMORY_UNCONFIRMED' });
            put(path, state);
          }
          if (!state.unknownPublished) {
            await this.ports.publish(state.unknown);
            state.unknownPublished = true;
            put(path, state);
          }
          return;
        }
        state.final = this.event(job, 'failed', { code: error.code });
      }
      put(path, state);
    }
    await this.ports.publish(state.final);
    fs.renameSync(path, join(this.done, digest(job.operationId) + '.json'));
    syncDirectory(this.done);
    syncDirectory(this.pending);
  }

  async sweep(onError = () => {}) {
    for (const name of fs.readdirSync(this.pending).filter(name => jobName.test(name))) {
      try { await this.process(join(this.pending, name)); }
      catch { onError(); }
    }
  }
}

function gateway(socketPath, path, value, timeout = gatewayTimeout) {
  return new Promise((resolve, reject) => {
    const data = encode(value);
    const request = httpRequest({ socketPath, path, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': data.length } }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        try {
          const result = JSON.parse(decode.decode(Buffer.concat(chunks)));
          if (response.statusCode === 200) return resolve(result);
          const rejected = ['INTAKE_MEMORY_SCOPE_DENIED', 'INTAKE_MEMORY_INVALID', 'INTAKE_MEMORY_BINDING_CONFLICT',
            'INTAKE_MEMORY_READBACK_CONFLICT'];
          if (response.statusCode === 403 && rejected.includes(result.error)) {
            throw new Fault(result.error);
          }
          throw new Fault('MEMORY_GATEWAY_UNAVAILABLE', true);
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
    request.setTimeout(timeout, () => request.destroy(new Error('MEMORY_GATEWAY_UNAVAILABLE')));
    request.end(data);
  });
}

function configuration() {
  const config = get(protectedPath(process.env.HERMES_INTAKE_MEMORY_CONFIG, 'file'));
  if (!object(config) || !object(config.nats) || !Array.isArray(config.nats.servers)
      || !config.nats.servers.length || !config.nats.servers.every(text)
      || !text(config.resultSource) || !sourceName.test(config.resultSource) || typeof config.trustedOwner !== 'boolean'
      || (config.trustedOwner ? config.ownerId !== undefined : !text(config.ownerId))
      || Boolean(config.nats.optionsFile) === Boolean(config.nats.credsFile)) {
    throw new Error('INVALID_MEMORY_CONFIGURATION');
  }
  protectedPath(config.stateDirectory, 'directory');
  protectedPath(config.gatewaySocket, 'socket');
  return config;
}

async function main() {
  const config = configuration();
  const { connect, credsAuthenticator, headers } = await import('nats');
  let options;
  if (config.nats.optionsFile) {
    const supplied = get(protectedPath(config.nats.optionsFile, 'file'));
    if (!object(supplied) || Object.keys(supplied).some(key => !['user', 'pass', 'inboxPrefix'].includes(key))
        || !text(supplied.user) || !text(supplied.pass) || !text(supplied.inboxPrefix)
        || !/^_INBOX\.[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/.test(supplied.inboxPrefix)) {
      throw new Error('INVALID_MEMORY_NATS_CONFIGURATION');
    }
    options = supplied;
  } else {
    const credentials = fs.readFileSync(protectedPath(config.nats.credsFile, 'file'));
    options = { authenticator: credsAuthenticator(credentials), inboxPrefix: '_INBOX.brai_hermes_intake_memory' };
  }
  const nc = await connect({ servers: config.nats.servers, ...options });
  const js = nc.jetstream();
  const callbackSubject = 'brai.intake.v1.ingress.' + config.resultSource;
  const worker = new Worker(config, {
    async understanding(ownerId, resultRef) {
      const reply = await nc.request(understandingSubject, encode({ ownerId, resultRef }), { timeout: brokerTimeout });
      const status = Number(reply.headers?.get('Nats-Service-Error-Code'));
      if (status === 404) throw new Fault('UNDERSTANDING_NOT_FOUND');
      if (status >= 400) throw new Fault('UNDERSTANDING_UNAVAILABLE', true);
      const value = JSON.parse(decode.decode(reply.data));
      if (value?.error) throw new Fault('UNDERSTANDING_UNAVAILABLE', true);
      return value;
    },
    memory: value => gateway(config.gatewaySocket, '/admin/intake/commit', value),
    gatewayStatus: value => gateway(config.gatewaySocket, '/admin/intake/status', value, brokerTimeout),
    async jetstreamStatus() {
      // STREAM.INFO проверяет рабочий JetStream и маршрут callback без пробной публикации.
      const reply = await nc.request(callbackStreamInfo, encode({}), { timeout: brokerTimeout });
      return usableCallbackStream(JSON.parse(decode.decode(reply.data)), callbackSubject);
    },
    publish: event => js.publish(callbackSubject, encode(event), { msgID: config.resultSource + '/' + event.eventId }),
  });
  const jobs = nc.subscribe(subject);
  const status = nc.subscribe(statusSubject);
  const abort = new AbortController();
  function stop() {
    jobs.unsubscribe();
    status.unsubscribe();
    abort.abort();
  }
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const recovery = (async () => {
    while (!abort.signal.aborted) {
      await worker.sweep(() => process.stderr.write('INTAKE_MEMORY_CALLBACK_WAITING\n'));
      try { await delay(retryInterval, undefined, { signal: abort.signal }); }
      catch (error) { if (error.name !== 'AbortError') throw error; }
    }
  })();
  async function serve(subscription, dispatch, invalidCode) {
    for await (const message of subscription) {
      try {
        const input = message.data.length ? JSON.parse(decode.decode(message.data)) : {};
        message.respond(encode(await dispatch(input)));
      } catch (error) {
        const hdr = headers();
        const invalid = error instanceof Fault || error instanceof SyntaxError || error instanceof RangeError;
        hdr.set('Nats-Service-Error-Code', invalid ? '400' : '503');
        const code = error instanceof Fault ? error.code : invalid ? invalidCode : 'MEMORY_UNAVAILABLE';
        hdr.set('Nats-Service-Error', code);
        message.respond(encode({ error: code }), { headers: hdr });
      }
    }
  }
  try {
    await Promise.all([
      serve(jobs, input => worker.submit(input), 'INVALID_MEMORY_JOB'),
      serve(status, input => worker.status(input), 'INVALID_MEMORY_STATUS_REQUEST'),
    ]);
  } finally {
    stop();
    try { await recovery; } finally { await nc.drain(); }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(() => {
    process.stderr.write('INTAKE_MEMORY_SERVICE_UNAVAILABLE\n');
    process.exitCode = 1;
  });
}
