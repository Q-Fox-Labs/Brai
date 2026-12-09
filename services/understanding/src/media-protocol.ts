// ABOUTME: Задаёт закрытый бинарный протокол Unix-сокета и допустимые команды файлового парсера.
// ABOUTME: Клиент передаёт только байты, тип операции, номер страницы и предел ответа.
import { spawn } from 'node:child_process';
import type { Socket } from 'node:net';

export const requestHeaderBytes = 13;
export const responseHeaderBytes = 5;
export const mediaOperation = { pdfText: 1, pdfRaster: 2, ocr: 3, probe: 4 } as const;
export const mediaStatus = { ok: 0, invalid: 1, limit: 2, failed: 3, timeout: 4, busy: 5 } as const;
export const mediaEnvironment = { LC_ALL: 'C.UTF-8', OMP_THREAD_LIMIT: '1' };
export type Operation = typeof mediaOperation[keyof typeof mediaOperation];
export type Status = typeof mediaStatus[keyof typeof mediaStatus];
export interface RequestHeader { operation: Operation; page: number; maximum: number; length: number }

export class MediaError extends Error {
  constructor(readonly status: Status) { super('MEDIA_' + status); }
}

export function requestHeader(value: RequestHeader): Buffer {
  const header = Buffer.alloc(requestHeaderBytes);
  header.writeUInt8(value.operation, 0);
  header.writeUInt32BE(value.page, 1);
  header.writeUInt32BE(value.maximum, 5);
  header.writeUInt32BE(value.length, 9);
  return header;
}

export function parseRequest(header: Buffer, maxFile: number, maxResult: number): RequestHeader {
  const operation = header.readUInt8(0) as Operation, page = header.readUInt32BE(1);
  const maximum = header.readUInt32BE(5), length = header.readUInt32BE(9);
  if (operation === mediaOperation.probe) {
    if (page < 1 || page > 3 || maximum !== 0 || length !== 0) throw new MediaError(mediaStatus.invalid);
  } else {
    if ((operation !== mediaOperation.pdfText && operation !== mediaOperation.pdfRaster && operation !== mediaOperation.ocr) ||
        (operation === mediaOperation.pdfRaster ? page < 1 : page !== 0) || maximum < 1 || length < 1) {
      throw new MediaError(mediaStatus.invalid);
    }
    if (length > maxFile || maximum > (operation === mediaOperation.pdfRaster ? maxFile : maxResult)) {
      throw new MediaError(mediaStatus.limit);
    }
  }
  return { operation, page, maximum, length };
}

export function responseHeader(status: Status, length: number): Buffer {
  const header = Buffer.alloc(responseHeaderBytes);
  header.writeUInt8(status, 0);
  header.writeUInt32BE(length, 1);
  return header;
}

/** Читает один фрейм до EOF. Сервер пропускает отвергнутое тело только в пределах бюджета сокета. */
export async function readFrame(socket: Socket, size: number, bodyLength: (header: Buffer) => number,
  maxWireBody?: number) {
  const header = Buffer.alloc(size);
  let headerOffset = 0;
  let body: Buffer | undefined;
  let bodyOffset = 0;
  let rejection: MediaError | undefined;
  for await (const chunk of socket.iterator({ destroyOnReturn: false })) {
    let offset = 0;
    if (headerOffset < size) {
      const count = Math.min(size - headerOffset, chunk.length);
      chunk.copy(header, headerOffset, 0, count);
      headerOffset += count;
      offset = count;
      if (headerOffset === size) {
        try { body = Buffer.allocUnsafe(bodyLength(header)); }
        catch (error) {
          if (maxWireBody === undefined || !(error instanceof MediaError)) throw error;
          rejection = error;
        }
      }
    }
    const count = chunk.length - offset;
    if (!count) continue;
    bodyOffset += count;
    if (maxWireBody !== undefined && bodyOffset > maxWireBody) {
      socket.destroy();
      throw new MediaError(mediaStatus.limit);
    }
    if (rejection) continue;
    if (!body || bodyOffset > body.length) {
      rejection = new MediaError(mediaStatus.invalid);
      if (maxWireBody === undefined) throw rejection;
      body = undefined;
      continue;
    }
    chunk.copy(body, bodyOffset - count, offset);
  }
  if (rejection) throw rejection;
  if (!body || bodyOffset !== body.length) throw new MediaError(mediaStatus.invalid);
  return { header, body };
}

export function parserCommand(operation: Operation, page: number): string[] {
  switch (operation) {
    case mediaOperation.pdfText: return ['/usr/bin/pdftotext', '-enc', 'UTF-8', '-', '-'];
    case mediaOperation.pdfRaster: {
      const number = String(page);
      return ['/usr/bin/pdftoppm', '-f', number, '-l', number, '-gray', '-singlefile', '-'];
    }
    case mediaOperation.ocr: return ['/usr/bin/tesseract', 'stdin', 'stdout', '-l', 'rus+eng'];
    default: throw new MediaError(mediaStatus.invalid);
  }
}

/** Запускает подготовленную команду, удерживая дочерний процесс до его подтверждённого выхода. */
export function runParserCommand(command: string[], input: Buffer, maximum: number, signal: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(command[0], command.slice(1), { signal, killSignal: 'SIGKILL',
      cwd: '/tmp', env: mediaEnvironment, stdio: ['pipe', 'pipe', 'ignore'] });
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
      if (tooLarge) { reject(new MediaError(mediaStatus.limit)); return; }
      if (spawnFailed || code !== 0) { reject(new MediaError(mediaStatus.failed)); return; }
      resolve(Buffer.concat(chunks, size));
    });
    child.stdin.end(input);
  });
}
