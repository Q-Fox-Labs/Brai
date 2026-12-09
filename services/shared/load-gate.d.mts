// ABOUTME: Описывает очередь сервисных операций и время, оставшееся для исполнения.
// ABOUTME: Каждый сервис передаёт свои пределы и свой класс ошибки.
export interface GateLimits { deadlineMs: number; active: number; queue: number }
interface OperationContext { deadlineAt: number; signal: AbortSignal; responseBudgetBytes?: number }
export interface LoadGate {
  run<T>(work: (context: OperationContext) => Promise<T>, options?: Partial<OperationContext>): Promise<T>;
  stopAccepting(): void;
  drain(): Promise<void>;
}
export function createServiceLoadGate(
  limits: GateLimits, Fault: new (code: "BUSY" | "DEADLINE_EXCEEDED") => Error, options?: Partial<GateLimits>,
): LoadGate;
