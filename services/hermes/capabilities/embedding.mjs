// ABOUTME: Строит вектор текста через существующий порт Local AI.
// ABOUTME: Принимает ответ только от закреплённой модели и операции.
import { randomUUID } from 'node:crypto';

/** Связывает модель и владельца с запросом. Вызов принимает только текст и его назначение. */
export function createEmbed(request, model, ownerId, timeout, signal) {
  const { modelId, revision, profileId } = model;
  return async (text, purpose) => {
    const requestId = randomUUID();
    const operationId = randomUUID();
    const result = await request('brai.local_ai.v1.invoke.embed', {
      requestId, operationId, ownerId, purpose, texts: [text],
      deadlineAt: new Date(Date.now() + timeout).toISOString(), model: { modelId, revision, profileId },
    }, signal, timeout);
    if (result?.requestId !== requestId || result.operationId !== operationId || result.vectors?.length !== 1
      || result.model?.modelId !== modelId || result.model.revision !== revision || result.model.profileId !== profileId) {
      throw new Error('CATALOG_EMBED_RESULT_INVALID');
    }
    return result.vectors[0];
  };
}
