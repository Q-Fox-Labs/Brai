// ABOUTME: Имитирует только сервер Telegram для изолированного штатного polling.
// ABOUTME: Сохраняет эффект sendMessage до возможного разрыва соединения.
import { createServer } from 'node:http';
import { once } from 'node:events';

function fields(request, bytes) {
  const contentType = request.headers['content-type'] ?? '';
  if (contentType.includes('application/json')) return JSON.parse(bytes.toString() || '{}');
  return Object.fromEntries(new URLSearchParams(bytes.toString()));
}

/** Принимает только синтетические токены, назначенные этому экземпляру стенда. */
export async function startTelegram(port, routes) {
  const bots = new Map(routes.map(({ botId }) => [botId, {
    files: new Map(), updates: [], poll: null, nextOffset: 0, deliveries: [], nextMessage: 10000,
  }]));
  const faults = [];
  let loseReply = null;
  const flush = bot => {
    if (!bot.poll) return;
    const { response, offset, timer } = bot.poll;
    clearTimeout(timer);
    bot.poll = null;
    response.end(JSON.stringify({ ok: true, result: bot.updates.filter(u => u.update_id >= offset) }));
  };
  const server = createServer(async (request, response) => {
    try {
      response.setHeader('content-type', 'application/json');
      const download = /^\/file\/bot([1-9][0-9]*):synthetic\/fixture\/([0-9]+)$/.exec(request.url.replace(/%3a/ig, ":"));
      if (download) {
        const file = bots.get(download[1])?.files.get(download[2]);
        if (!file) throw Error('UNKNOWN_FILE');
        response.setHeader('content-type', file.metadata.mime_type);
        response.end(file.bytes);
        return;
      }
      const match = /^\/bot([1-9][0-9]*):synthetic\/([a-z]+)$/i.exec(request.url);
      if (!match || !bots.has(match[1])) throw Error('UNKNOWN_SYNTHETIC_BOT');
      const [, botId, method] = match;
      const bot = bots.get(botId);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const data = fields(request, Buffer.concat(chunks));
      const identity = { id: Number(botId), first_name: 'Fixture', username: 'fixture_' + botId + '_bot', is_bot: true };
      let result;
      switch (method.toLowerCase()) {
        case 'getfile': {
          const file = bot.files.get(String(data.file_id));
          if (!file) throw Error('UNKNOWN_FILE');
          const { file_id, file_unique_id, file_size } = file.metadata;
          result = {file_id, file_unique_id, file_size, file_path:'fixture/' + file_id};
          break;
        }
        case 'getme': result = { ...identity, has_topics_enabled: true }; break;
        case 'getwebhookinfo': result = { url: '', has_custom_certificate: false, pending_update_count: 0 }; break;
        case 'deletewebhook':
        case 'setmycommands':
        case 'deletemycommands':
        case 'sendchataction':
        case 'sendmessagedraft':
        case 'sendrichmessagedraft':
          result = true; break;
        case 'getmycommands': result = []; break;
        case 'getupdates': {
          if (bot.poll) {
            response.statusCode = 409;
            response.end(JSON.stringify({ok: false, error_code: 409, description: 'Concurrent getUpdates'}));
            faults.push('CONCURRENT_POLL');
            return;
          }
          const offset = Number(data.offset ?? 0);
          bot.nextOffset = Math.max(offset, bot.nextOffset);
          bot.updates = bot.updates.filter(u => u.update_id >= bot.nextOffset);
          const timer = setTimeout(() => flush(bot), Number(data.timeout || 0) * 1000);
          bot.poll = { response, offset, timer };
          response.on('close', () => {
            if (bot.poll?.response === response) { clearTimeout(timer); bot.poll = null; }
          });
          if (bot.updates.length) flush(bot);
          return;
        }
        case 'sendmessage':
        case 'editmessagetext': {
          const chatId = String(data.chat_id), threadId = String(data.message_thread_id ?? '');
          // Telegram не требует threadId при edit. Он уже закреплён за message_id.
          const previous = method.toLowerCase() === 'editmessagetext'
            ? bot.deliveries.find(item => item.chatId === chatId && item.id === String(data.message_id)) : null;
          if (method.toLowerCase() === 'editmessagetext' && !previous) throw Error('UNKNOWN_EDIT_TARGET');
          const entry = { id: previous?.id ?? String(++bot.nextMessage), chatId,
            threadId: previous?.threadId ?? threadId, text: data.parse_mode === 'MarkdownV2'
              ? String(data.text ?? '').replace(/\\([!-~])/g, '$1') : String(data.text ?? '') };
          if (!routes.some(r => r.botId === botId && r.chatId === entry.chatId && r.threadId === entry.threadId))
            throw Error('UNEXPECTED_DELIVERY_ROUTE');
          if (previous) Object.assign(previous, entry); else bot.deliveries.push(entry);
          if (loseReply && entry.text.includes(loseReply)) {
            loseReply = null;
            response.destroy();
            return;
          }
          result = { message_id: Number(entry.id), date: Math.floor(Date.now() / 1000),
            chat: { id: Number(chatId), type: 'private' }, from: identity,
            message_thread_id: Number(entry.threadId), is_topic_message: true, text: entry.text };
          break;
        }
        default: throw Error('UNSUPPORTED_METHOD_' + method.toUpperCase());
      }
      response.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      faults.push(error.message.startsWith('UNSUPPORTED_METHOD_') ? error.message : 'BOT_API_REJECTED_REQUEST');
      response.writeHead(400).end(JSON.stringify({ ok: false, error_code: 400, description: 'Fixture request rejected' }));
    }
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port, faults,
    enqueue(route, updateId, text, file) {
      const bot = bots.get(route.botId);
      if (updateId < bot.nextOffset) throw Error('UPDATE_PRECEDES_CONFIRMED_OFFSET');
      let content = {text};
      if (file) {
        const metadata = {file_id:String(updateId),file_unique_id:'fixture-' + updateId,
          file_size:file.bytes.length,mime_type:file.mimeType};
        if (file.kind === 'voice') metadata.duration = 1;
        else if (file.kind === 'document') metadata.file_name = file.filename;
        else if (file.kind === 'photo') Object.assign(metadata, {width:24,height:24});
        else throw Error('UNSUPPORTED_SYNTHETIC_MEDIA');
        bot.files.set(metadata.file_id,{metadata,bytes:file.bytes});
        content = {caption:text,[file.kind]:file.kind === 'photo' ? [metadata] : metadata};
        if (file.mediaGroupId) content.media_group_id = file.mediaGroupId;
      }
      bot.updates.push({ update_id: updateId, message: { message_id: updateId, date: Math.floor(Date.now() / 1000),
        message_thread_id: Number(route.threadId), is_topic_message: true, ...content,
        chat: { id: Number(route.chatId), type: 'private', first_name: 'Fixture' },
        from: { id: Number(route.chatId), is_bot: false, first_name: 'Fixture' } } });
      flush(bot);
    },
    deliveries(route, marker) {
      return bots.get(route.botId).deliveries.filter(d => d.chatId === route.chatId &&
        d.threadId === route.threadId && d.text.includes(marker));
    },
    loseNextReply(marker) { loseReply = marker; },
    async close() {
      for (const bot of bots.values()) flush(bot);
      const closed = once(server, 'close');
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
