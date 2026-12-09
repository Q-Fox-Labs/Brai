// ABOUTME: Запрашивает смысловое саммари через разрешённый профиль Hermes.
// ABOUTME: Не использует общий ключ провайдера и не отправляет материал напрямую внешнему API.
import { Fault, json, profileAllowsExternalModel, saneText, sha, stable, stableId, type Input, type Representation, type Summary } from './contract.js';

export const summarySubject = 'brai.hermes.v1.intake.summarize_material';
type Request = (subject: string, input: unknown) => Promise<unknown>;

/** Читает результат узкой профильной операции и сверяет его с переданным материалом. */
export async function summarize(input: Input, representations: Representation[], request: Request): Promise<Summary> {
  if (!profileAllowsExternalModel(input) || !input.profileId || input.profileGeneration === null) throw new Fault('SUMMARY_SCOPE_REJECTED', 403);
  const material = representations.map(({ kind, text, artifactId, sha256 }) =>
    ({ kind, text, artifactId, ...(sha256 ? { sha256 } : {}) }));
  const materialHash = sha(stable(material));
  const { packetId, revision, inputHash } = input.provenance;
  const operationId = stableId(['profile-summary.v1', input.ownerId, input.profileId, input.profileGeneration,
    packetId, inputHash, materialHash]);
  const result = await request(summarySubject, { ownerId: input.ownerId, profileId: input.profileId,
    profileGeneration: input.profileGeneration, packetId, sourceEventId: input.sourceEventId,
    inboxRef: input.inboxRef, revision, operationId, material });
  if (!json(result)) throw new Fault('SUMMARY_PROTOCOL_INVALID', 502);
  if (result.state === 'pending') throw new Fault('SUMMARY_PENDING', 503, true);
  if (result.state === 'unknown') throw new Fault('SUMMARY_OUTCOME_UNKNOWN', 409);
  if (result.state === 'unavailable') {
    const code = typeof result.code === 'string' && /^SUMMARY_[A-Z_]{1,56}$/.test(result.code)
      ? result.code : 'SUMMARY_UNAVAILABLE';
    throw new Fault(code, 422);
  }
  if (result.state !== 'succeeded' || result.operationId !== operationId || result.materialHash !== materialHash ||
      result.model !== 'gpt-6.1-terra' || result.handler !== 'hermes.profile-summary.v1' ||
      !saneText(result.responseId) || !result.responseId.trim() || !saneText(result.title) || !result.title.trim() ||
      !saneText(result.short) || !result.short.trim() || !saneText(result.detailed) || !result.detailed.trim()) {
    throw new Fault('SUMMARY_PROTOCOL_INVALID', 502);
  }
  return { title: result.title, short: result.short, detailed: result.detailed, handler: result.handler,
    model: result.model, downstreamId: result.responseId };
}
