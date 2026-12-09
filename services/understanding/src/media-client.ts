// ABOUTME: Передаёт один ограниченный запрос в настроенный локальный Unix-парсер.
// ABOUTME: Отказ настроенного сокета никогда не переключает обработку на прямой запуск.
import { createConnection } from 'node:net';
import type { Config } from './config.js';
import { Fault } from './contract.js';
import { MediaError, mediaOperation, mediaStatus, parserCommand, readFrame, requestHeader, responseHeaderBytes,
  runParserCommand, type Operation, type Status } from './media-protocol.js';

function mapError(error: unknown): Fault {
  if (error instanceof MediaError) {
    switch (error.status) {
      case mediaStatus.invalid: return new Fault('MEDIA_PROTOCOL_INVALID', 502);
      case mediaStatus.limit: return new Fault('REPRESENTATION_TOO_LARGE', 413);
      case mediaStatus.failed: return new Fault('EXTRACTION_FAILED', 422);
      case mediaStatus.timeout: return new Fault('EXTRACTION_TIMEOUT', 504);
      case mediaStatus.busy: return new Fault('EXTRACTOR_BUSY', 503, true);
      default: return new Fault('MEDIA_PROTOCOL_INVALID', 502);
    }
  }
  return new Fault('EXTRACTOR_UNAVAILABLE', 503, true);
}

async function socketRequest(path: string, operation: Operation, page: number, input: Buffer, maximum: number,
  signal: AbortSignal): Promise<Buffer> {
  const socket = createConnection({ path, allowHalfOpen: true });
  const abort = () => socket.destroy(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    socket.write(requestHeader({ operation, page, maximum, length: input.length }));
    socket.end(input);
    const { header, body } = await readFrame(socket, responseHeaderBytes, response => {
      const status = response.readUInt8(0) as Status;
      const length = response.readUInt32BE(1);
      if (length > maximum || (status !== mediaStatus.ok && length !== 0) || status > mediaStatus.busy) {
        throw new MediaError(mediaStatus.invalid);
      }
      return length;
    });
    const status = header.readUInt8(0) as Status;
    if (status !== mediaStatus.ok) throw new MediaError(status);
    return body;
  } finally {
    signal.removeEventListener('abort', abort);
    socket.destroy();
  }
}

/** Адрес сервера выбирается конфигурацией, операция остаётся закрытым перечислением. */
export async function mediaRequest(cfg: Config, operation: Operation, page: number, input: Buffer, maximum: number,
  signal: AbortSignal): Promise<Buffer> {
  signal.throwIfAborted();
  try {
    if (cfg.toolsSocketPath) return await socketRequest(cfg.toolsSocketPath, operation, page, input, maximum, signal);
    const args = ['--die-with-parent', '--new-session', '--unshare-all', '--cap-drop', 'ALL', '--ro-bind', '/usr', '/usr',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      '--chdir', '/tmp', '--clearenv', '--setenv', 'LC_ALL', 'C.UTF-8', '--setenv', 'OMP_THREAD_LIMIT', '1'];
    return await runParserCommand(['/usr/bin/bwrap', ...args, '--', ...parserCommand(operation, page)], input, maximum, signal);
  } catch (error) {
    signal.throwIfAborted();
    throw mapError(error);
  }
}

export async function verifyMediaParser(cfg: Config) {
  if (!cfg.toolsSocketPath) return;
  const flags = Number(cfg.policy.pdf) | (Number(cfg.policy.ocr) << 1);
  if (flags) await mediaRequest(cfg, mediaOperation.probe, flags, Buffer.alloc(0), 0, AbortSignal.timeout(cfg.requestTimeoutMs));
}
