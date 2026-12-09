// ABOUTME: Выполняет одиночный NATS-запрос Web к сервису с парными схемами запроса и ответа.
// ABOUTME: Проверяет размеры, UTF-8 и соответствие ошибки заголовкам сервиса.
import { valid } from "./contracts";
import { GatewayError, natsConnection } from "./gateway";

interface ServiceContract {
 schema: string;
 errorSchema: string;
 statuses: Readonly<Record<string, number>>;
}

export async function schemaRequest<T>(contract: ServiceContract, dto: string, subject: string, body: object): Promise<T> {
 const schema = contract.schema + dto;
 if (!valid(schema + "Request", body)) throw new GatewayError(400, "INVALID_ARGUMENT");
 const bytes = Buffer.from(JSON.stringify(body));
 if (bytes.length > 64 * 1024) throw new GatewayError(413, "REQUEST_TOO_LARGE");

 let reply;
 try {
  const nc = await natsConnection();
  if (nc.isClosed() || nc.isDraining()) throw new GatewayError(503, "UNAVAILABLE");
  reply = await nc.request(subject, bytes, { timeout: 10_000 });
 } catch (error) {
  if (error instanceof GatewayError) throw error;
  if ((error as { code?: string })?.code === "TIMEOUT") throw new GatewayError(504, "DEADLINE_EXCEEDED");
  throw new GatewayError(503, "UNAVAILABLE");
 }

 if (reply.data.byteLength > 512 * 1024) throw new GatewayError(502, "BAD_REPLY");
 let value: unknown;
 try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(reply.data)); }
 catch { throw new GatewayError(502, "BAD_REPLY"); }

 const headers = reply.headers;
 if (headers?.has("Nats-Service-Error") || headers?.has("Nats-Service-Error-Code")) {
  if (!valid(contract.errorSchema, value)) throw new GatewayError(502, "BAD_REPLY");
  const { code } = value as { code: string };
  const status = contract.statuses[code];
  if (!status || headers.get("Nats-Service-Error") !== code || headers.get("Nats-Service-Error-Code") !== String(status)) {
   throw new GatewayError(502, "BAD_REPLY");
  }
  throw new GatewayError(status, code);
 }
 if (!valid(schema + "Response", value)) throw new GatewayError(502, "BAD_REPLY");
 return value as T;
}
