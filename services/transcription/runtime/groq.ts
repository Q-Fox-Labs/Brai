// ABOUTME: Формулирует единый выбор маршрута внешней расшифровки и локального резерва.
// ABOUTME: Запрет замены закреплённых моделей сохраняется для прежних запросов.
export const groqSelector = Object.freeze({
  modelId: 'whisper-large-v3-turbo', revision: 'v3', profileId: 'groq',
});

/** Только отдельный запрос с явным маршрутом разрешает внешний вызов. */
export function groqFirst(request: any): boolean {
  return request.requestedModel?.route === 'groq_first' && request.policySnapshot?.externalEnabled === true;
}
