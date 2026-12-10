# ABOUTME: Delivers verified Codex questions to their original Telegram DM and topic.
# ABOUTME: Only a first-party reply to the exact bot message can resolve an interaction.
import logging
import re

from .ordinary_admission import message_thread


_log = logging.getLogger(__name__)


def _notice_id(parent):
    text = getattr(parent, 'text', None)
    match = re.search(r'(?:^|\n)Запрос Hermes ([0-9a-f]{32})\Z', text) if isinstance(text, str) else None
    return match[1] if match else None


def _rejected_by_telegram(error):
    try:
        from telegram.error import BadRequest, Forbidden, RetryAfter
    except ImportError:
        return False
    return isinstance(error, (BadRequest, Forbidden, RetryAfter))


async def answer(update, adapter, broker, send_reply, *, available=True):
    message = getattr(update, 'message', None)
    chat = getattr(message, 'chat', None)
    author = getattr(message, 'from_user', None)
    parent = getattr(message, 'reply_to_message', None)
    bot = getattr(parent, 'from_user', None)
    text = getattr(message, 'text', None)
    if (getattr(chat, 'type', None) != 'private' or getattr(author, 'is_bot', True)
            or getattr(author, 'id', None) != chat.id or not isinstance(text, str) or not text.strip()
            or bot is None or not bot.is_bot or bot.id != adapter._bot.id
            or getattr(getattr(parent, 'chat', None), 'id', None) != chat.id):
        return False
    if any(getattr(message, key, None) for key in ('edit_date','via_bot','forward_origin','forward_date',
            'is_automatic_forward','sender_chat','business_connection_id','sender_business_bot','external_reply')):
        return False
    if any(entity.type in ('blockquote','expandable_blockquote') for entity in getattr(message, 'entities', ()) or ()):
        return False
    topic = message_thread(chat, message)
    if message_thread(chat, parent) != topic:
        return False
    notice = _notice_id(parent)
    if notice is None:
        return False
    if not available:
        await send_reply(adapter, str(chat.id), message, 'Сейчас ответ через Hermes недоступен. Проверьте запрос в BB.')
        return True
    try:
        result = await broker('ingress.development-answer', {
            'telegramId':str(author.id), 'chatId':str(chat.id), 'messageId':str(message.message_id),
            'replyTo':str(parent.message_id), 'text':text, **({'threadId':int(topic)} if topic else {}),
            'noticeId':notice}, timeout=None)
    except (OSError, TimeoutError, ValueError, RuntimeError):
        await send_reply(adapter, str(chat.id), message, 'Hermes не получил подтверждение. Проверьте запрос в BB.')
        return True
    if result.get('handled') is not True:
        await send_reply(adapter, str(chat.id), message, 'Hermes не нашёл этот запрос. Проверьте его состояние в BB.')
        return True
    if result.get('text'):
        await send_reply(adapter, str(chat.id), message, result['text'])
    return True


async def deliver(resolver, broker):
    from files.native import verify_telegram_target
    batch = await broker('ingress.development-notices', {}, timeout=None)
    for notice in batch['notices']:
        ident = {'id':notice['id']}
        started = False
        try:
            chat, topic = notice['chatId'], notice.get('threadId')
            profile = await broker('identity.resolve', {'telegramId':chat})
            route = (chat, '' if topic in (None, 1) else str(topic))
            state = resolver.journal.chat_state(profile, route) if resolver.journal else {}
            if state.get('paused') or getattr(resolver.release_gate, 'operation', None) is not None or resolver.closed:
                await broker('ingress.development-notified', {**ident, 'deferred':True})
                continue
            target = {'chat_id':int(chat), **({'message_thread_id':topic} if topic else {})}
            if (await broker('ingress.development-notice-check', ident)).get('allowed') is not True:
                continue
            started = True
            try:
                sent = await resolver.adapter._bot.send_message(**target, text=notice['text'],
                                                               parse_mode=None, disable_web_page_preview=True)
            except Exception as error:
                if _rejected_by_telegram(error):
                    await broker('ingress.development-notified', {**ident, 'rejected':True})
                    _log.warning('development_notice_rejected id=%s error=%s', notice['id'], type(error).__name__)
                    continue
                raise
            verify_telegram_target(sent, target)
            await broker('ingress.development-notified', {**ident, 'messageId':str(sent.message_id)})
        except Exception as error:
            # A lost Telegram reply can be ambiguous. Never send that notice a second time.
            if not started:
                try:
                    await broker('ingress.development-notified', {**ident, 'deferred':True})
                except Exception:
                    pass
            _log.warning('development_notice_unconfirmed id=%s error=%s', notice['id'], type(error).__name__)
