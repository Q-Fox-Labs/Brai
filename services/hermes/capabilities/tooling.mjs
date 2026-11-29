// ABOUTME: Публикует чтение справочной через доверенные инструменты Hermes.
// ABOUTME: Роль, канал и список инструментов приходят только от сервера.
import { createCatalog } from './catalog.mjs';
import { createEmbed } from './embedding.mjs';

const status = { type: 'string', enum: ['current', 'retired', 'idea'] };
const depth = { type: 'string', enum: ['brief', 'detail', 'technical'] };
const text = { type: 'string', minLength: 1 };
const names = {
  capabilities_search: ['Найди возможности Brai по смыслу задачи и по словам. Для новой задачи передай цель с нужными уточнениями.', { query: text, status }, ['query']],
  capabilities_list: ['Покажи подходящие карточки каталога для вопросов о возможностях Brai. По умолчанию только текущие возможности.',
    { kind: { type: 'string', enum: ['capability', 'scenario', 'article', 'offer'] }, section: text, status }, []],
  capabilities_read: ['Прочти выбранную карточку по ID. Для инструкции выбери detail, для технических сведений technical.', { id: text, depth, status }, ['id']],
};

/** Возвращает контракт каталога для штатного MCP discovery. */
export function capabilityTools() {
  return Object.entries(names).map(([name, [description, properties, required]]) => ({ name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false } }));
}

/** Выполняет чтение в уже проверенном Auth контексте. */
export async function callCapability({ name, args, access, read, request, ownerId, timeout, signal }) {
  if (!Object.hasOwn(names, name)) throw new Error('INVALID_ARGUMENT');
  const [, properties, required] = names[name];
  if (!args || typeof args !== 'object' || Array.isArray(args) || required.some(key => !Object.hasOwn(args, key))
    || Object.entries(args).some(([key, value]) => !Object.hasOwn(properties, key) || typeof value !== 'string'
      || !value.trim() || (properties[key].enum && !properties[key].enum.includes(value)))) throw new Error('INVALID_ARGUMENT');
  const pack = await read();
  const embed = request && Number.isSafeInteger(timeout) && timeout > 0
    ? createEmbed(request, pack.model, ownerId, timeout, signal) : undefined;
  const catalog = createCatalog(pack, access, embed);
  if (name === 'capabilities_search') return { revision: pack.revision, ...await catalog.search(args) };
  if (name === 'capabilities_read') return { revision: pack.revision, entry: catalog.read(args) };
  const entries = catalog.list(args).map(({ id, kind, title, status, section }) => ({ id, kind, title, status, section }));
  return { revision: pack.revision, entries };
}
