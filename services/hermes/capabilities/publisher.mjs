// ABOUTME: Публикует проверенный пакет данных и принимает сигналы Notion.
// ABOUTME: Локальную выдачу переключает только после успешной публикации.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildFromConfig } from './build.mjs';
import { validateCatalog } from './catalog.mjs';
import { createRefreshQueue, readNotionEvent } from './webhook.mjs';
import { notionClient } from './notion.mjs';

const run = promisify(execFile);
const repositoryPattern = /^ghcr\.io\/[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9_.-]*)+$/;

async function replace(path, bytes) {
  const temporary = `${path}.${randomUUID()}.pending`;
  try {
    await writeFile(temporary, bytes, { mode: 0o600, flag: 'wx', flush: true });
    await rename(temporary, path);
  } finally { await unlink(temporary).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

function publicPublication(catalog) {
  if (catalog.records.some(entry => entry.kind === 'technical' || entry.text.technical.trim())) {
    throw new Error('CATALOG_PRIVATE_PUBLICATION_UNAVAILABLE');
  }
}

/** Помещает ровно один файл данных в OCI-образ и возвращает неизменяемый адрес. */
export async function publishOCI(bytes, revision, repository, parent) {
  if (!repositoryPattern.test(repository) || !/^[0-9a-f]{64}$/.test(revision)) throw new Error('CATALOG_REGISTRY_INVALID');
  publicPublication(JSON.parse(bytes));
  const stage = await mkdtemp(join(parent, 'oci-stage-'));
  const tag = `${repository}:${revision}`;
  try {
    await writeFile(join(stage, 'catalog.json'), bytes);
    await writeFile(join(stage, 'Dockerfile'), 'FROM scratch\nCOPY catalog.json /catalog.json\n');
    await run('/usr/bin/docker', ['build', '--tag', tag, stage]);
    await run('/usr/bin/docker', ['push', tag]);
    const { stdout } = await run('/usr/bin/docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', tag]);
    const prefix = `${repository}@sha256:`;
    const reference = JSON.parse(stdout).find(value => value.startsWith(prefix) && /^[0-9a-f]{64}$/.test(value.slice(prefix.length)));
    if (!reference) throw new Error('CATALOG_PUSH_UNCONFIRMED');
    return reference;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

/** Публикует согласованный пакет и подтверждает установку через явный операторский вход. */
export async function activatePublished({ output, receiptPath, repository, installation: target }, publish = publishOCI, activate) {
  if (resolve(output) === resolve(receiptPath)) throw new Error('CATALOG_PATH_CONFLICT');
  const bytes = await readFile(output);
  const catalog = JSON.parse(bytes);
  validateCatalog(catalog);
  publicPublication(catalog);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let previous;
  try { previous = JSON.parse(await readFile(receiptPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const prefix = `${repository}@sha256:`;
  const unchanged = previous?.sha256 === sha256 && previous.revision === catalog.revision
    && previous.reference?.startsWith(prefix) && /^[0-9a-f]{64}$/.test(previous.reference.slice(prefix.length));
  const reference = unchanged ? previous.reference : await publish(bytes, catalog.revision, repository, dirname(output));
  if (!reference?.startsWith(prefix) || !/^[0-9a-f]{64}$/.test(reference.slice(prefix.length))) {
    throw new Error('CATALOG_PUSH_UNCONFIRMED');
  }
  const receipt = unchanged ? previous : { reference, sha256, revision: catalog.revision, publishedAt: new Date().toISOString() };
  const activationTarget = JSON.stringify([target?.inventory, target?.target, target?.scope, target?.hermesDigest]);
  if (activate && (!receipt.activatedAt || receipt.activationTarget !== activationTarget)) {
    await activate({ reference, sha256, revision: catalog.revision });
    receipt.activatedAt = new Date().toISOString();
    receipt.activationTarget = activationTarget;
  } else if (unchanged) return { ...receipt, changed: false };
  await replace(receiptPath, JSON.stringify(receipt));
  return { ...receipt, changed: true };
}

function installation({ adminRoot, inventory, target, scope, hermesDigest }) {
  if (![adminRoot, inventory].every(path => typeof path === 'string' && path.startsWith('/'))
    || !/^[a-zA-Z0-9_-]+$/.test(target) || !['prod', 'dev', 'release'].includes(scope)
    || !/^sha256:[0-9a-f]{64}$/.test(hermesDigest)) throw new Error('CATALOG_INSTALL_CONFIG_INVALID');
  const directory = join(adminRoot, 'ansible');
  return async brai_catalog_package => {
    const { stdout } = await run('/usr/bin/ansible-playbook', ['-i', inventory, '--limit', target,
      'playbooks/operations/update_brai_capabilities.yml', '--extra-vars', JSON.stringify({
        brai_catalog_scope: scope, brai_catalog_hermes_digest: hermesDigest, brai_catalog_package,
      })], { cwd: directory });
    const marker = `BRAI_CATALOG_ACTIVE_${brai_catalog_package.revision}`;
    if (!stdout.includes(marker)) throw new Error('CATALOG_INSTALL_UNCONFIRMED');
  };
}

function serve(config, refresh) {
  const reconciliationMs = config.reconciliationMs ?? 15 * 60 * 1000;
  if (![config.maxEventBytes, reconciliationMs].every(value => Number.isSafeInteger(value) && value > 0)
    || reconciliationMs > 2147483647 || !config.verificationToken || !config.subscriptionId || !config.workspaceId) {
    throw new Error('CATALOG_WEBHOOK_CONFIG_INVALID');
  }
  const queue = createRefreshQueue(refresh, () => {
    process.stderr.write('CATALOG_REFRESH_FAILED\n');
  }, 5000);
  const listener = createServer(async (request, response) => {
    if (request.method !== 'POST' || request.url !== '/notion/capabilities') {
      response.writeHead(404).end();
      return;
    }
    const parts = [];
    let size = 0;
    try {
      for await (const part of request) {
        size += part.length;
        if (size > config.maxEventBytes) { response.writeHead(413).end(); return; }
        parts.push(part);
      }
      const entity = readNotionEvent(Buffer.concat(parts), request.headers['x-notion-signature'], config);
      if (entity) void queue.schedule(entity);
      response.writeHead(204).end();
    } catch { response.writeHead(403).end(); }
  });
  listener.listen(config.port, '127.0.0.1', () => {
    void queue.schedule(undefined);
    const timer = setInterval(() => { void queue.schedule(undefined); }, reconciliationMs);
    timer.unref();
    listener.once('close', () => clearInterval(timer));
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const config = JSON.parse(await readFile(process.argv[2], 'utf8'));
    const cache = new Map();
    const token = process.env.NOTION_API_TOKEN ?? process.env.NOTION_TOKEN ?? process.env.NOTION_API_KEY;
    const activate = config.installation ? installation(config.installation) : undefined;
    const refresh = async changed => {
      const pages = [];
      await buildFromConfig(config, token, { cache, changed, onPage: page => pages.push(page) });
      const activated = await activatePublished(config, undefined, activate);
      if (activate && config.markIndexed && activated.activatedAt) {
        const notion = notionClient(token);
        for (const page of pages) await notion.markIndexed(page, activated.activatedAt.slice(0, 10));
      }
      console.log(JSON.stringify(activated));
    };
    if (process.argv.includes('--listen')) {
      serve({ ...config.webhook, verificationToken: process.env.NOTION_WEBHOOK_VERIFICATION_TOKEN }, refresh);
    } else await refresh(new Set());
  } catch (error) {
    console.error(/^(?:CATALOG|NOTION)_[A-Z0-9_]+$/.test(error.message) ? error.message : 'CATALOG_PUBLICATION_FAILED');
    process.exitCode = 1;
  }
}
