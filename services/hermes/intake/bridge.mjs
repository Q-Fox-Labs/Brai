// ABOUTME: Обменивается с Приёмом от имени установленных Telegram gateway.
// ABOUTME: Адреса NATS и соответствие типов издателям задаёт мост, а не входящий пакет.
import {createHash} from 'node:crypto';

export const subjects = {
  hermes: 'brai.hermes.intake.v1.hermes.submit',
  deliver: 'brai.hermes.intake.v1.deliver.submit',
  ensure: 'brai.channels.v1.telegram.ensure.telegram_gateway',
  check: 'brai.channels.v1.delivery.check.telegram_delivery',
  packet: 'brai.intake.v1.get.telegram',
  inbox: 'brai.inbox.v1.get.hermes_bridge',
  vision: 'brai.hermes.v1.intake.describe_image',
  status: 'brai.hermes.intake.v1.status',
};
const stream = 'BRAI_INTAKE_INGRESS_V1';
const publishers = new Map([
  ['message.incoming', new Set(['telegram'])],
  ['message.outgoing', new Set(['hermes'])],
  ['operation.result', new Set(['hermes_result', 'delivery_result'])],
]);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const json = value => Buffer.from(JSON.stringify(value));
export function requireWire(condition) {
  if (!condition) throw Error('INVALID_BRIDGE_MESSAGE');
}
function object(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }

export function createBridge(nc, {requestTimeoutMs}, gateway) {
  const js = nc.jetstream();
  async function request(subject, body) {
    const response = await nc.request(subject, json(body), {timeout: requestTimeoutMs});
    const status = response.headers?.get('Nats-Service-Error-Code');
    const reason = response.headers?.get('Nats-Service-Error');
    if (status || reason) {
      if (subject === subjects.check && [['409','DISABLED'],['403','FORBIDDEN'],['409','DESTINATION_CONFLICT']]
          .some(([code, label]) => status === code && reason === label)) {
        const body = response.json();
        if (body.code === reason && body.retryable === false) return {allowed:false};
      }
      throw Error('OWNER_REFUSED');
    }
    const result = response.json();
    requireWire(object(result));
    return result;
  }

  async function reverse(binding, method, params) {
    if (method === 'telegram.ensure') {
      requireWire(params.sourceRef?.botId === binding.botId && params.sourceId === 'telegram');
      return request(subjects.ensure, params);
    }
    if (method === 'delivery.check') {
      const result = await request(subjects.check, params);
      if (result.allowed === false) return {allowed:false};
      requireWire(result.allowed === true && result.credentialsRef === binding.credentialsRef &&
        result.destinationHash === params.destinationHash && result.resolutionId === params.resolutionId);
      return result;
    }
    if (method !== 'publish') throw Error('UNKNOWN_BRIDGE_METHOD');
    const {event} = params;
    requireWire(object(event) && event.version === 1 && uuid.test(event.ownerId) &&
      typeof event.eventId === 'string' && event.eventId.length > 0 &&
      publishers.get(event.type)?.has(event.source));
    if (event.type !== 'operation.result') {
      requireWire(event.data?.sourceRef?.botId === binding.botId);
    } else {
      // Приём повторно сверяет принадлежность, ожидаемого исполнителя и результат по operationId.
      const result = event.data?.result;
      requireWire(typeof event.data?.operationId === 'string' && typeof event.data.packetId === 'string');
      if (result?.telegram) requireWire(result.telegram.botId === binding.botId);
    }
    const body = json(event);
    // Повтор одинаковых байтов безопасен. Конфликтующий вариант доходит до проверки владельца Приёма.
    const msgID = createHash('sha256').update(event.source).update('\0').update(body).digest('hex');
    const ack = await js.publish('brai.intake.v1.ingress.' + event.source, body, {
      msgID, expect: {streamName: stream}, timeout: requestTimeoutMs,
    });
    requireWire(ack.stream === stream && Number.isSafeInteger(ack.seq) && ack.seq > 0);
    return {stream: ack.stream, seq: ack.seq, duplicate: ack.duplicate === true};
  }

  async function submit(kind, job) {
    requireWire(object(job) && uuid.test(job.ownerId) && uuid.test(job.packetId) &&
      job.provenance?.packetId === job.packetId && job.event?.ownerId === job.ownerId &&
      job.operationId?.startsWith(job.packetId + '/' + kind + '/') &&
      job.event.type === (kind === 'hermes' ? 'message.incoming' : 'message.outgoing'));
    const botId = job.event.data?.sourceRef?.botId;
    requireWire(typeof botId === 'string' && botId === job.context?.destination?.botId);
    const reply = await gateway(botId, kind + '.submit', job);
    requireWire(reply?.accepted === true && reply.operationId === job.operationId && reply.ownerId === job.ownerId &&
      reply.provenance?.packetId === job.packetId && reply.provenance?.inputHash === job.provenance.inputHash &&
      reply.provenance?.materialId === job.provenance.materialId && reply.provenance?.revision === job.provenance.revision &&
      typeof reply.receiptRef === 'string' && reply.receiptRef.length > 0);
    return reply;
  }

  return {reverse, submit, getPacket: params => request(subjects.packet, params),
    getInbox: params => request(subjects.inbox, params)};
}
