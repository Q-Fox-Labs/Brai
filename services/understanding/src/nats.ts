// ABOUTME: Привязывает scoped owner API и долговечную публикацию Понимания к NATS.
// ABOUTME: Caller удостоверяется служебными subject ACL, а PG ограничивает чтение владельцем.
import { connect, headers, type NatsConnection } from 'nats';
import type { Pool } from 'pg';
import { verifyMediaParser } from './media-client.js';
import { admit, Fault, ingress, json, lookup, subjects, uuid } from './contract.js';
import type { Config } from './config.js';
import { accept, assertReady, readResult } from './store.js';

export const serviceName = 'brai_understanding';
const maxRequestBytes = 1048576;

export function connectBroker(cfg: Config): Promise<NatsConnection> {
  return connect({ ...cfg.natsOptions, servers: cfg.natsUrl, name: serviceName, maxReconnectAttempts: -1, timeout: cfg.requestTimeoutMs });
}

function decode(bytes: Uint8Array): unknown {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new Fault('INVALID_ARGUMENT'); }
}

/** Запускает три фиксированных API endpoints с закрытыми кодами ошибок. */
export async function register(nc: NatsConnection, pool: Pool, cfg: Config) {
  if (!nc.info || cfg.maxResultBytes > nc.info.max_payload) throw new Fault('RESULT_LIMIT_EXCEEDS_BROKER', 503);
  const service = await nc.services.add({ name: serviceName, version: '1.0.0', queue: serviceName });
  const handlers = {
    async understand(data: unknown) { return accept(pool, admit(data), cfg.policy); },
    async result(data: unknown) {
      const key = lookup(data);
      return readResult(pool, key.ownerId, key.resultRef, key.version);
    },
    async status(data: unknown) {
      if (!json(data) || Object.keys(data).length) throw new Fault('INVALID_ARGUMENT');
      await assertReady(pool);
      try { await verifyMediaParser(cfg); }
      catch { throw new Fault('MEDIA_PARSER_NOT_READY', 503, true); }
      return { ready: true };
    },
  };
  for (const name of Object.keys(handlers) as Array<keyof typeof handlers>) {
    service.addEndpoint(name, { subject: subjects[name], handler: async (error, message) => {
      if (error) return;
      try {
        if (message.data.byteLength > maxRequestBytes) throw new Fault('REQUEST_TOO_LARGE', 413);
        const response = Buffer.from(JSON.stringify(await handlers[name](decode(message.data))));
        if (response.byteLength > cfg.maxResultBytes || response.byteLength > (nc.info?.max_payload ?? maxRequestBytes)) {
          throw new Fault('RESULT_TOO_LARGE', 413);
        }
        message.respond(response);
      } catch (error) {
        const fault = error instanceof Fault ? error : new Fault('UNDERSTANDING_STORAGE_UNAVAILABLE', 503);
        message.respondError(fault.status, fault.code, Buffer.from(JSON.stringify({ code: fault.code })));
      }
    } });
  }
  await nc.flush();
  return service;
}
export function requestFrom(nc: NatsConnection, cfg: Config) {
  return async (subject: string, input: unknown) => {
    const bytes = Buffer.from(JSON.stringify(input));
    if (bytes.length > (nc.info?.max_payload ?? maxRequestBytes)) throw new Fault('DEPENDENCY_REQUEST_TOO_LARGE', 413);
    let message;
    try { message = await nc.request(subject, bytes, { timeout: cfg.requestTimeoutMs }); }
    catch { throw new Fault('DEPENDENCY_UNAVAILABLE', 503, true); }
    if (message.data.byteLength > cfg.maxResultBytes) throw new Fault('DEPENDENCY_RESULT_TOO_LARGE', 413);
    const error = message.headers?.get('Nats-Service-Error');
    if (error) {
      const status = Number(message.headers?.get('Nats-Service-Error-Code'));
      const safe = /^[A-Z0-9_]{1,64}$/.test(error) ? error : 'DEPENDENCY_REJECTED';
      throw new Fault(safe, status || 502, status >= 500 || status === 429);
    }
    return decode(message.data);
  };
}
export function publisher(nc: NatsConnection, cfg: Config) {
  const stream = nc.jetstream({ timeout: cfg.requestTimeoutMs });
  return async (event: object, owner: string) => {
    if (!json(event) || !uuid(event.eventId) || !json(event.data) || !uuid(event.data.packetId)) throw new Fault('INVALID_OUTBOX_EVENT', 500);
    const h = headers();
    h.set('Brai-Owner-Id', owner);
    h.set('Brai-Intake-Packet-Id', event.data.packetId);
    const ack = await stream.publish(ingress, Buffer.from(JSON.stringify(event)), {
      msgID: event.eventId, headers: h, expect: { streamName: 'BRAI_INTAKE_INGRESS_V1' },
    });
    if (ack.stream !== 'BRAI_INTAKE_INGRESS_V1') throw new Fault('INVALID_PUBLISH_ACK', 502);
  };
}
