// ABOUTME: Передаёт запросы уведомлений NATS Services по схеме владельца.
// ABOUTME: Пользователя задаёт только проверенная серверная сессия; ошибки не раскрывают детали.
import { schemaRequest } from "./schema-request";
import { GatewayError } from "./gateway";
import type { AlertPage, AlertSummary, AlertNotification } from "../lib/alerts-types";
export const alertsSchema = "https://brai.app/schemas/alerts/messages.schema.json#/definitions/";
type Operation = "list" | "get" | "summary" | "read" | "read_all";
const dto = { list: "list", get: "get", summary: "summary", read: "read", read_all: "readAll" };
const statuses: Record<string, number> = { INVALID_ARGUMENT: 400, INVALID_CURSOR: 400, REQUEST_TOO_LARGE: 413,
 RESULT_TOO_LARGE: 413, NOT_FOUND: 404, EVENT_ID_CONFLICT: 409, UNKNOWN_TYPE: 400, BUSY: 503,
 DATABASE_UNAVAILABLE: 503, DEADLINE_EXCEEDED: 504, INTERNAL: 500 };
const contract = { schema: alertsSchema, errorSchema: alertsSchema + "error", statuses };
/** Проверяет схему владельца и передаёт запрос либо идемпотентную команду. */
export function alertsRequest<T = AlertSummary>(operation: Operation, body: object): Promise<T> {
 const kind = operation === "read" || operation === "read_all" ? "command" : "query";
 return schemaRequest<T>(contract, dto[operation], `brai.alerts.v1.${kind}.${operation}`, body);
}
/** Читает страницу текущего аккаунта; неизвестные и повторные query-поля запрещены. */
export function listAlerts(userId: string, parameters: URLSearchParams): Promise<AlertPage> {
 const body: Record<string, unknown> = { user_id: userId }, seen = new Set<string>();
 for (const [key, value] of parameters) {
  if (seen.has(key) || !["limit", "cursor"].includes(key)) throw new GatewayError(400, "INVALID_ARGUMENT");
  seen.add(key);
  if (key === "limit") {
   if (!/^[0-9]+$/.test(value)) throw new GatewayError(400, "INVALID_ARGUMENT");
   body.limit = Number(value);
  } else body.cursor = value;
 }
 return alertsRequest<AlertPage>("list", body);
}
/** Получает одну доступную личную или общую запись, не меняя отметку прочтения. */
export const getAlert = (userId: string, serviceId: string, id: string) => alertsRequest<{ notification: AlertNotification }>("get", { user_id: userId, service_id: serviceId, id });
