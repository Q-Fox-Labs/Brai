// ABOUTME: Loads deployment-owned database, NATS and caller bindings.
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { Caller, Operation } from './types.js';

export const operations: readonly Operation[] = ['save', 'get', 'lookup', 'telegram.lookup', 'telegram.record-delivery'];
const callerPattern = /^[a-z][a-z0-9_]{0,63}$/;
const uuidPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ownerId = (value: string) => value.length > 0 && value.length <= 255;

function object(value: unknown, keys?: string[]): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) &&
    (!keys || keys.length === Object.keys(value).length && keys.every(key => Object.hasOwn(value, key)));
}

function bindingList(value: unknown, accepts: (value: string) => boolean): value is string[] | null {
  return value === null || Array.isArray(value) && new Set(value).size === value.length &&
    value.every(item => typeof item === 'string' && accepts(item));
}

function validUrl(value: unknown, protocols: string[]): value is string {
  if (typeof value !== 'string') return false;
  try { return protocols.includes(new URL(value).protocol); } catch { return false; }
}

export function parseConfig(value: unknown) {
  if (!object(value, ['databaseUrl', 'natsUrl', 'natsOptionsFile', 'callers']) ||
      !validUrl(value.databaseUrl, ['postgresql:', 'postgres:']) ||
      !validUrl(value.natsUrl, ['nats:', 'tls:']) ||
      typeof value.natsOptionsFile !== 'string' || !isAbsolute(value.natsOptionsFile) ||
      !object(value.callers)) {
    throw new Error('INVALID_INBOX_CONFIG');
  }
  const callers = new Map<string, Caller>();
  for (const [id, binding] of Object.entries(value.callers)) {
    if (!callerPattern.test(id) || !object(binding, ['ownerIds', 'sourceIds', 'channelIds', 'operations']) ||
        !bindingList(binding.ownerIds, ownerId) ||
        !bindingList(binding.sourceIds, item => callerPattern.test(item)) ||
        !bindingList(binding.channelIds, item => uuidPattern.test(item)) ||
        !bindingList(binding.operations, item => operations.includes(item as Operation)) ||
        binding.operations === null) {
      throw new Error('INVALID_INBOX_CALLER');
    }
    callers.set(id, {
      ownerIds: binding.ownerIds,
      sourceIds: binding.sourceIds,
      channelIds: binding.channelIds,
      operations: binding.operations as Operation[],
    });
  }
  return { databaseUrl: value.databaseUrl, natsUrl: value.natsUrl, natsOptionsFile: value.natsOptionsFile, callers };
}

export function loadConfig() {
  const path = process.env.INBOX_CONFIG;
  if (!path) throw new Error('MISSING_INBOX_CONFIG');
  return parseConfig(JSON.parse(readFileSync(path, 'utf8')));
}
