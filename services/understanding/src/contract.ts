// ABOUTME: Проверяет вызов Приёма и сохраняет только неизменяемые предметные входы.
// ABOUTME: Полномочия владельца происходят от выделенных NATS ACL и квитанции Входящих.
import { createHash } from 'node:crypto';

type Json = Record<string, unknown>;
export const ingress = 'brai.intake.v1.ingress.understanding';
export const subjects = {
  understand: 'brai.understanding.v1.understand',
  result: 'brai.understanding.v1.result.get',
  status: 'brai.understanding.v1.status',
};
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const ownerPattern = /^[A-Za-z0-9][A-Za-z0-9._:@+-]{0,127}$/;
const profilePattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const hashPattern = /^[0-9a-f]{64}$/;
export interface Provenance { packetId: string; materialId: string; revision: number; inputHash: string }
export interface Attachment { artifactId: string; position: number; filename: string; mimeType: string; caption: string | null }
type AuthRole = 'creator' | 'admin' | 'user' | 'guest' | 'welcome';
function authRole(value: unknown): value is AuthRole {
  return value === 'creator' || value === 'admin' || value === 'user' || value === 'guest' || value === 'welcome';
}
export interface Input {
  operationId: string; ownerId: string; provenance: Provenance; inboxRef: string; rules: Json; workflowVersion: 1 | 2;
  correlationId: string; sourceEventId: string; conversationId: string; direction: 'incoming' | 'outgoing'; profileId: string | null; profileGeneration: number | null; profileRole?: AuthRole;
  text: string | null; attachments: Attachment[]; occurredAt: string;
}
/** Определяет допустимость обращения к профильной внешней модели. */
export function profileAllowsExternalModel(input: Pick<Input, 'profileRole'>): boolean {
  return input.profileRole === 'creator' || input.profileRole === 'admin' || input.profileRole === 'user';
}
export interface Representation {
  kind: 'original' | 'caption' | 'transcript' | 'extracted_text' | 'ocr' | 'image_description'; text: string;
  artifactId: string | null; position?: number; handler: string; model: string | null; downstreamId?: string; sha256?: string;
}
export interface Summary { title: string; short: string; detailed: string; handler: string; model: string; downstreamId: string }
export interface Coverage { artifactId: string; position: number; status: 'covered' | 'unavailable'; code: string | null }
export interface Result {
  resultRef: string; version: number; provenance: Provenance; agentReady: boolean;
  representations: Representation[]; coverage: Coverage[]; summary: Summary | null;
  summaryFailure: string | null; source: { inboxRef: string; direction: Input['direction'] };
}

/** Содержит только код, который безопасно вернуть и записать в диагностику. */
export class Fault extends Error {
  constructor(readonly code: string, readonly status = 400, readonly wait = false) { super(code); }
}

