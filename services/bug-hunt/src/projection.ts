// ABOUTME: Строит локальные и модельные текстовые проекции наблюдения.
 // ABOUTME: Не отправляет данные и не считает модельный текст доверенным.
import { createHash } from "node:crypto";
import type { Observation } from "./contracts.js";

export type ReportTarget="DEV"|"RELEASE"|"PROD"|"unspecified"|"mixed";

/** Старые обращения могут называть несколько контуров. Такое указание требует проверки. */
/** Контур из явной квитанции нельзя заменить косвенным свидетельством. */
export function deploymentTarget(observation:Observation) {
 const revision = /^(DEV|RELEASE|PROD)@[a-zA-Z0-9][a-zA-Z0-9._-]*$/.exec(observation.deployment_revision ?? "");
 return revision?.[1] as "DEV"|"RELEASE"|"PROD"|undefined;
}
// Строчное release часто обозначает команду. Учитываем его как установку только в явном контексте.
function environments(text:string) {
 const names=new Set(text.match(/\b(?:DEV|RELEASE|PROD)\b/g)??[]);
 for(const match of text.matchAll(/(?:^|[\s(])(?:в|на|из|контур(?:а|е)?|установк[ае]|in|on|from)\s+(?:the\s+)?(dev|release|prod)(?=$|[\s,.:;)])/giu))
  names.add(match[1].toUpperCase());
 return names;
}
function declaredTarget(observation:Observation):ReportTarget {
 const deployment=deploymentTarget(observation);
 if(deployment)return deployment;
 const text=[observation.title,observation.operation].join(" ");
 const mentioned=environments(text);
 if(mentioned.size!==1)return mentioned.size?"mixed":"unspecified";
 return [...mentioned][0] as ReportTarget;
}

// Контекст может запретить вывод по чужой установке, но сам по себе не выбирает версию.
function mentions(o:Observation){
 return environments([o.observed,o.expected,o.steps,o.diagnostic_text,o.deployment_revision].join(" "));
}
export function reportTarget(o:Observation):ReportTarget {
 const declared=declaredTarget(o);

 const names=mentions(o);
 // Отдельное название чужой установки в действии требует сверки даже при наличии ревизии.
 const subject=environments([o.title,o.operation].join(" "));
 if(subject.size===1)names.add([...subject][0]);
 // Заголовок сравнения может называть несколько установок. Отдельно проверяем место самого действия.
 for(const name of environments(o.operation??""))names.add(name);
 if(declared!=="unspecified")names.add(declared);
 return names.size>1?"mixed":declared;
}

/** Даже косвенное упоминание установки требует сверки с источником операции. */
export function reviewLocation(o:Observation) {
 if(reportTarget(o)!=="unspecified")return;
 const [name]=mentions(o);
 return name as "DEV"|"RELEASE"|"PROD"|undefined;
}

/** A reported location directs a reviewer to evidence. It cannot assign an installation. */
export function observedTargetHint(observation:Observation):"DEV"|"RELEASE"|"PROD"|undefined {
 if(reportTarget(observation)!=="unspecified")return;
 const observed=observation.observed?.trim()??"";
 const location=/^(?:На|на|В|в|On|on|In|in)\s+(?:the\s+|контуре\s+|установке\s+)?(DEV|RELEASE|PROD)(?=[\s,:])/u.exec(observed);
 if(!location || new Set(observed.match(/\b(?:DEV|RELEASE|PROD)\b/g)).size!==1)return;
 return location[1] as "DEV"|"RELEASE"|"PROD";
}

export const EMBEDDING_MODEL = { modelId: "embeddinggemma-2-q8", revision: "bfcd298762cc34d0357ece5ebdd31791a3a374d8", profileId: "embeddinggemma2_llama_cpp" } as const;
export const PROJECTION_VERSION = "1";
export const GENERATION = "gemma2-symmetric-v1";
export const EXTERNAL_PROJECTION_POLICY = "technical-fields-v1";

