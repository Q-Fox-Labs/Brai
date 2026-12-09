// ABOUTME: Передаёт пользовательское чтение истории по публичным схемам владельца.
// ABOUTME: Идентичность задаёт серверная сессия; браузер не выбирает scope или NATS subject.
import { schemaRequest } from "./schema-request";
import { GatewayError } from "./gateway";
const schema = "https://brai.invalid/contracts/history/v1/messages.schema.json#/definitions/";
const filters = new Set(["source", "category_id", "type_id", "actor_id", "object_type", "object_id", "occurred_from", "occurred_to"]);
const errorStatuses: Record<string, number> = {
 INVALID_ARGUMENT: 400, INVALID_CURSOR: 400, NOT_FOUND: 404, EVENT_ID_CONFLICT: 409,
 REQUEST_TOO_LARGE: 413, RESULT_TOO_LARGE: 413, BUSY: 503, DATABASE_UNAVAILABLE: 503,
 DEADLINE_EXCEEDED: 504, INTERNAL: 500,
};
const contract = { schema, errorSchema: schema + "serviceError", statuses: errorStatuses };
function query(name: "list" | "get", body: object): Promise<unknown> {
 return schemaRequest(contract, name, `brai.history.v1.query.${name}`, body);
}
/** Читает одну страницу текущего пользователя; неизвестные и повторные query-поля запрещены. */
export async function listHistory(userId: string, parameters: URLSearchParams): Promise<unknown> {
 const body: Record<string, unknown> = { user_id: userId };
 const selected: Record<string, unknown> = {}, seen = new Set<string>();
 for (const [key, value] of parameters) {
  if (seen.has(key) || (!filters.has(key) && key !== "limit" && key !== "cursor")) throw new GatewayError(400, "INVALID_ARGUMENT");
  seen.add(key);
  let parsed: string | number = value;
  if (["category_id", "type_id", "limit"].includes(key)) {
   if (!/^[0-9]+$/.test(value)) throw new GatewayError(400, "INVALID_ARGUMENT");
   parsed = Number(value);
  }
  if (filters.has(key)) selected[key] = parsed; else body[key] = parsed;
 }
 if (Object.keys(selected).length) body.filters = selected;
 return query("list", body);
}
/** Получает событие по двум частям ключа; чужая строка остаётся NOT_FOUND владельца. */
export async function getHistory(userId: string, source: string, id: string): Promise<unknown> {
 return query("get", { user_id: userId, source, id });
}
