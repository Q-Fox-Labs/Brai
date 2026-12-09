// ABOUTME: Applies the Inbox caller scope and checks the prepared message's bindings.
import { inputHash, validateRequest } from './contracts.js';
import { Fault, type Caller, type Message, type Operation } from './types.js';
import type { createStore } from './storage.js';

const permits = (allowed: string[] | null, value: string) => allowed === null || allowed.includes(value);
const sameId = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();

function inScope(caller: Caller, sourceId: string, channelId: string): boolean {
  return permits(caller.sourceIds, sourceId) &&
    (caller.channelIds === null || caller.channelIds.some(id => sameId(id, channelId)));
}

/** Preserve the exact decimal fraction when comparing a receivedAt and an asOf. */
function instant(value: string): bigint {
  const fraction = value.match(/\.(\d+)(?:Z|[+-]\d\d:\d\d)$/i)?.[1] ?? '';
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) throw new Fault('INVALID_REQUEST');
  return BigInt(milliseconds) * 1000n + BigInt(fraction.slice(3, 6).padEnd(3, '0'));
}

function checkMessage(message: Message): void {
  const { channel, contact, sourceRef } = message;
  const { botId, chatId, threadId, connectionId } = channel.destination;
  const incoming = message.direction === 'incoming';
  if (!sameId(channel.packetId, message.provenance.packetId) || channel.ownerId !== message.ownerId ||
      channel.sourceId !== message.sourceId || instant(channel.asOf) !== instant(message.receivedAt) ||
      !sameId(channel.connectionId, connectionId) ||
      inputHash({ botId, chatId, threadId }) !== inputHash(sourceRef) ||
      channel.processing.scenario !== message.direction + '.v1' ||
      (incoming ? channel.basedOnResolutionId !== null : channel.basedOnResolutionId === null) ||
      (incoming ? message.author.kind !== 'human' || contact === null : message.author.kind !== 'agent' || contact !== null) ||
      (!incoming && (message.native !== undefined || message.externalReplyToId !== undefined)) ||
      message.attachments.some((item, index) => item.position !== index)) {
    throw new Fault('INVALID_REQUEST');
  }
}

export function createService(store: ReturnType<typeof createStore>, callers: ReadonlyMap<string, Caller>) {
  return {
    async execute(operation: Operation | 'status', callerId: string, value: unknown) {
      if (operation === 'status') {
        validateRequest(operation, value);
        await store.ready();
        return { ready: true as const };
      }

      const caller = callers.get(callerId);
      if (!caller?.operations.includes(operation)) throw new Fault('FORBIDDEN');

      if (operation === 'save') {
        const request = validateRequest(operation, value);
        if (!permits(caller.ownerIds, request.ownerId) ||
            !inScope(caller, request.sourceId, request.channel.channelId)) throw new Fault('FORBIDDEN');
        checkMessage(request);
        return store.save(request);
      }

      if (operation === 'telegram.lookup') {
        const request = validateRequest(operation, value);
        if (!permits(caller.ownerIds, request.ownerId)) throw new Fault('FORBIDDEN');
        const link = await store.telegramLookup(request);
        if (!link || !inScope(caller, link.sourceId, link.channelId)) throw new Fault('NOT_FOUND');
        const { sourceId: _, ...result } = link;
        return result;
      }

      if (operation === 'telegram.record-delivery') {
        const request = validateRequest(operation, value);
        if (!permits(caller.ownerIds, request.ownerId)) throw new Fault('FORBIDDEN');
        const target = await store.get({
          ownerId: request.ownerId, messageId: request.messageId, revision: request.provenance.revision,
        });
        if (!target) throw new Fault('INVALID_DELIVERY');
        if (!inScope(caller, target.sourceId, target.channel.channelId)) throw new Fault('FORBIDDEN');
        return store.recordDelivery(request);
      }

      const request = validateRequest(operation, value);
      if (!permits(caller.ownerIds, request.ownerId)) throw new Fault('FORBIDDEN');
      let message;
      if ('messageId' in request) {
        message = await store.get(request);
      } else {
        if (!inScope(caller, request.sourceId, request.channelId)) throw new Fault('NOT_FOUND');
        message = await store.lookup(request);
      }
      if (!message || !inScope(caller, message.sourceId, message.channel.channelId)) throw new Fault('NOT_FOUND');
      return { message };
    },
  };
}
