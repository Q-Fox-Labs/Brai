// ABOUTME: Готовит локальный файл справочной из Notion и Local AI.
// ABOUTME: Ошибка сборки сохраняет прежний файл, повтор совпадающего входа не публикует новую версию.
import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { connect } from 'nats';
import { compileCatalog, validateCatalog } from './catalog.mjs';
import { createEmbed } from './embedding.mjs';
import { exportActions, exportCatalog, notionClient } from './notion.mjs';

/** Компилирует согласованную версию и атомарно меняет выходной файл в его каталоге. */
export async function buildCatalog({ output, model, readRecords, embed, actions }) {
  let previous;
  try { previous = JSON.parse(await readFile(output, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const catalog = await compileCatalog(await readRecords(), { model, embed, previous, actions });
  validateCatalog(catalog);
  if (catalog.revision === previous?.revision) return { revision: catalog.revision, changed: false };
  const stage = `${output}.${randomUUID()}.pending`;
  try {
    await writeFile(stage, JSON.stringify(catalog), { mode: 0o600, flag: 'wx', flush: true });
    await rename(stage, output);
  } finally {
    await unlink(stage).catch(error => { if (error.code !== 'ENOENT') throw error; });
  }
  return { revision: catalog.revision, changed: true, records: catalog.records.length, fragments: catalog.index.length };
}

/** Собирает явно заданные источники Notion через разрешённое подключение Local AI. */
export async function buildFromConfig(config, token, options) {
  const notion = notionClient(token);
  const cache = options?.cache ?? new Map();
  const { action, ...sources } = config.sources;
  if (action !== undefined && Object.values(sources).includes(action)) throw new Error('NOTION_SOURCE_INVALID');
  const planned = action === undefined ? undefined : await exportActions(notion, action, { ...options, cache });
  const records = await exportCatalog(notion, sources, { ...options, cache, retain: planned?.pageIds });
  let connection;
  const request = async (subject, body, _, timeout) => {
    connection ??= await connect({ servers: config.nats.servers, user: config.nats.user,
      pass: config.nats.password, inboxPrefix: config.nats.inboxPrefix });
    const reply = await connection.request(subject, Buffer.from(JSON.stringify(body)), { timeout });
    if (reply.headers?.has('Nats-Service-Error-Code')) throw new Error('CATALOG_EMBED_UNAVAILABLE');
    return JSON.parse(Buffer.from(reply.data).toString('utf8'));
  };
  try {
    return await buildCatalog({ output: config.output, model: config.model, readRecords: () => records, actions: planned?.entries,
      embed: createEmbed(request, config.model, config.ownerId, config.requestTimeoutMs) });
  } finally { await connection?.close(); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
    const token = process.env.NOTION_API_TOKEN ?? process.env.NOTION_TOKEN ?? process.env.NOTION_API_KEY;
    console.log(JSON.stringify(await buildFromConfig(config, token)));
  } catch (error) {
    console.error(/^(?:CATALOG|NOTION)_[A-Z0-9_]+$/.test(error.message) ? error.message : 'CATALOG_BUILD_FAILED');
    process.exitCode = 1;
  }
}
