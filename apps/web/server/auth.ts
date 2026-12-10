// ABOUTME: Проверяет сессию Better Auth через NATS и передаёт cookie без раскрытия токена браузеру.
// ABOUTME: Ошибки сервиса закрывают доступ; мутации требуют канонического Origin.
import { isIP } from "node:net";
import { serviceDataScope } from "../../../services/auth/contracts/service-data-scope.mjs";
import { valid } from "./contracts";
import { GatewayError, natsConnection } from "./gateway";
export type Role = "creator" | "admin" | "user" | "guest";
export type Session = { session: { id: string; userId: string; expiresAt: string }; user: { id: string; email: string; emailVerified?: boolean; name?: string; role?: Role; status?: "provisioning" | "active" | "blocked"; telegramId?: string | null; profileId?: string | null } };
type AuthReply = { status: number; body: unknown; setCookies: string[] };
export type SessionScope = "admin-storage";
/** Проверяет Origin до мутации; TLS-прокси передаёт явный WEB_ORIGIN. */
export function checkOrigin(request: Request): void {
 const expected = process.env.WEB_ORIGIN ? new URL(process.env.WEB_ORIGIN).origin : new URL(request.url).origin;
 if (request.headers.get("origin") !== expected) throw new GatewayError(403, "ORIGIN", "not-published");
}
/** Выбирает Telegram только при явной настройке экземпляра. */
export function telegramIdentity(): boolean { return process.env.WEB_IDENTITY_MODE === "telegram"; }
/** Один request-reply без автоматического повтора отправки письма или входа. */
export async function authRequest(request: Request, operation: "send-code" | "verify-code" | "session" | "sign-out" | "sso-issue" | "sso-redeem" | "login-code-redeem", body: object = {}): Promise<AuthReply> {
 const headers: Record<string, string> = {};
 for (const name of ["cookie", "origin", "user-agent", "sec-fetch-site"]) {
  const value = request.headers.get(name); if (value) headers[name] = value;
 }
 // AIDEV-NOTE: Включать лишь при закрытом ingress за прокси, который заменяет недоверенный XFF.
 if (process.env.WEB_TRUST_PROXY === "true") {
  const address = request.headers.get("x-forwarded-for")?.split(",").at(-1)?.trim();
  if (address && isIP(address)) headers["x-forwarded-for"] = address;
 }
 const payload = { headers, body };
 const dto = { "send-code": "SendCodeRequest", "verify-code": "VerifyCodeRequest", session: "SessionRequest", "sign-out": "SignOutRequest", "sso-issue": "SsoIssueRequest", "sso-redeem": "SsoRedeemRequest", "login-code-redeem": null }[operation];
 if (dto && !valid(`auth-messages.schema.json#/definitions/${dto}`, payload)) throw new GatewayError(400, "INVALID_ARGUMENT", "not-published");
 if (!dto && (typeof (body as { code?: unknown }).code !== "string" || !/^[0-9A-HJKMNP-TV-Z]{12}$/.test((body as { code: string }).code))) throw new GatewayError(400, "INVALID_ARGUMENT", "not-published");
 try {
  const nc = await natsConnection();
  const reply = await nc.request(`brai.auth.${operation === "login-code-redeem" ? "v2" : "v1"}.${operation}`, Buffer.from(JSON.stringify(payload)), { timeout: 10000 });
  if (operation === "session" && "scope" in body && body.scope === "admin-storage" &&
      reply.headers?.get("Nats-Service-Error-Code") === "400" && reply.headers?.get("Nats-Service-Error") === "INVALID_ARGUMENT") {
   return { status: 200, body: null, setCookies: [] };
  }
  if (reply.headers?.has("Nats-Service-Error") || reply.headers?.has("Nats-Service-Error-Code")) throw new GatewayError(503, "AUTH_UNAVAILABLE", "not-published");
  const result: unknown = JSON.parse(Buffer.from(reply.data).toString());
  if (!valid("auth-messages.schema.json#/definitions/Response", result)) throw new Error("BAD_REPLY");
  if (!result || typeof result !== "object" || !("status" in result) || !("body" in result) || !("setCookies" in result)) throw new Error("BAD_REPLY");
  const data = result as AuthReply;
  if (!Number.isInteger(data.status) || data.status < 200 || data.status > 599 || !Array.isArray(data.setCookies) || !data.setCookies.every(item => typeof item === "string" && !/[\r\n]/.test(item))) throw new Error("BAD_REPLY");
  return data;
 } catch (error) {
  if (error instanceof GatewayError) throw error;
  throw new GatewayError(503, operation === "verify-code" || operation === "login-code-redeem" ? "AUTH_OUTCOME_UNKNOWN" : "AUTH_UNAVAILABLE", "not-published");
 }
}
/** Возвращает проверенную текущую сессию; отсутствие или сбой запрещают доступ. */
export async function requireSession(request: Request, scope?: SessionScope): Promise<Session> {
 let reply = await authRequest(request, "session");
 if (scope === "admin-storage" && telegramIdentity() && reply.status === 200 && reply.body === null && request.headers.has("cookie")) {
  reply = await authRequest(request, "session", { scope });
 }
 if (reply.status !== 200) {
  if (reply.status === 401 || reply.status === 403) throw new GatewayError(401, "UNAUTHORIZED", "not-published");
  throw new GatewayError(503, "AUTH_UNAVAILABLE", "not-published");
 }
 const value = reply.body as Session | null;
 if (!value?.user?.id || !value.session?.id || value.session.userId !== value.user.id || !(Date.parse(value.session.expiresAt) > Date.now())) throw new GatewayError(401, "UNAUTHORIZED", "not-published");
 if ((telegramIdentity() || value.user.role !== undefined) && !["creator", "admin", "user"].includes(value.user.role ?? "")) throw new GatewayError(401, "UNAUTHORIZED", "not-published");
 if (telegramIdentity() && value.user.role === "admin" && (scope !== "admin-storage" || value.user.status !== "active")) throw new GatewayError(401, "UNAUTHORIZED", "not-published");
 if (telegramIdentity() && !["active", "provisioning"].includes(value.user.status ?? "")) throw new GatewayError(401, "UNAUTHORIZED", "not-published");
 return value;
}
/** Проксирует JSON auth с отдельной обработкой всех Set-Cookie; не возвращает сессионный token. */
export function authResponse(reply: AuthReply, body: unknown = reply.body): Response {
 const headers = new Headers({ "Cache-Control": "no-store" });
 for (const cookie of reply.setCookies) headers.append("Set-Cookie", cookie);
 return Response.json(body, { status: reply.status, headers });
}

/** Проверяет привязку клиентского документа к проверенному аккаунту; header не даёт полномочий. */
export async function requireTimerSession(request: Request, eventStream = false): Promise<Session> {
 const session = await requireSession(request);
 const expected = eventStream ? new URL(request.url).searchParams.get("expectedUserId") : request.headers.get("x-brai-user");
 if (!expected || expected !== session.user.id) throw new GatewayError(401, "ACCOUNT_CHANGED", "not-published");
 return session;
}

/** Возвращает личный namespace только из проверенного Auth profile; старый режим сохраняет owner. */
export function personalDataScope(session: Session): string {
 if (!telegramIdentity()) return session.user.id;
 if (session.user.status !== "active") throw new GatewayError(403, "PROFILE_NOT_READY");
 try { return serviceDataScope(session.user.profileId!); }
 catch { throw new GatewayError(401, "UNAUTHORIZED"); }
}
