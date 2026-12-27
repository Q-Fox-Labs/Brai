// ABOUTME: Проверяет делегирование, подпись каталога и совместимость с сохранённой историей канала.
// ABOUTME: Доверенные канал и корневой открытый ключ задаёт установщик, а не сообщение или ответ сервера.
import {createHash, createPublicKey, verify} from 'node:crypto';
import {numbers, permits, requireUpdate as check} from './policy.mjs';

/** Посчитать отпечаток точных байтов. */
export const sha256 = data => createHash('sha256').update(data).digest('hex');

/** Сериализовать структуру из JSON для сверки повтора и отпечатка сборки. */
export function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  return '{' + Object.keys(value).sort().map(key =>
    JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}

const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const text = value => typeof value === 'string' && value.trim() !== '';
const unique = values => Array.isArray(values) && new Set(values).size === values.length;

function decode(value) {
  check(text(value), 'BAD_SIGNATURE');
  const data = Buffer.from(value,'base64');
  check(data.toString('base64') === value, 'BAD_SIGNATURE');
  return data;
}

function unseal(envelope, signer) {
  check(envelope && signer?.asymmetricKeyType === 'ed25519', 'BAD_SIGNATURE');
  const raw = decode(envelope.payload);
  check(verify(null,raw,signer,decode(envelope.signature)), 'BAD_SIGNATURE');
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(raw));
}

/** Не извлекать пути через абсолютные имена, пустые сегменты и конфликты файл-каталог. */
export function validateFiles(files) {
  check(Array.isArray(files) && files.length, 'EMPTY_PACKAGE');
  const seen = new Set();
  for (const item of files) {
    check(text(item.path) && !/[\\\u0000-\u001f]/.test(item.path)
      && item.path.split('/').every(part => part && part !== '.' && part !== '..'), 'INVALID_PATH');
    check(!seen.has(item.path) && hash(item.sha256) && Number.isSafeInteger(item.size)
      && item.size >= 0 && typeof item.executable === 'boolean', 'INVALID_FILE');
    seen.add(item.path);
  }
  for (const path of seen) {
    const parts = path.split('/');
    while (parts.length > 1) {
      parts.pop();
      check(!seen.has(parts.join('/')), 'PATH_CONFLICT');
    }
  }
}

function validateBuild(build, expected) {
  const {version,platform,recipe,files,sourceSha,channel,from,changes,fixes} = build;
  numbers(version);
  check(channel === expected && text(platform) && text(recipe) && typeof sourceSha === 'string'
    && /^[a-f0-9]{40}$/.test(sourceSha), 'INVALID_BUILD');
  validateFiles(files);
  check(build.digest === sha256(canonical({version,platform,recipe,files,sourceSha,channel})), 'BAD_DIGEST');
  check(unique(from) && from.every(hash) && unique(fixes) && fixes.every(text), 'INVALID_BUILD');
  check([build.summary,build.downtime,build.requirements,build.admin].every(s => typeof s === 'string')
    && typeof build.withdrawn === 'boolean' && (!build.withdrawn || text(build.warning)), 'INVALID_BUILD');
  check(Array.isArray(changes) && unique(changes.map(item => item.id))
    && changes.every(item => text(item.id) && text(item.summary) && (item.example===undefined || typeof item.example==='string') && unique(item.roles)
      && item.roles.every(role => ['creator','admin','user','guest'].includes(role))
      && (item.capability === null || text(item.capability))), 'INVALID_CHANGES');
}

function checkHistory(builds, previous) {
  check(Array.isArray(builds) && builds.length && unique(builds.map(b => b.version))
    && unique(builds.map(b => b.digest)), 'CONFLICTING_BUILD');
  const all = new Map(builds.map(build => [build.digest,build]));
  for (const build of builds) {
    for (const source of build.from) {
      check(all.has(source) && permits(all.get(source),{...build,withdrawn:false}), 'INVALID_EDGE');
    }
  }
  for (const old of previous?.builds ?? []) {
    const current = all.get(old.digest);
    check(current && (!old.withdrawn ? canonical({...current,withdrawn:false,warning:null}) ===
      canonical({...old,warning:null}) : canonical(current) === canonical(old)), 'HISTORY_CHANGED');
  }
}

/**
 * Проверить полную опись. Результат надо сохранить атомарно до использования.
 * Восстановление приложений не понижает сохранённую редакцию.
 */
export function verifyCatalogue(document, trust, previous = null, now = Date.now()) {
  const {root, channel} = trust;
  check(['RELEASE','PROD'].includes(channel), 'WRONG_CHANNEL');
  const anchor = createPublicKey(root);
  const authority = unseal(document.delegation, anchor);
  check(authority.role === 'brai-catalogue-v1' && authority.channel === channel
    && positive(authority.epoch), 'WRONG_AUTHORITY');
  const publisher = createPublicKey(authority.publicKey);
  check(!anchor.equals(publisher), 'KEY_REUSE');
  const payload = unseal(document.catalogue,publisher);
  check(payload.format === 'brai-updates-v1' && payload.channel === channel &&
    authority.epoch === payload.epoch && positive(payload.revision), 'WRONG_CHANNEL');
  check(Date.parse(payload.at) <= now && Date.parse(payload.expires) > now
    && Date.parse(authority.expires) >= Date.parse(payload.expires), 'EXPIRED');
  const delegationHash = sha256(canonical(document.delegation));
  const contentHash = sha256(canonical(document.catalogue));
  if (previous) {
    check(previous.channel === channel && payload.epoch >= previous.epoch
      && payload.revision >= previous.revision, 'OLD_CATALOGUE');
    if (payload.epoch === previous.epoch) check(delegationHash === previous.delegationHash, 'AUTHORITY_CONFLICT');
    if (payload.revision === previous.revision) check(contentHash === previous.contentHash, 'REVISION_CONFLICT');
  }
  check(Array.isArray(payload.builds), 'INVALID_BUILD');
  for (const build of payload.builds) validateBuild(build,channel);
  checkHistory(payload.builds,previous);
  return {...payload,delegationHash,contentHash};
}
