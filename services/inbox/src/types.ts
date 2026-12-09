// ABOUTME: Payload and trusted caller bindings for the Inbox owner API.
export type Direction = 'incoming' | 'outgoing';
export type Operation = 'save' | 'get' | 'lookup' | 'telegram.lookup' | 'telegram.record-delivery';
export interface Provenance {
  packetId: string;
  materialId: string;
  revision: number;
  inputHash: string;
}
export interface Address {
  botId: string;
  chatId: string;
  threadId: string | null;
}
export interface Author {
  kind: 'human' | 'agent';
  id: string;
  name?: string | null;
  username?: string | null;
  photoArtifactId?: string | null;
}
export interface Attachment {
  artifactId: string;
  position: number;
  filename: string;
  mimeType: string;
  caption: string | null;
}
export interface ChannelResolution {
  resolutionId: string;
  packetId: string;
  ownerId: string;
  sourceId: string;
  asOf: string;
  channelId: string;
  connectionId: string;
  basedOnResolutionId: string | null;
  processing: { scenario: string };
  destination: Address & { transport: 'telegram'; connectionId: string };
  [key: string]: unknown;
}
export interface Contact {
  contactId: string;
  senderSnapshot: {
    name: string | null;
    username: string | null;
    photoArtifactId: string | null;
    observedFields: ('name' | 'username' | 'photoArtifactId')[];
  };
}
export interface Message {
  ownerId: string;
  provenance: Provenance;
  sourceId: string;
  eventId: string;
  direction: Direction;
  conversationId: string;
  replyToMessageId: string | null;
  externalReplyToId?: string;
  native?: { messageIds: string[] };
  occurredAt: string;
  receivedAt: string;
  correlationId: string;
  causationPacketId: string | null;
  sourceRef: Address;
  author: Author;
  text: string | null;
  attachments: Attachment[];
  channel: ChannelResolution;
  contact: Contact | null;
}
export interface SaveRequest extends Message {
  operationId: string;
}
export interface SaveResult {
  ownerId: string;
  operationId: string;
  provenance: Provenance;
  messageId: string;
}
export interface GetRequest {
  ownerId: string;
  messageId: string;
  revision?: number;
}
export interface LookupRequest {
  ownerId: string;
  channelId: string;
  sourceId: string;
  direction: Direction;
  materialId: string;
  revision?: number;
}
export type TelegramLookupAddress = Address & { telegramMessageId: string };
export interface TelegramLookupRequest {
  ownerId: string;
  telegram: TelegramLookupAddress;
  channelId?: string;
}
export interface TelegramLookupResult {
  ownerId: string;
  messageId: string;
  channelId: string;
  direction: Direction;
  telegram: TelegramLookupAddress;
}
export type TelegramRecordDeliveryResult = SaveResult & { receiptRef: string };
export type TelegramRecordDeliveryRequest = TelegramRecordDeliveryResult & {
  telegram: Address & { messageIds: string[] };
};
export interface Caller {
  ownerIds: string[] | null;
  sourceIds: string[] | null;
  channelIds: string[] | null;
  operations: Operation[];
}
export type StoredMessage = Message & { messageId: string };

const faults = {
  INVALID_REQUEST: [400, false],
  FORBIDDEN: [403, false],
  NOT_FOUND: [404, false],
  OPERATION_CONFLICT: [409, false],
  MESSAGE_CONFLICT: [409, false],
  REVISION_CONFLICT: [409, false],
  REPLY_NOT_READY: [503, true],
  INVALID_REPLY: [409, false],
  INVALID_DELIVERY: [409, false],
  TELEGRAM_ID_CONFLICT: [409, false],
  DATABASE_UNAVAILABLE: [503, true],
  RESULT_TOO_LARGE: [413, false],
  INTERNAL: [500, false],
} as const;

export class Fault extends Error {
  constructor(readonly code: keyof typeof faults) {
    super(code);
  }

  get status(): number { return faults[this.code][0]; }
  get retryable(): boolean { return faults[this.code][1]; }
}
