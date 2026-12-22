// ABOUTME: Публикует чтение справочной через доверенные инструменты Hermes.
// ABOUTME: Роль, канал и список инструментов приходят только от сервера.
import { createCatalog } from './catalog.mjs';
import { createEmbed } from './embedding.mjs';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const status = { type: 'string', enum: ['current', 'retired', 'idea'] };
const depth = { type: 'string', enum: ['brief', 'detail', 'technical'] };
const text = { type: 'string', minLength: 1 };
const invalid = () => Object.assign(new Error('INVALID_ARGUMENT'), { code: 'INVALID_ARGUMENT' });
const names = {
  capabilities_search: ['Найди возможности Brai по смыслу задачи и по словам. Для новой задачи передай цель с нужными уточнениями.', { query: text, status }, ['query']],
  capabilities_list: ['Для новой задачи получи компактный список удалённых действий с kind=action. Он подсказывает способы и не подтверждает их наличие в Brai. Для текущих возможностей используй kind=capability.',
    { kind: { type: 'string', enum: ['component', 'action', 'capability', 'scenario', 'article', 'offer', 'technical'] }, section: text, status }, []],
  capabilities_read: ['Прочти подробности удалённого действия по числовому ID или карточку возможности по её ID. Для полной инструкции возможности выбери detail. Технические документы открыты всем. minimumAccess и available относятся к выполнению.', { id: text, depth, status }, ['id']],
};

/** Возвращает контракт каталога для штатного MCP discovery. */
export function capabilityTools() {
  return Object.entries(names).map(([name, [description, properties, required]]) => ({ name, description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false } }));
}

/** Читает только публичную копию, выпущенную root-owned установщиком. */
export async function publicCatalogSource(root) {
  try {
    for (let path = root; ; path = dirname(path)) {
      const stat = await lstat(path);
      if (!stat.isDirectory() || stat.uid !== 0 || (stat.mode & 0o022)) throw new Error('CATALOG_NOT_PROTECTED');
      if (path === '/') break;
    }
    const read = async name => {
      const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const stat = await file.stat();
        if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022)) throw new Error('CATALOG_NOT_PROTECTED');
        return JSON.parse(await file.readFile('utf8'));
      } finally { await file.close(); }
    };
    const descriptor = await read('current.json');
    const fileName = /^catalog-[0-9a-f]{64}\.json$/;
    if (!fileName.test(descriptor.file) || !fileName.test(descriptor.privateFile) || !Array.isArray(descriptor.components)) {
      throw new Error('CATALOG_DESCRIPTOR_INVALID');
    }
    return { components: new Set(descriptor.components), privateFile: descriptor.privateFile, read: () => read(descriptor.file) };
  } catch (error) {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Выполняет чтение в уже проверенном Auth контексте. */
export async function callCapability({ name, args, access, read, request, ownerId, timeout, signal }) {
  if (!Object.hasOwn(names, name)) throw invalid();
  const [, properties, required] = names[name];
  if (!args || typeof args !== 'object' || Array.isArray(args) || required.some(key => !Object.hasOwn(args, key))
    || Object.entries(args).some(([key, value]) => !Object.hasOwn(properties, key) || typeof value !== 'string'
      || !value.trim() || (properties[key].enum && !properties[key].enum.includes(value)))) throw invalid();
  const pack = await read();
  const embed = request && Number.isSafeInteger(timeout) && timeout > 0
    ? createEmbed(request, pack.model, ownerId, timeout, signal) : undefined;
  const catalog = createCatalog(pack, access, embed);
  const listActions = name === 'capabilities_list' && args.kind === 'action';
  if (listActions || (name === 'capabilities_read' && /^[1-9]\d*$/u.test(args.id))) {
    if (args.status !== undefined || args.depth === 'technical') throw invalid();
    return listActions
      ? { revision: pack.revision, index: catalog.actionIndex(args.section) }
      : { revision: pack.revision, entry: catalog.readAction(args.id, args.depth) };
  }
  if (name === 'capabilities_search') return { revision: pack.revision, ...await catalog.search(args) };
  if (name === 'capabilities_read') return { revision: pack.revision, entry: catalog.read(args) };
  const entries = catalog.list(args).map(({ id, kind, title, status, section, minimumAccess, available, active }) =>
    ({ id, kind, title, status, section, minimumAccess, available, active }));
  return { revision: pack.revision, entries };
}
