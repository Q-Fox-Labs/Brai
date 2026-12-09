// ABOUTME: Читает операторские параметры Понимания из защищённого файла.
// ABOUTME: Адреса и полномочия зависимостей не поступают из пользовательского сообщения.
import { readFileSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import type { ConnectionOptions } from 'nats';
import { json } from './contract.js';
import type { ModelPolicy } from './store.js';

export interface Config {
  databaseUrl: string; natsUrl: string; natsOptions: ConnectionOptions; artifactsOrigin: string;
  pollMs: number; requestTimeoutMs: number; maxFileBytes: number; maxResultBytes: number;
  toolsSocketPath?: string; policy: ModelPolicy; transcription?: { origin: string; token: string };
}
function origin(value: unknown): string {
  if (typeof value !== 'string') throw Error('INVALID_CONFIG');
  const parsed = new URL(value);
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.pathname !== '/' ||
      parsed.username || parsed.password || parsed.search || parsed.hash) throw Error('INVALID_CONFIG');
  return parsed.origin;
}
function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
export function configuration(value: unknown, natsOptions: unknown): Config {
  if (!json(value) || !json(natsOptions) || Object.keys(value).some(key =>
    !['databaseUrl', 'natsUrl', 'natsOptionsFile', 'artifactsOrigin', 'pollMs', 'requestTimeoutMs',
      'maxFileBytes', 'maxResultBytes', 'transcription', 'tools'].includes(key))) throw Error('INVALID_CONFIG');
  const { databaseUrl, natsUrl, artifactsOrigin, pollMs, requestTimeoutMs, maxFileBytes, maxResultBytes,
    transcription, tools } = value;
  if (typeof databaseUrl !== 'string' || !databaseUrl || typeof natsUrl !== 'string' || !natsUrl ||
      !positive(pollMs) || pollMs > 2147483647 || !positive(requestTimeoutMs) || requestTimeoutMs > 2147483647 ||
      !positive(maxFileBytes) || !positive(maxResultBytes) ||
      !json(tools) || typeof tools.ocr !== 'boolean' || typeof tools.pdf !== 'boolean' ||
      typeof tools.vision !== 'boolean') throw Error('INVALID_CONFIG');
  const socketPath = tools.socketPath;
  if (socketPath !== undefined && (typeof socketPath !== 'string' || !isAbsolute(socketPath) ||
      normalize(socketPath) !== socketPath || socketPath.includes('\0') || maxFileBytes > 0xffffffff || maxResultBytes > 0xffffffff)) {
    throw Error('INVALID_MEDIA_SOCKET_CONFIG');
  }
  let transcriptionConfig: Config['transcription'];
  if (transcription !== undefined) {
    if (!json(transcription) || typeof transcription.token !== 'string' ||
        !transcription.token || /\s/.test(transcription.token)) throw Error('INVALID_TRANSCRIPTION_CONFIG');
    transcriptionConfig = { origin: origin(transcription.origin), token: transcription.token };
  }
  return { databaseUrl, natsUrl, natsOptions, artifactsOrigin: origin(artifactsOrigin), pollMs, requestTimeoutMs,
    maxFileBytes, maxResultBytes, toolsSocketPath: socketPath, transcription: transcriptionConfig,
    policy: { transcription: !!transcriptionConfig,
      ocr: tools.ocr, pdf: tools.pdf, vision: tools.vision } };
}
export function loadConfig(): Config {
  try {
    const path = process.env.UNDERSTANDING_CONFIG_FILE;
    if (!path) throw Error();
    const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (!json(value) || typeof value.natsOptionsFile !== 'string') throw Error();
    return configuration(value, JSON.parse(readFileSync(value.natsOptionsFile, 'utf8')));
  } catch {
    throw Error('INVALID_UNDERSTANDING_CONFIG');
  }
}
