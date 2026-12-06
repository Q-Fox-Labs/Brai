// ABOUTME: Закрепляет запрос за текущей сессией и передаёт статус мутации без текста upstream.
import { useCallback, useEffect, useRef } from "react";

const messages: Record<string, string> = {
  FORBIDDEN: "У вашего аккаунта нет доступа к этому действию.",
  NOT_FOUND: "Наблюдение недоступно.",
  REVISION_CONFLICT: "Карточку уже изменили. Проверьте текущее состояние перед сохранением.",
  INVALID_ARGUMENT: "Проверьте значения полей и повторите.",
  INVALID_CURSOR: "Очередь изменилась. Обновите список.",
  CURSOR_STALE: "Данные изменились. Обновите список или начните поиск заново.",
  INDEX_NOT_READY: "Поисковый индекс ещё готовится. Попробуйте позже.",
  PROCESSING_PENDING: "Обработка ещё идёт. Попробуйте позже.",
  BUSY: "Сервис занят. Попробуйте позже.",
  RESULT_TOO_LARGE: "Не удалось загрузить страницу из-за объёма данных.",
  UNAUTHENTICATED: "Войдите в аккаунт заново.",
  ACCOUNT_CHANGED: "Аккаунт сменился. Откройте раздел заново.",
  MANUAL_DISABLED: "Ручной запуск проверки отключён.",
  POLICY_FORBIDDEN: "Для вашего аккаунта проверка недоступна.",
  PAUSED: "Проверки приостановлены.",
};

export class BugHuntError extends Error {
  readonly code: string;
  readonly outcome?: string;

  constructor(code: string, outcome?: string) {
    super(messages[code] ?? "Bug Hunt временно недоступен. Попробуйте ещё раз.");
    this.code = code;
    this.outcome = outcome;
  }
}

export type BugHuntRequest = <T>(operation: string, input?: unknown, signal?: AbortSignal) => Promise<T>;

export function useBugHuntApi(userId: string, onUnauthorized: () => void): BugHuntRequest {
  const unauthorized = useRef(onUnauthorized);
  useEffect(() => { unauthorized.current = onUnauthorized; }, [onUnauthorized]);
  return useCallback(async function request<T>(operation: string, input: unknown = {}, signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await fetch("/api/bug-hunt?operation=" + operation, {
        method: "POST", cache: "no-store", signal,
        headers: { "content-type": "application/json", "x-brai-user": userId },
        body: JSON.stringify(input),
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      throw new BugHuntError("CONNECTION_LOST");
    }
    if (response.status === 401 && !signal?.aborted) unauthorized.current();
    const result = await response.json().catch(() => { throw new BugHuntError("BAD_REPLY"); });
    if (!response.ok) throw new BugHuntError(result.code, result.outcome);
    return result;
  }, [userId]);
}
