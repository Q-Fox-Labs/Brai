// ABOUTME: Получает проверенное описание готового изображения из личного процесса Hermes.
// ABOUTME: Передаёт только ссылку на материал и идентификаторы, без байтов или параметров провайдера.
import { Fault, json, profileAllowsExternalModel, saneText, stableId, type Attachment, type Input, type Representation } from './contract.js';

export const visionSubject = 'brai.hermes.v1.intake.describe_image';
export function isVisionImage(mimeType: string): boolean {
  return ['image/png', 'image/jpeg', 'image/webp'].includes(mimeType);
}
type Request = (subject: string, body: Record<string, unknown>) => Promise<unknown>;

export async function describeImage(input: Input, attachment: Attachment, sha256: string, request: Request): Promise<Representation> {
  if (!isVisionImage(attachment.mimeType) || !profileAllowsExternalModel(input) || !input.profileId || input.profileGeneration === null ||
      !/^[0-9a-f]{64}$/.test(sha256)) throw new Fault('VISION_SCOPE_UNAVAILABLE');
  const operationId = stableId(['profile-vision.v1', input.ownerId, input.profileId, input.profileGeneration,
    input.provenance.packetId, input.provenance.inputHash, attachment.artifactId, sha256]);
  const body = { ownerId: input.ownerId, profileId: input.profileId, profileGeneration: input.profileGeneration,
    packetId: input.provenance.packetId, sourceEventId: input.sourceEventId, inboxRef: input.inboxRef,
    operationId, revision: input.provenance.revision, artifactId: attachment.artifactId, sha256 };
  const result = await request(visionSubject, body);
  if (!json(result)) throw new Fault('VISION_PROTOCOL_INVALID');
  if (result.state === 'pending') throw new Fault('VISION_PENDING', 503, true);
  if (result.state === 'unavailable' || result.state === 'unknown') {
    const code = typeof result.code === 'string' && /^VISION_[A-Z_]+$/.test(result.code) ? result.code : 'VISION_UNAVAILABLE';
    throw new Fault(code, 422);
  }
  if (result.state !== 'succeeded' || result.operationId !== operationId || result.artifactId !== attachment.artifactId ||
      result.sha256 !== sha256 || result.handler !== 'hermes.profile-vision.v1' || result.model !== 'gpt-6.1-terra' ||
      !saneText(result.text) || !result.text.trim() || typeof result.responseId !== 'string' || !result.responseId.trim()) {
    throw new Fault('VISION_PROTOCOL_INVALID');
  }
  return { kind: 'image_description', artifactId: attachment.artifactId, text: result.text, sha256,
    handler: result.handler, model: result.model, downstreamId: result.responseId };
}
