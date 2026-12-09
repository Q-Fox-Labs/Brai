// ABOUTME: Настраивает очередь alerts с пределами и ошибками его публичного контракта.
// ABOUTME: Все входы экземпляра используют одну очередь до завершения активных операций.
import { createServiceLoadGate, type GateLimits } from "../../shared/load-gate.mjs";
import { AlertsFault } from "./domain.js";
import { limits } from "../contracts/index.mjs";
export type { LoadGate } from "../../shared/load-gate.mjs";

export function createLoadGate(options: Partial<GateLimits> = {}) {
  return createServiceLoadGate(limits, AlertsFault, options);
}
