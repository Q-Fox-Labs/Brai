// ABOUTME: Читает снимки Telegram и кэширует небольшую фотографию для карточки аккаунта.
// ABOUTME: Байты доступны только через проверенный административный API; токен не выходит из control.
import { openSync, closeSync, lstatSync, constants } from 'node:fs';
import { dirname, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const validId = id => typeof id === 'string' && /^[1-9][0-9]{0,19}$/.test(id);
const maxPhoto = 24 * 1024;
export function createTelegramProfiles({ path, info, download, requireRoot = true }) {
  const pending = new Map();
  const db = () => {
    if (!isAbsolute(path)) throw new Error('INVALID_PROFILE_CACHE');
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || (requireRoot && stat.uid !== 0) || (stat.mode & 0o022) && !(stat.mode & 0o1000)) throw new Error('INVALID_PROFILE_CACHE');
      if (dir === '/') break;
    }
    let fd;
    try { fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { if (fd !== undefined) closeSync(fd); }
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (requireRoot && stat.uid !== 0) || (stat.mode & 0o077)) throw new Error('INVALID_PROFILE_CACHE');
    const connection = new DatabaseSync(path);
    connection.exec('CREATE TABLE IF NOT EXISTS telegram_profiles(id TEXT PRIMARY KEY, data TEXT NOT NULL, retry_at INTEGER NOT NULL)');
    return connection;
  };
  const cached = id => {
    const connection = db();
    try { return connection.prepare('SELECT data,retry_at FROM telegram_profiles WHERE id=?').get(id); }
    finally { connection.close(); }
  };
  const save = (id, value, retry) => {
    const connection = db();
    try { connection.prepare('INSERT OR REPLACE INTO telegram_profiles VALUES(?,?,?)').run(id, JSON.stringify(value), retry); }
    finally { connection.close(); }
  };
  const fetchProfile = async id => {
    let old;
    try {
      old = cached(id);
      if (old && (old.retry_at === 0 || old.retry_at > Date.now())) return JSON.parse(old.data);
      const value = await info('getChat', id);
      if (String(value?.id) !== id || value.type !== 'private') throw new Error('INVALID_PROFILE');
      const clean = part => typeof part === 'string' ? part.slice(0, 256) : '';
      const profile = { telegramId: id, name: clean([value.first_name, value.last_name].filter(x => typeof x === 'string').join(' ')),
        username: /^[A-Za-z0-9_]{1,32}$/.test(value.username ?? '') ? value.username : null, avatar: null };
      let retry = 0;
      if (value.photo?.small_file_id) {
        try {
          const bytes = await download(value.photo.small_file_id, maxPhoto);
          if (!Buffer.isBuffer(bytes) || bytes.length > maxPhoto || bytes.length < 3 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) throw new Error('INVALID_PHOTO');
          profile.avatar = 'data:image/jpeg;base64,' + bytes.toString('base64');
        } catch { retry = Date.now() + 3600000; }
      }
      save(id, profile, retry);
      return profile;
    } catch {
      const value = old ? JSON.parse(old.data) : { telegramId: id, name: '', username: null, avatar: null };
      try { save(id, value, Date.now() + 3600000); } catch { /* Доступ к Telegram не зависит от доступности кэша. */ }
      return value;
    }
  };
  return {
    cachedLabel(id) {
      if (!validId(id)) return null;
      try {
        const row = cached(id);
        if (!row) return null;
        const { telegramId, name, username } = JSON.parse(row.data);
        return telegramId === id ? { name, username } : null;
      } catch { return null; }
    },
    rememberLabel(id, { name, username }) {
      if (!validId(id)) return;
      try {
        const row = cached(id), profile = row ? JSON.parse(row.data) : null;
        if (profile?.telegramId === id && profile.name === name && profile.username === username) return;
        save(id, { telegramId: id, name, username, avatar: profile?.telegramId === id ? profile.avatar : null },
          row?.retry_at ?? Date.now());
      } catch { /* Сбой кэша не меняет список привязок Auth. */ }
    },
    get(id) {
      if (!validId(id)) return Promise.resolve(null);
      if (!pending.has(id)) pending.set(id, fetchProfile(id).finally(() => pending.delete(id)));
      return pending.get(id);
    },
  };
}
/** Преобразовать отказ Telegram в безопасную причину для broker. */
export function telegramPhotoFailure(error) {
  if (error?.status === 429) return 'OVERLOADED';
  const code = error?.cause?.code ?? error?.code;
  if (error?.name === 'TimeoutError' || ['ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT'].includes(code)) return 'DEADLINE_EXCEEDED';
  if (['EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'].includes(code) ||
      (Number.isInteger(error?.status) && error.status >= 500)) return 'UPSTREAM_UNAVAILABLE';
  return 'DEPENDENCY_UNAVAILABLE';
}

