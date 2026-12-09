# ABOUTME: Использует проверенный native маршрут для одной содержательной выдачи Приёма.
# ABOUTME: Доводит до квитанции Telegram без автоматического повтора неясной сетевой попытки.
from types import SimpleNamespace

from files.native import telegram_format, telegram_target, text_units, verify_telegram_target
from files.store import FileError

from .long_reply import RICH_MAX_BYTES, RICH_MAX_CHARS


def _receipt_message(raw):
    if not isinstance(raw, dict):
        return raw
    data = raw.get('result', raw)
    if not isinstance(data, dict):
        raise FileError('DELIVERY_ROUTE_UNCONFIRMED')
    chat = data.get('chat')
    direct = data.get('direct_messages_topic') or {}
    return SimpleNamespace(chat_id=chat.get('id') if isinstance(chat, dict) else None,
                           message_id=data.get('message_id'), message_thread_id=data.get('message_thread_id'),
                           direct_messages_topic=SimpleNamespace(topic_id=direct.get('topic_id')))


def _rich_options(adapter, chat, text):
    base = getattr(adapter, '_rich_payload_base', None)
    options = base(str(chat), text) if callable(base) else {'rich_message': adapter._rich_message_payload(text)}
    markdown = options['rich_message'].get('markdown')
    if (not isinstance(markdown, str) or not markdown
            or len(markdown) > RICH_MAX_CHARS or len(markdown.encode()) > RICH_MAX_BYTES):
        raise ValueError('Rich output must be prepared as a document by the worker')
    return options


async def send_text(adapter, action, payload, metadata, before_send):
    """Отправить короткий текст, Rich Message или правку в уже допущенную тему."""
    text = payload['content']
    formatted = telegram_format(adapter, text)
    anchor = payload.get('reply_to') or metadata.get('telegram_reply_to_message_id')
    target = telegram_target(adapter, payload['chat_id'], anchor, metadata, exact=True, require_reply=False)
    expected = target.copy()
    bot = adapter._bot
    rich = (_rich_options(adapter, target['chat_id'], text)
            if max(text_units(text), text_units(formatted)) > 3500 else None)
    if action == 'edit_message':
        mid = int(payload['message_id'])
        await before_send()
        if rich is None:
            response = await bot.edit_message_text(chat_id=target['chat_id'], message_id=mid,
                                                   text=formatted, parse_mode='MarkdownV2')
        else:
            response = await bot.do_api_request('editMessageText',
                api_kwargs={**rich, 'chat_id': target['chat_id'], 'message_id': mid})
    else:
        mid = None
        target.update(adapter._notification_kwargs(metadata))
        if rich is None:
            target.update(adapter._link_preview_kwargs())
        else:
            reply = target.pop('reply_to_message_id', None)
            target.pop('allow_sending_without_reply', None)
            if reply is not None:
                target['reply_parameters'] = {'message_id': reply, 'allow_sending_without_reply': False}

        async def send(options):
            if options is target:
                await before_send()
            if rich is None:
                return await bot.send_message(**options, text=formatted, parse_mode='MarkdownV2')
            return await bot.do_api_request('sendRichMessage', api_kwargs={**rich, **options})

        retry = getattr(adapter, '_brai_send_with_private_topic_retry', None)
        if callable(retry):
            # Existing native code only retries a definitively rejected topic, against the same anchor.
            response = await retry(send, metadata, target, anchor, before_retry=before_send)
        else:
            response = await send(target)
    result = _receipt_message(response)
    verify_telegram_target(result, expected, general_forum=target['chat_id'] < 0)
    ident = getattr(result, 'message_id', None)
    if type(ident) is not int or ident <= 0 or mid is not None and ident != mid:
        raise FileError('DELIVERY_ROUTE_UNCONFIRMED')
    return str(ident)
