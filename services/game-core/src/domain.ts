// ABOUTME: Задаёт типы обработчиков GameCore, ошибки и правила совместимости.
// ABOUTME: Публикация событий использует отдельный интерфейс чтения и подтверждения.
import { validateSchema, type Element, type ElementKind, type EventEnvelope, type Graph, type LinkRole, type Move, type MoveKind, type MoveLink, type OperationContext, type Page, type TimelineItem } from "./contracts.js";

/** Нормативная ошибка сервиса с кодом и признаком допустимости повтора. */
export class GameCoreFault extends Error {
  readonly retryable: boolean;
  constructor(readonly code: import("./contracts.js").ErrorCode) { super(code); this.name = "GameCoreFault"; this.retryable = ["BUSY", "DATABASE_UNAVAILABLE", "DEADLINE_EXCEEDED"].includes(code); }
}
export interface ElementDraft { id?: string; kind: ElementKind; parent_id: string | null; title: string; description: string; result_spec: Record<string, unknown> }
export interface MoveDraft { id?: string; kind: MoveKind; title: string; instructions: string; result_schema: Record<string, unknown> }
export interface LinkDraft { move_id: string; element_id: string; revision_id?: string; role: LinkRole; required?: boolean; position?: number }
export interface GameCoreStore {
  pendingOutbox(limit: number): Promise<Array<{ id: string; subject: string; payload: EventEnvelope }>>;
  markOutboxPublished(id: string): Promise<void>;
}
export interface GameCoreHandlers {
  /** Возвращает зафиксированный пакет существующей попытки постановки. */
  planningPacket?(value: unknown, context?: OperationContext): Promise<unknown>;
  planningBind?(value: unknown, context?: OperationContext): Promise<unknown>;
  planningBuild?(value: unknown, context?: OperationContext): Promise<unknown>;
  planningApply?(value: unknown, context?: OperationContext): Promise<unknown>;
  elementReclassify?(value: unknown, context?: OperationContext): Promise<unknown>;
  planningExpandRepeat?(value: unknown, context?: OperationContext): Promise<unknown>;
  /** Убирает устаревшую приёмку готового артефакта без создания решения человека. */
  resultReviewSkip?(value: unknown, context?: OperationContext): Promise<unknown>;
  /** Только DEV: меняет один статус и пишет аудит, не создавая результатов исполнения. */
  devStatus?(value: unknown, context?: OperationContext): Promise<unknown>;
  structureCreate(value: unknown, context?: OperationContext): Promise<unknown>;
  elementCreate(value: unknown, context?: OperationContext): Promise<Element>;
  elementRevise(value: unknown, context?: OperationContext): Promise<Element>;
  elementGet(value: unknown, context?: OperationContext): Promise<Element>;
  moveCreate(value: unknown, context?: OperationContext): Promise<Move>;
  moveLink(value: unknown, context?: OperationContext): Promise<MoveLink>;
  elementActivate(value: unknown, context?: OperationContext): Promise<Element>;
  graphGet(value: unknown, context?: OperationContext): Promise<Graph>;
  timelineGet(value: unknown, context?: OperationContext): Promise<Page<TimelineItem>>;
  movesAvailable(value: unknown, context?: OperationContext): Promise<{ items: Move[] }>;
  moveClaim(value: unknown, context?: OperationContext): Promise<unknown>;
  moveComplete(value: unknown, context?: OperationContext): Promise<unknown>;
  moveFail(value: unknown, context?: OperationContext): Promise<unknown>;
  ready(): Promise<void>;
}

const parentKind: Record<ElementKind, ElementKind | null> = { level: null, mission: "level", quest: "mission", goal: "quest", task: "goal" };
const childKind: Record<ElementKind, ElementKind | null> = { level: "mission", mission: "quest", quest: "goal", goal: "task", task: null };
/** Возвращает допустимый тип родителя в прежней модели; для корня — null. */
export function hierarchyParent(kind: ElementKind): ElementKind | null { return parentKind[kind]; }
/** Возвращает допустимый тип ребёнка в прежней модели; для листа — null. */
export function hierarchyChild(kind: ElementKind): ElementKind | null { return childKind[kind]; }
/** Проверяет черновик прежней модели; нарушение даёт INVALID_ARGUMENT. */
export function validateElementDraft(draft: ElementDraft): void { if (draft.parent_id === null && draft.kind !== "level") throw new GameCoreFault("INVALID_ARGUMENT"); if (!validateSchema(draft.result_spec)) throw new GameCoreFault("INVALID_ARGUMENT"); }
/** Проверяет JSON Schema результата до записи Хода. */
export function validateMoveDraft(draft: MoveDraft): void { if (!validateSchema(draft.result_schema)) throw new GameCoreFault("INVALID_ARGUMENT"); }
/** Проверяет роль связи Хода и Элемента; недопустимая связь отвергается. */
export function validateLink(move: Move, element: Element, link: LinkDraft): void {
  if (link.role === "accept" || link.role === "launch") { if (move.kind !== "operation") throw new GameCoreFault("INVALID_ARGUMENT"); }
  if (link.revision_id && link.revision_id !== element.current_revision.id) throw new GameCoreFault("CONFLICT");
}
/** Проверяет число детей и приёмок прежней модели; отказ — INVALID_STATE. */
export function canActivate(kind: ElementKind, childCount: number, accepts: number): void { if (kind !== "task" && (childCount < 2 || childCount > 6)) throw new GameCoreFault("INVALID_STATE"); if (accepts !== 1) throw new GameCoreFault("INVALID_STATE"); }