export function json(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function uuid(value: unknown): value is string {
  return typeof value === 'string' && uuidPattern.test(value);
}
export function saneText(value: unknown): value is string {
  if (typeof value !== 'string' || value.includes('\0')) return false;
  for (const char of value) {
    const code = char.codePointAt(0)!;
    if (code >= 0xd800 && code <= 0xdfff) return false;
  }
  return true;
}
export function sha(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}
export function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (json(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}';
  return JSON.stringify(value);
}
export function stableId(parts: unknown[]): string {
  const h = sha(stable(parts));
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-4' + h.slice(13, 16) + '-a' + h.slice(17, 20) + '-' + h.slice(20, 32);
}
function intakeId(value: unknown): value is string {
  return typeof value === 'string' && Array.from(value).length > 0 && Array.from(value).length <= 255;
}
function representable(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (typeof value === 'string') return saneText(value);
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(item => representable(item, depth + 1));
  return !json(value) || Object.entries(value).every(([key, item]) => saneText(key) && representable(item, depth + 1));
}

/** Принимает только подписанный границей Приёма контекст и соответствующую ему квитанцию. */
export function admit(value: unknown): Input {
  const fail = () => { throw new Fault('INVALID_ARGUMENT'); };
  if (!json(value) || !representable(value)) throw new Fault('INVALID_ARGUMENT');
  const { operationId, ownerId, provenance, inboxRef, event, prepared, context } = value;
  if (!uuid(value.packetId) || typeof ownerId !== 'string' || !ownerPattern.test(ownerId) ||
      !json(provenance) || !json(event) || !json(prepared) || !json(inboxRef)) throw new Fault('INVALID_ARGUMENT');
  const packetId = value.packetId;
  const prefix = packetId + '/understand/';
  const attempt = typeof operationId === 'string' ? operationId.slice(prefix.length) : '';
  if (typeof operationId !== 'string' || !operationId.startsWith(prefix) ||
      !/^(0|[1-9][0-9]*)$/.test(attempt) || !Number.isSafeInteger(2 * Number(attempt) + 2) ||
      operationId.length > 255 || event.version !== 1 ||
      (event.type !== 'message.incoming' && event.type !== 'message.outgoing') ||
      !intakeId(event.eventId) || !intakeId(event.correlationId) || !json(event.data) ||
      (value.workflowVersion !== undefined && value.workflowVersion !== 1 && value.workflowVersion !== 2)) throw new Fault('INVALID_ARGUMENT');
  const { materialId, revision, inputHash } = provenance;
  if (provenance.packetId !== packetId || typeof materialId !== 'string' || !materialId.trim() ||
      materialId.length > 255 || typeof revision !== 'number' || !Number.isSafeInteger(revision) ||
      revision < 1 || revision > 2147483647 || typeof inputHash !== 'string' || !hashPattern.test(inputHash) ||
      prepared.materialId !== materialId || prepared.revision !== revision || !intakeId(event.data.conversationId) ||
      prepared.conversationId !== event.data.conversationId ||
      event.data.materialId !== materialId || event.data.revision !== revision || event.data.text !== prepared.text ||
      inboxRef.ownerId !== ownerId || inboxRef.operationId !== packetId + '/inbox' ||
      !uuid(inboxRef.messageId) || !json(inboxRef.provenance) ||
      stable(inboxRef.provenance) !== stable(provenance) ||
      (prepared.text !== null && !saneText(prepared.text)) ||
      typeof event.occurredAt !== 'string' || !Number.isFinite(Date.parse(event.occurredAt)) ||
      (event.ownerId !== undefined && event.ownerId !== ownerId)) throw new Fault('INVALID_PROVENANCE');
  if (!Array.isArray(prepared.attachments) || !Array.isArray(event.data.attachments) ||
      prepared.attachments.length !== event.data.attachments.length) throw new Fault('INVALID_ARGUMENT');
  const originals = event.data.attachments;
  const attachments: Attachment[] = prepared.attachments.map((item, i) => {
    if (!json(item) || !uuid(item.artifactId) || item.position !== i || !saneText(item.filename) ||
        !saneText(item.mimeType) || !(item.caption === null || saneText(item.caption))) throw new Fault('INVALID_ARGUMENT');
    const original: unknown = originals[i];
    if (!json(original) || original.filename !== item.filename || original.mimeType !== item.mimeType ||
        (original.caption ?? null) !== item.caption ||
        (original.artifactId !== undefined && (!uuid(original.artifactId) || original.artifactId.toLowerCase() !== item.artifactId.toLowerCase()))) fail();
    return { artifactId: item.artifactId.toLowerCase(), position: i, filename: item.filename,
      mimeType: item.mimeType.toLowerCase(), caption: item.caption };
  });
  let profileId: string | null = null;
  let profileGeneration: number | null = null;
  let profileRole: AuthRole | undefined;
  if (json(event.data.sourceRef) && json(event.data.sourceRef.auth)) {
    const auth = event.data.sourceRef.auth;
    if (auth.userId !== ownerId || typeof auth.profileId !== 'string' || !profilePattern.test(auth.profileId)) fail();
    profileId = auth.profileId as string;
    if (typeof auth.generation !== 'number' || !Number.isSafeInteger(auth.generation) || auth.generation < 0) fail();
    profileGeneration = auth.generation as number;
    // AIDEV-NOTE: Роль из контекста, автора или prepared не является снимком Auth.
    if (event.ownerId === ownerId && authRole(auth.role)) {
      if (sha(stable(event)) !== inputHash) throw new Fault('INVALID_PROVENANCE');
      profileRole = auth.role;
    }
  }
  const rules = json(context) && json(context.snapshot) ? { version: context.rulesVersion ?? null, rules: context.snapshot.rules ?? null } : {};
  return { operationId, ownerId, provenance: { packetId, materialId, revision, inputHash }, inboxRef: inboxRef.messageId,
    direction: event.type === 'message.incoming' ? 'incoming' : 'outgoing',
    correlationId: event.correlationId, sourceEventId: event.eventId, conversationId: event.data.conversationId, profileId, profileGeneration,
    text: prepared.text, attachments, rules, ...(profileRole ? { profileRole } : {}), workflowVersion: value.workflowVersion === 2 ? 2 : 1, occurredAt: event.occurredAt };
}

/** Проверяет закрытый запрос чтения до обращения к Postgres. */
export function lookup(value: unknown): { ownerId: string; resultRef: string; version?: number } {
  if (!json(value) || Object.keys(value).some(key => !['ownerId', 'resultRef', 'version'].includes(key)) ||
      typeof value.ownerId !== 'string' || !ownerPattern.test(value.ownerId) || !uuid(value.resultRef) ||
      (value.version !== undefined && (typeof value.version !== 'number' || !Number.isSafeInteger(value.version) || value.version < 1))) {
    throw new Fault('INVALID_ARGUMENT');
  }
  return { ownerId: value.ownerId, resultRef: value.resultRef.toLowerCase(),
    ...(typeof value.version === 'number' ? { version: value.version } : {}) };
}
