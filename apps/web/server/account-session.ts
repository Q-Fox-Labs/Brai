// ABOUTME: Подтверждает сессию нового документа до первой разметки рабочего экрана.
// ABOUTME: Передаёт клиенту только идентичность; токены и cookie остаются на сервере.
import { requireSession, telegramIdentity, type SessionScope } from "./auth";
import { GatewayError } from "./gateway";

export type AccountUser = { id: string; name?: string; role?: "creator" | "admin" | "user" | "guest"; status?: "provisioning" | "active" | "blocked"; telegramId?: string | null; profileId?: string | null; email?: string; agentOwnerId?: string | null };
export type AccountSession =
  | { status: "authenticated"; user: AccountUser }
  | { status: "anonymous" }
  | { status: "unavailable" };

/** Читает сессию владельца без кэша; временный отказ отличает от отсутствия входа. */
export async function loadAccountSession(headers: Headers, scope?: SessionScope): Promise<AccountSession> {
  if (!headers.get("cookie")) return { status: "anonymous" };
  try {
    const request = new Request(new URL("/api/auth/session", process.env.WEB_ORIGIN ?? "http://localhost"), { headers });
    const { user } = await requireSession(request, scope);
    return { status: "authenticated", user: publicUser(user) };
  } catch (error) {
    return { status: error instanceof GatewayError && error.status === 401 ? "anonymous" : "unavailable" };
  }
}
/** Возвращает разрешённые поля идентичности без данных сессии. */
export function publicUser(user: Awaited<ReturnType<typeof requireSession>>["user"]): AccountUser {
 if (telegramIdentity() && user.role === "admin") return { id: user.id, name: user.name?.trim() || "Пользователь", role: user.role, status: user.status };
 const identity = telegramIdentity() || (user.role !== undefined && user.status !== undefined);
 return identity ? { id: user.id, name: user.name?.trim() || "Пользователь", role: user.role, status: user.status, telegramId: user.telegramId ?? null, profileId: user.profileId ?? null, agentOwnerId: (user.role === "creator" || user.role === "admin") && user.status === "active" ? user.id : null } : { id: user.id, email: user.email };
}
