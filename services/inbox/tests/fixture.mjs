import { randomUUID } from 'node:crypto';
import { inputHash } from '../dist/contracts.js';

export const channelId = '44444444-4444-4444-8444-444444444444';
export const address = {botId: '123', chatId: '456', threadId: '7'};

export function prepared(overrides = {}, parent = null) {
  const packetId = randomUUID();
  const direction = overrides.direction ?? 'incoming';
  const sourceId = direction === 'incoming' ? 'telegram' : 'hermes_reply';
  const ownerId = overrides.ownerId ?? 'owner';
  const materialId = overrides.provenance?.materialId ?? randomUUID();
  const at = overrides.receivedAt ?? '2026-12-09T10:00:00.000001Z';
  const connectionId = '33333333-3333-4333-8333-333333333333';
  const type = {code: 'telegram', version: 1};
  const sourceRef = overrides.sourceRef ?? address;
  const request = {
    ownerId, operationId: packetId + '/inbox',
    provenance: {packetId, materialId, revision: 1, inputHash: inputHash([packetId, materialId])},
    direction, sourceId, eventId: 'event-' + packetId, conversationId: 'conversation',
    replyToMessageId: null, occurredAt: at, receivedAt: at, correlationId: 'correlation',
    causationPacketId: parent?.provenance.packetId ?? null, sourceRef,
    author: direction === 'incoming' ? {kind: 'human', id: '456', name: 'Fixture'} : {kind: 'agent', id: 'hermes'},
    text: 'Synthetic message',
    attachments: [{
      artifactId: randomUUID(), position: 0, filename: 'first.jpg', mimeType: 'image/jpeg', caption: 'Synthetic caption',
    }, {
      artifactId: randomUUID(), position: 1, filename: 'second.jpg', mimeType: 'image/jpeg', caption: null,
    }],
    channel: {
      resolutionId: randomUUID(), packetId, ownerId, sourceId, asOf: at, policyAsOf: parent?.channel.policyAsOf ?? at,
      type, connectionId, connectionVersion: 1, channelId, channelVersion: 1, rulesVersion: inputHash([]),
      locationRef: 'space:fixture', destination: {transport: 'telegram', connectionId, ...sourceRef},
      processing: {mode: 'temporal', scenario: direction + '.v1'}, assignments: {}, fieldOrigins: {}, appliedRules: [],
      basedOnResolutionId: parent?.channel.resolutionId ?? null,
      snapshot: {connection: {name: 'fixture', type}, channel: {name: 'fixture', extensions: {}}, rules: []},
    },
    contact: direction === 'incoming'
      ? {contactId: randomUUID(), senderSnapshot: {name: 'Fixture', username: null, photoArtifactId: null, observedFields: ['name']}}
      : null,
    ...overrides,
  };
  if (overrides.provenance) request.provenance = {
    packetId, materialId, revision: 1, inputHash: inputHash([packetId, materialId]), ...overrides.provenance,
  };
  return request;
}
