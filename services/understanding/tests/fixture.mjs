// ABOUTME: Фиксирует синтетический совместимый с Приёмом вход для тестов Понимания.
// ABOUTME: Использует непривилегированных вымышленных владельцев и артефакты.
export const packetId = '10000000-0000-4000-a000-000000000001';
export const artifactId = '10000000-0000-4000-a000-000000000002';
export const messageId = '10000000-0000-4000-a000-000000000004';
export const ownerId = 'owner-a';
export function envelope({ media = false } = {}) {
  const provenance = { packetId, materialId: 'native:message:test', revision: 1, inputHash: 'a'.repeat(64) };
  const sourceRef = { auth: { userId: ownerId, profileId: 'profile-a', generation: 1 } };
  const attachments = media ? [{ artifactId, filename: 'sample.txt', mimeType: 'text/plain', caption: 'Подпись' }] : [];
  const data = { materialId: provenance.materialId, revision: 1,
    conversationId: 'tg:v1:' + 'z'.repeat(249), sourceRef, text: 'Пример исходного сообщения', attachments };
  return { packetId, ownerId, provenance, workflowVersion: 2,
    operationId: packetId + '/understand/0',
    event: { version: 1, eventId: 'tg-message:stable:ref:777', correlationId: 'tg-group:stable:ref:01',
      occurredAt: '2026-12-09T08:00:00Z', type: 'message.incoming', ownerId, data },
    prepared: { ...data, attachments: attachments.map((item, position) => ({ ...item, position })) },
    context: { rulesVersion: 'b'.repeat(64), snapshot: { rules: [{ id: 'fixture-rule' }] } },
    inboxRef: { ownerId, operationId: packetId + '/inbox', provenance, messageId },
  };
}
export function configure({ url, natsUrl, artifactOrigin }) {
  return { databaseUrl: url, natsUrl, artifactsOrigin: artifactOrigin,
    pollMs: 25, requestTimeoutMs: 2000, maxFileBytes: 65536, maxResultBytes: 65536,
    policy: { transcription: false, ocr: false, pdf: false, vision: false }, natsOptions: {} };
}