async function readAvatarPhoto(read) {
  try { return await read(); }
  catch (error) {
    // AIDEV-NOTE: Повторяем только чтение той же страницы или того же файла.
    // Новый вызов получает новый сетевой сигнал; Telegram-лимит и отклонённые данные не повторяем.
    if (!['DEADLINE_EXCEEDED','UPSTREAM_UNAVAILABLE'].includes(telegramPhotoFailure(error))) throw error;
    return read();
  }
}

/** Вернуть один снимок из истории, сохранив порядок Telegram и границы RPC. */
export async function telegramAvatarPhoto(info, download, telegramId, offset) {
  if (!validId(telegramId) || !Number.isSafeInteger(offset) || offset < 0) throw new Error('INVALID_ARGUMENT');
  const album = await readAvatarPhoto(() => info('getUserProfilePhotos', telegramId, offset));
  if (!Number.isSafeInteger(album?.total_count) || album.total_count < 0 ||
      !Array.isArray(album.photos) || album.photos.length > 1) throw new Error('TELEGRAM_METADATA_UNAVAILABLE');
  if (album.photos.length === 0) {
    // AIDEV-NOTE: До знакомства бота пустой список ещё не подтверждает отсутствие фото.
    const chat = await readAvatarPhoto(() => info('getChat', telegramId));
    if (String(chat?.id) !== telegramId || chat.type !== 'private') throw new Error('TELEGRAM_METADATA_UNAVAILABLE');
    if (offset < album.total_count) throw new Error('TELEGRAM_METADATA_UNAVAILABLE');
    return { nextOffset: null, jpeg: null };
  }
  const sizes = album.photos[0];
  if (!Array.isArray(sizes) || !sizes.length ||
      sizes.some(size => typeof size?.file_id !== 'string' ||
        !Number.isSafeInteger(size.width) || size.width <= 0 || !Number.isSafeInteger(size.height) || size.height <= 0)) {
    throw new Error('TELEGRAM_METADATA_UNAVAILABLE');
  }
  // Один base64 JPEG с запасом укладывается в существующую границу 2 МиБ JSON-RPC.
  const maxBytes = 1024 * 1024;
  const supported = sizes.filter(size => size.file_size === undefined || size.file_size <= maxBytes);
  const preferred = supported.filter(size => Math.max(size.width, size.height) <= 640);
  const size = (preferred.length ? preferred : supported)
    .reduce((best, item) => best === null || (preferred.length ? item.width > best.width : item.width < best.width)
      ? item : best, null);
  const nextOffset = offset + 1 < album.total_count ? offset + 1 : null;
  if (!size) return { nextOffset, jpeg: null };
  const bytes = await readAvatarPhoto(() => download(size.file_id, maxBytes));
  if (!Buffer.isBuffer(bytes) || bytes.length > maxBytes || bytes.length < 3 ||
      bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) return { nextOffset, jpeg: null };
  return { nextOffset, jpeg: bytes.toString('base64') };
}

/** Скачать только JPEG Telegram с ограничением на фактически прочитанные байты. */
export function telegramPhotoDownload(token, request = fetch) {
  return async (fileId, maxBytes = maxPhoto) => {
    const signal = AbortSignal.timeout(4000);
    const response = await request(`https://api.telegram.org/bot${token}/getFile`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file_id: fileId }), signal, redirect: 'error' });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw Object.assign(new Error('PHOTO_UNAVAILABLE'), {status: response.status});
    }
    const file = await response.json();
    const path = file?.result?.file_path;
    if (file.ok !== true || typeof path !== 'string' || !/^[A-Za-z0-9_/-]+\.(?:jpg|jpeg)$/i.test(path) || path.split('/').includes('..') || file.result.file_size > maxBytes) throw new Error('PHOTO_UNAVAILABLE');
    const image = await request(`https://api.telegram.org/file/bot${token}/${path}`, { signal, redirect: 'error' });
    if (!image.ok || !image.body || Number(image.headers.get('content-length')) > maxBytes) {
      await image.body?.cancel().catch(() => {});
      throw Object.assign(new Error('PHOTO_UNAVAILABLE'), {status: image.status});
    }
    const reader = image.body.getReader(), chunks = []; let size = 0;
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        size += value.length;
        if (size > maxBytes) throw new Error('PHOTO_TOO_LARGE');
        chunks.push(Buffer.from(value));
      }
      return Buffer.concat(chunks, size);
    } finally { await reader.cancel(); }
  };
}
