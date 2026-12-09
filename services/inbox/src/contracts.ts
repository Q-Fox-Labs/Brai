// ABOUTME: Validates Inbox messages and the owner schemas used by Inbox.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Ajv } from 'ajv';
import formats from 'ajv-formats';
import { Fault, type GetRequest, type LookupRequest, type SaveRequest, type TelegramLookupRequest, type TelegramRecordDeliveryRequest } from './types.js';

const ajv = new Ajv({ strict: false });
(formats as unknown as (instance: Ajv) => void)(ajv);
for (const path of [
  '../schemas/api.schema.json',
  '../../channels/schemas/common.schema.json',
  '../../contacts/schemas/common.schema.json',
]) {
  ajv.addSchema(JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')));
}
const base = 'https://brai.invalid/contracts/inbox/v1/api.schema.json#/definitions/';
const validators = {
  save: ajv.compile<SaveRequest>({ $ref: base + 'saveRequest' }),
  get: ajv.compile<GetRequest>({ $ref: base + 'getRequest' }),
  lookup: ajv.compile<LookupRequest>({ $ref: base + 'lookupRequest' }),
  'telegram.lookup': ajv.compile<TelegramLookupRequest>({ $ref: base + 'telegramLookupRequest' }),
  'telegram.record-delivery': ajv.compile<TelegramRecordDeliveryRequest>({ $ref: base + 'telegramRecordDeliveryRequest' }),
  status: ajv.compile<Record<string, never>>({ $ref: base + 'statusRequest' }),
};
const results = {
  save: ajv.compile({ $ref: base + 'saveResult' }),
  get: ajv.compile({ $ref: base + 'readResult' }),
  lookup: ajv.compile({ $ref: base + 'readResult' }),
  'telegram.lookup': ajv.compile({ $ref: base + 'telegramLookupResult' }),
  'telegram.record-delivery': ajv.compile({ $ref: base + 'telegramRecordDeliveryResult' }),
  status: ajv.compile({ $ref: base + 'statusResult' }),
};

type Requests = {
  save: SaveRequest; get: GetRequest; lookup: LookupRequest; status: Record<string, never>;
  'telegram.lookup': TelegramLookupRequest;
  'telegram.record-delivery': TelegramRecordDeliveryRequest;
};

function representable(value: unknown): boolean {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'number' && !Number.isFinite(item)) return false;
    if (typeof item === 'string' && (item.includes('\u0000') || /[\ud800-\udfff]/u.test(item))) return false;
    if (item !== null && typeof item === 'object') {
      for (const [key, entry] of Object.entries(item)) pending.push(key, entry);
    }
  }
  return true;
}

export function validateRequest<O extends keyof Requests>(operation: O, value: unknown): Requests[O] {
  const validator = validators[operation];
  if (!validator(value) || !representable(value)) throw new Fault('INVALID_REQUEST');
  return value as Requests[O];
}

export function encodeResult(operation: keyof typeof results, result: unknown): Buffer {
  if (!results[operation](result)) throw new Fault('INTERNAL');
  return Buffer.from(JSON.stringify(result));
}

/** Preserve array order, while allowing object keys to arrive in any order. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => JSON.stringify(key) + ':' + canonicalJson(child)).join(',') + '}';
  }
  const encoded = JSON.stringify(value);
  if (typeof encoded !== 'string' || typeof value === 'number' && !Number.isFinite(value)) {
    throw new Fault('INVALID_REQUEST');
  }
  return encoded;
}

export function inputHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
