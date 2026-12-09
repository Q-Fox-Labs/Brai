// ABOUTME: Connects the Inbox owner API to scoped NATS Services endpoints.
import type { NatsConnection } from 'nats';
import { encodeResult } from './contracts.js';
import { Fault, type Caller, type Operation } from './types.js';
import type { createService } from './domain.js';

function safeFault(error: unknown): Fault {
  if (error instanceof Fault) return error;
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  if (typeof code === 'string' &&
      (code.startsWith('08') || ['57P01', '57P02', '57P03', '57014', '40001', '40P01', '55P03',
        'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH'].includes(code))) {
    return new Fault('DATABASE_UNAVAILABLE');
  }
  return new Fault('INTERNAL');
}

export async function serve(
  nc: NatsConnection,
  api: ReturnType<typeof createService>,
  callers: ReadonlyMap<string, Caller>,
) {
  const service = await nc.services.add({ name: 'service_inbox', version: '1.0.0', queue: 'service_inbox' });
  const active = new Set<Promise<void>>();
  let closing = false;
  function add(operation: Operation | 'status', callerId: string) {
    const endpoint = (callerId ? operation + '_' + callerId : operation).replace(/[.-]/g, '_');
    const suffix = callerId ? '.' + callerId : '';
    service.addEndpoint(endpoint, {
      subject: 'brai.inbox.v1.' + operation + suffix,
      handler: (_error, message) => {
        const work = (async () => {
          try {
            if (closing) throw new Fault('DATABASE_UNAVAILABLE');
            let input: unknown;
            try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(message.data)); }
            catch { throw new Fault('INVALID_REQUEST'); }
            const result = encodeResult(operation, await api.execute(operation, callerId, input));
            if (nc.info && result.length > nc.info.max_payload) throw new Fault('RESULT_TOO_LARGE');
            message.respond(result);
          } catch (error) {
            const fault = safeFault(error);
            message.respondError(fault.status, fault.code,
              Buffer.from(JSON.stringify({ code: fault.code, retryable: fault.retryable })));
          }
        })();
        active.add(work);
        // A broker failure during the reply never changes a committed write receipt.
        void work.catch(() => {}).finally(() => active.delete(work));
      },
    });
  }
  try {
    for (const [id, caller] of callers) for (const operation of caller.operations) add(operation, id);
    add('status', '');
    await nc.flush();
  } catch (error) {
    await service.stop();
    throw error;
  }
  return {
    async close() {
      closing = true;
      await service.stop();
      await Promise.allSettled(active);
    },
  };
}
