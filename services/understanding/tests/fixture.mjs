// ABOUTME: Фиксирует синтетический совместимый с Приёмом вход для тестов Понимания.
// ABOUTME: Использует непривилегированных вымышленных владельцев и артефакты.
import { sha, stable } from '../dist/contract.js';

export const packetId = '10000000-0000-4000-a000-000000000001';
export const artifactId = '10000000-0000-4000-a000-000000000002';
export const messageId = '10000000-0000-4000-a000-000000000004';
export const ownerId = 'owner-a';
export const profileId = '10000000-0000-4000-a000-000000000006';
export function envelope({ media = false, role = 'user', packet = packetId, mimeType = 'text/plain' } = {}) {
  const sourceRef = { auth: { userId: ownerId, profileId, generation: 1, role,
    actorTelegramId: '42', authorTelegramId: '42' } };
  const attachments = media ? [{ artifactId, filename: 'sample', mimeType, caption: 'Подпись' }] : [];
  const data = { materialId: 'native:message:test', revision: 1,
    conversationId: 'tg:v1:' + 'z'.repeat(249), sourceRef, text: 'Пример исходного сообщения', attachments };
  const event = { version: 1, source: 'telegram', eventId: 'tg-message:stable:ref:777', correlationId: 'tg-group:stable:ref:01',
    occurredAt: '2026-12-09T08:00:00Z', type: 'message.incoming', ownerId, data };
  const provenance = { packetId: packet, materialId: data.materialId, revision: data.revision, inputHash: sha(stable(event)) };
  return { packetId: packet, ownerId, provenance, workflowVersion: 2,
    operationId: packet + '/understand/0', event,
    prepared: { ...structuredClone(data), attachments: attachments.map((item, position) => ({ ...item, position })) },
    context: { rulesVersion: 'b'.repeat(64), snapshot: { rules: [{ id: 'fixture-rule' }] } },
    inboxRef: { ownerId, operationId: packet + '/inbox', provenance, messageId },
  };
}
export function configure({ url, natsUrl, artifactOrigin }) {
  return { databaseUrl: url, natsUrl, artifactsOrigin: artifactOrigin,
    pollMs: 25, requestTimeoutMs: 2000, maxFileBytes: 65536, maxResultBytes: 65536,
    policy: { transcription: false, ocr: false, pdf: false, vision: false }, natsOptions: {} };
}
