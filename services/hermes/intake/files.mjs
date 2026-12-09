// ABOUTME: Передаёт Приёму исходный файл из закрытого хранилища Telegram gateway.
// ABOUTME: В запросе разрешён только непрозрачный ключ; выбирается проверенный владелец и бот.
import {createServer} from 'node:http';
import {createHash, timingSafeEqual} from 'node:crypto';
import {once} from 'node:events';
import {MAX_FRAME} from './gateway-rpc.mjs';

const digest = input => createHash('sha256').update(input).digest();
// Оставляет место для base64 и полей существующего кадра Python IPC.
const piece = Math.floor(MAX_FRAME / 2);
export function fileServer(token, gateway) {
  const expected = digest('Bearer ' + token);
  return createServer(async (req, res) => {
    const closed = new AbortController();
    res.once('close', () => closed.abort());
    try {
      if (!timingSafeEqual(expected, digest(req.headers.authorization ?? ''))) {
        res.writeHead(401).end(); return;
      }
      const ownerId = req.headers['brai-owner-id'], botId = req.headers['brai-bot-id'];
      if (req.method !== 'GET' || !/^\/[a-zA-Z0-9_-]+$/.test(req.url) ||
          typeof ownerId !== 'string' || !/^[0-9a-f-]{36}$/i.test(ownerId) ||
          typeof botId !== 'string' || !/^[1-9][0-9]*$/.test(botId)) {
        res.writeHead(400).end(); return;
      }
      const fileId = req.url.slice(1);
      let offset = 0, size;
      do {
        const result = await gateway(botId, 'file.read', {ownerId, fileId, offset, length:piece});
        if (closed.signal.aborted) return;
        if (!Number.isSafeInteger(result?.size) || result.size < 0 || (size !== undefined && size !== result.size) ||
            typeof result.chunk !== 'string' || result.chunk.length > Math.ceil(piece / 3) * 4) throw Error();
        const bytes = Buffer.from(result.chunk, 'base64');
        if (bytes.toString('base64') !== result.chunk || bytes.length !== Math.min(piece, result.size-offset) ||
            result.eof !== (offset + bytes.length === result.size)) throw Error();
        if (size === undefined) {
          size = result.size;
          res.writeHead(200, {'Content-Type':'application/octet-stream','Content-Length':size,'Cache-Control':'no-store'});
        }
        offset += bytes.length;
        if (bytes.length && !res.write(bytes)) await once(res, 'drain', {signal:closed.signal});
      } while (offset < size);
      res.end();
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(503, {'Cache-Control':'no-store'}).end();
    }
  });
}