const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const normalize = (text: string) => text.replace(/\r\n/g, "\n");
const searchFields = ["title", "operation", "expected", "observed", "steps", "diagnostic_text", "component_id", "component_version", "commit_sha", "deployment_revision", "error_code"] as const;
const exactFields = ["run_id", "component_id", "component_version", "commit_sha", "deployment_revision", "operation", "error_code", "expected", "observed", "steps", "diagnostic_text"] as const;
const modelFields = ["title", "component_id", "operation", "component_version", "commit_sha", "deployment_revision", "expected", "observed", "error_code"] as const;

// AIDEV-NOTE: Общий guard известных форм применяется и к ручному state, и к автоматическим полям.
const sensitiveModelText = /(?:\b[a-z][a-z\d+.-]*:\/\/|\bwww\.|\b(?:bearer|basic)\s+\S+|-----BEGIN [^-]*PRIVATE KEY-----|\bsk[-_][a-z\d_-]{16,}|\b(?:AKIA|ASIA)[a-z\d]{16}\b|\bgh[pousr]_[a-z\d_]{20,}|\beyJ[a-z\d_-]+\.[a-z\d_-]+\.[a-z\d_-]+|\b[\w.+-]{1,254}@[\w.-]{1,253}\.[a-z]{2,63}\b|(?:^|[^\p{L}\p{N}_])@[a-z\d_]{3,}|\+\d[\d ()-]{7,}\d|\b(?:\d{1,3}\.){3}\d{1,3}\b|\b[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}\b)/iu;
const sensitiveAssignmentKey = /(?:password|passwd|passphrase|token|secret|api[_-]?key|authorization|cookie|private[_-]?key|telegram[_-]?id|owner[_-]?id|user[_-]?id|principal[_-]?id|actor[_-]?id|installation[_-]?id|user[_-]?name|full[_-]?name|пароль|токен|секрет|фамилия|телефон|^имя$|^name$)/iu;

