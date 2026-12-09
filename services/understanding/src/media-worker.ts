// ABOUTME: Принимает один фиксированный запрос PDF/OCR на отдельном Unix-сокете.
// ABOUTME: Процесс не загружает настройки сервиса, сетевые клиенты и данные каталогов Brai.
import { createConnection, createServer, type Socket } from 'node:net';
import { lstat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MediaError, mediaOperation, mediaStatus, parseRequest, parserCommand, readFrame, requestHeaderBytes,
  responseHeader, runParserCommand, type RequestHeader, type Status } from './media-protocol.js';

interface Limits { maxFile: number; maxResult: number; timeout: number }

async function available(limits: Limits, signal: AbortSignal): Promise<number> {
  const run = (...command: string[]) => runParserCommand(command, Buffer.alloc(0), limits.maxResult,
    AbortSignal.any([signal, AbortSignal.timeout(limits.timeout)]));
  const [pdf, ocr] = await Promise.allSettled([
    Promise.all([run('/usr/bin/pdftotext', '-v'), run('/usr/bin/pdftoppm', '-v')]),
    run('/usr/bin/tesseract', '--list-langs'),
  ]);
  const langs = ocr.status === 'fulfilled' ? ocr.value.toString('utf8').split(/\r?\n/) : [];
  return Number(pdf.status === 'fulfilled') | (Number(langs.includes('rus') && langs.includes('eng')) << 1);
}

async function send(socket: Socket, status: Status, output: Buffer = Buffer.alloc(0)) {
  if (socket.destroyed) return;
  await new Promise<void>(resolve => {
    socket.once('close', resolve);
    socket.write(responseHeader(status, output.length));
    socket.end(output);
  });
}

/** Удаляет только собственный оставшийся Unix-сокет, если при подключении никто не ответил. */
async function clearStale(path: string, timeout: number) {
  const directory = await lstat(dirname(path));
  if (!directory.isDirectory() || directory.uid !== process.getuid?.() || (directory.mode & 0o022)) {
    throw Error('UNPROTECTED_MEDIA_SOCKET_DIRECTORY');
  }
  const old = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!old) return;
  if (!old.isSocket() || old.uid !== process.getuid?.()) throw Error('INVALID_EXISTING_MEDIA_SOCKET');
  await new Promise<void>((resolve, reject) => {
    const probe = createConnection({ path });
    probe.on('error', (error: NodeJS.ErrnoException) => error.code === 'ECONNREFUSED' ? resolve() : reject(error));
    probe.on('connect', () => { probe.destroy(); reject(Error('MEDIA_PARSER_ALREADY_ACTIVE')); });
    probe.setTimeout(timeout, () => { probe.destroy(); reject(Error('MEDIA_SOCKET_UNVERIFIED')); });
  });
  const current = await lstat(path);
  if (current.ino !== old.ino || current.dev !== old.dev) throw Error('MEDIA_SOCKET_CHANGED');
  await unlink(path);
}

/** Слушает только выделенный сокет, принимая один разбор и одну контрольную проверку. */
export async function serveMedia(path: string, limits: Limits, signal: AbortSignal) {
  await clearStale(path, limits.timeout);
  const enabled = await available(limits, signal);
  signal.throwIfAborted();
  let active = false;
  const tasks = new Set<Promise<void>>();
  const connections = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, socket => {
    connections.add(socket);
    socket.on('close', () => connections.delete(socket));
    const task = dispatch(socket);
    tasks.add(task);
    void task.finally(() => tasks.delete(task));
  });
  // AIDEV-NOTE: Подготовка файла и проверка готовности используют по одному соединению.
  server.maxConnections = 2;

  async function dispatch(socket: Socket) {
    const deadline = AbortSignal.timeout(limits.timeout);
    const cancel = new AbortController();
    const lifetime = AbortSignal.any([signal, deadline, cancel.signal]);
    const abortRead = () => socket.destroy();
    const disconnected = () => cancel.abort();
    socket.on('error', disconnected);
    socket.on('close', disconnected);
    deadline.addEventListener('abort', abortRead, { once: true });
    let claimed = false;
    let status: Status = mediaStatus.ok;
    let output: Buffer | undefined;
    try {
      let header!: RequestHeader;
      const frame = await readFrame(socket, requestHeaderBytes, frameHeader => {
        header = parseRequest(frameHeader, limits.maxFile, limits.maxResult);
        if (header.operation !== mediaOperation.probe) {
          if (active) throw new MediaError(mediaStatus.busy);
          active = claimed = true;
        }
        return header.length;
      }, limits.maxFile);
      if (header.operation === mediaOperation.probe) {
        if ((enabled & header.page) !== header.page) status = mediaStatus.failed;
      } else {
        output = await runParserCommand(parserCommand(header.operation, header.page), frame.body, header.maximum, lifetime);
      }
    } catch (error) {
      status = deadline.aborted ? mediaStatus.timeout : error instanceof MediaError ? error.status : mediaStatus.failed;
    } finally {
      if (claimed) active = false;
    }
    try {
      await send(socket, status, output);
    } catch {
      socket.destroy();
    } finally {
      deadline.removeEventListener('abort', abortRead);
    }
  }

  const oldMask = process.umask(0o117);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(path, () => { server.removeListener('error', reject); resolve(); });
    });
  } finally { process.umask(oldMask); }
  const stopped = new Promise<void>((resolve, reject) => {
    const close = () => {
      for (const socket of connections) socket.destroy();
      server.close(error => error ? reject(error) : resolve());
    };
    if (signal.aborted) close();
    else signal.addEventListener('abort', close, { once: true });
  });
  await stopped;
  await Promise.all(tasks);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [path, ...values] = process.argv.slice(2);
    if (process.getuid?.() === 0 || !path || !isAbsolute(path) || normalize(path) !== path || values.length !== 3 ||
        !values.every(value => /^[1-9][0-9]*$/.test(value))) throw Error('INVALID_MEDIA_WORKER_CONFIGURATION');
    const [maxFile, maxResult, timeout] = values.map(Number);
    if (maxFile > 0xffffffff || maxResult > 0xffffffff || timeout > 2147483647) throw Error('INVALID_MEDIA_WORKER_CONFIGURATION');
    const controller = new AbortController();
    for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => controller.abort());
    await serveMedia(path, { maxFile, maxResult, timeout }, controller.signal);
  } catch {
    console.error('MEDIA_WORKER_UNAVAILABLE');
    process.exitCode = 1;
  }
}