/** Находит известные чувствительные формы, включая env/JSON ключи с префиксами. */
function hasSensitiveModelText(text: string): boolean {
 if (sensitiveModelText.test(text)) return true;
 // AIDEV-NOTE: Ключ сначала выделяется целиком; вложенные wildcard вокруг secret дают избыточный backtracking.
 for (const match of text.matchAll(/(?<![\p{L}\p{N}_-])["']?([\p{L}\p{N}_-]+)["']?\s*[:=](?=\s*\S)/gu)) {
  if (sensitiveAssignmentKey.test(match[1])) return true;
 }
 return false;
}

/** Формирует полный текст локального поиска без удаления чисел и отрицаний. */
export function searchProjection(observation: Observation): string {
 return searchFields.flatMap(field => {
  const value = observation[field];
  return typeof value === "string" ? [field + ": " + normalize(value)] : [];
 }).join("\n");
}

/** Строит scoped сигнатуру; для совпадения требуется сравнить также canonical. */
export function exactSignature(installationId: string, ownerId: string, observation: Observation): { hash: string; canonical: string } | null {
 if (!observation.component_id?.trim() || observation.component_id.trim().toLowerCase() === "unknown" ||
  ![observation.component_version, observation.commit_sha, observation.deployment_revision].some(value => typeof value === "string" && value.trim() && value.trim().toLowerCase() !== "unknown")) return null;
 const values: Record<string, string | null | string[]> = {};
 for (const field of exactFields) {
  const value = observation[field];
  if (value !== undefined) values[field] = typeof value === "string" ? normalize(value) : value;
 }
 const target=declaredTarget(observation);
 if(target!=="unspecified")values.target_environment=target;
 values.evidence_artifact_ids = observation.evidence_artifact_ids ?? [];
 const canonical = JSON.stringify({ installationId, ownerId, values });
 return { hash: digest(canonical), canonical };
}

/** Готовит минимальную непроверенную проекцию; явный секрет или URL блокирует её целиком. */
export function modelProjection(observation: Observation): { text: string; hash: string; excluded_fields: string[]; policy_version: string; blocked: boolean } {
 const excluded_fields = Object.keys(observation).filter(field => !(modelFields as readonly string[]).includes(field)).sort();
 const text = modelFields.flatMap(field => {
  const value = observation[field];
  return typeof value === "string" ? [field + ": " + normalize(value)] : [];
 }).join("\n");
 // AIDEV-NOTE: Проверка блокирует обнаруженные признаки, но не гарантирует отсутствие личных данных.
 const blocked = hasSensitiveModelText(text);
 const safeText = blocked ? "" : text;
 return { text: safeText, hash: digest(safeText), excluded_fields, policy_version: PROJECTION_VERSION, blocked };
}

/** Готовит технические поля по принятой политике, не изменяя исходное наблюдение. */
export function prepareExternalProjection(observation: Observation, excludedIdentifiers: readonly string[] = []) {
 const fields = [...modelFields, "steps"] as const;
 const excluded = new Set(Object.keys(observation).filter(field => !(fields as readonly string[]).includes(field)));
 const parts: string[] = [];
 let hasDescription = false;
 // AIDEV-NOTE: Это ограниченная техническая проекция, а не доказательство анонимности свободного текста.
 // Известный чувствительный фрагмент исключает всё поле, чтобы не сохранять часть credential.
 for (const field of fields) {
  const value = observation[field];
  if (typeof value !== "string" || !value.trim()) continue;
  if (hasSensitiveModelText(value) || excludedIdentifiers.some(id => id.length > 0 && value.includes(id))) { excluded.add(field); continue; }
  parts.push(field + ": " + normalize(value));
  if (["title", "operation", "expected", "observed", "steps"].includes(field)) hasDescription = true;
 }
 if (!hasDescription) return null;
 return { text: parts.join("\n"), excluded_fields: [...excluded].sort(), policy_version: EXTERNAL_PROJECTION_POLICY };
}

/** Делит текст по UTF-16 offsets, не разрезая пары surrogate; покрытие явно учитывает пределы. */
export function chunkText(text: string): { chunks: { index: number; start: number; end: number; text: string; hash: string }[]; coverage: "complete" | "partial"; total_chars: number; covered_chars: number } {
 const chunks: { index: number; start: number; end: number; text: string; hash: string }[] = [];
 let start = 0, end = 0, chunkBytes = 0, sourceBytes = 0;
 while (end < text.length && chunks.length < 64) {
  const codePoint = text.codePointAt(end)!;
  const width = codePoint > 0xffff ? 2 : 1;
  const bytes = Buffer.byteLength(text.slice(end, end + width), "utf8");
  if (sourceBytes + bytes > 65536) break;
  if (chunkBytes + bytes > 1200) {
   const part = text.slice(start, end);
   chunks.push({ index: chunks.length, start, end, text: part, hash: digest(part) });
   start = end;
   chunkBytes = 0;
   continue;
  }
  end += width;
  chunkBytes += bytes;
  sourceBytes += bytes;
 }
 if (end > start && chunks.length < 64) {
  const part = text.slice(start, end);
  chunks.push({ index: chunks.length, start, end, text: part, hash: digest(part) });
 }
 return { chunks, coverage: end === text.length ? "complete" : "partial", total_chars: text.length, covered_chars: end };
}

/** Принимает только конечный нормированный 768-мерный вектор; иначе выдаёт безопасную ошибку. */
export function validateEmbedding(value: unknown): asserts value is number[] {
 if (!Array.isArray(value) || value.length !== 768 || !value.every(x => typeof x === "number" && Number.isFinite(x))) throw new Error("INVALID_EMBEDDING");
 const norm = Math.hypot(...value);
 if (!Number.isFinite(norm) || norm === 0 || Math.abs(norm - 1) > 0.001) throw new Error("INVALID_EMBEDDING");
}
