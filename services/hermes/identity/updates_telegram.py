# ABOUTME: Принимает личные команды об обновлениях до передачи сообщения модели.
# ABOUTME: Решение связано с конкретным ответом бота. Неизвестный исход отправки не повторяется.
import logging
import math
import re
from datetime import timedelta

from .ordinary_admission import message_thread

_log = logging.getLogger(__name__)
_identity = ('uid', 'userId', 'profileId', 'generation')
_read = {'обновления':'status', 'проверить обновления':'check', 'что нового':'news', 'как попробовать':'how'}
_settings = {
    'включить автообновление':'enable', 'выключить автообновление':'disable',
    'приостановить автообновление':'pause', 'возобновить автообновление':'resume',
    'снять отсрочку':'allow', 'завершить на текущей версии':'finish',
}
_targets = {'установить':'install', 'перейти на':'upgrade', 'отложить':'defer'}
_version = r'[1-9][0-9]*\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:h[1-9][0-9]*)?'
_clock = r'([01][0-9]|2[0-3]):([0-5][0-9])'
_ticket = re.compile(r'(?:^|\n)Решение Brai ([0-9a-f]{32})\Z')
_problems = {
    'FORBIDDEN':'Управлять обновлениями могут только администратор и создатель этой копии.',
    'UPGRADE_REQUIRED':'Для новой основной версии напишите «Перейти на» и её полный номер.',
    'NOT_AVAILABLE':'Эта версия сейчас недоступна. Напишите «Проверить обновления».',
    'AUTO_DISABLED':'Автообновление выключено. Напишите «Включить автообновление».',
    'BUSY':'Обновление уже идёт. Узнать состояние можно командой «Обновления».',
    'EXPIRED':'Срок действия каталога истёк. Напишите «Проверить обновления».',
    'INVALID_ARGUMENT':'Не удалось разобрать команду. Проверьте номер версии или окно обслуживания.',
    'UNAVAILABLE':'Не удалось проверить результат. Напишите «Обновления» после восстановления связи.',
}


def _choice(text):
    if text in _settings:
        return {'action':_settings[text]}
    if text == 'снять окно обновлений':
        return {'action':'window', 'window':None}
    match = re.fullmatch(r'(установить|перейти на|отложить) (' + _version + ')', text)
    if match:
        return {'action':_targets[match[1]], 'version':match[2]}
    match = re.fullmatch('окно обновлений ' + _clock + r' *[–-] *' + _clock + ' utc', text)
    if match:
        start, left, end, right = map(int, match.groups())
        return {'action':'window', 'window':[start*60+left, end*60+right]}


def _authored(message):
    if any(getattr(message, key, None) for key in ('edit_date', 'via_bot', 'forward_origin', 'forward_date',
            'is_automatic_forward', 'sender_chat', 'business_connection_id', 'sender_business_bot', 'external_reply')):
        return False
    return not any(entity.type in ('blockquote', 'expandable_blockquote')
                   for entity in getattr(message, 'entities', ()) or ())


def _message_key(bot, topic, message):
    if type(message.message_id) is not int or message.message_id <= 0:
        raise ValueError('Missing message receipt')
    return f'{bot.id}:{topic or 0}:{message.message_id}'


def command(update, bot):
    """Отличить личную команду человека от пересылки, правки, цитаты и ответа в другой теме."""
    message = getattr(update, 'message', None)
    chat, author = getattr(message, 'chat', None), getattr(message, 'from_user', None)
    raw = getattr(message, 'text', None)
    if (getattr(chat, 'type', None) != 'private' or getattr(author, 'is_bot', True)
            or author.id != chat.id or not isinstance(raw, str) or not _authored(message)):
        return None
    text = raw.strip().lower()
    if text.removesuffix('?') in _read:
        return {'op':_read[text.removesuffix('?')]}
    topic = message_thread(chat, message)
    request = _message_key(bot, topic, message)
    choice = _choice(text)
    if choice:
        return {'op':'propose', 'requestId':request, 'choice':choice}
    if text != 'подтверждаю':
        return None
    parent = getattr(message, 'reply_to_message', None)
    sender = getattr(parent, 'from_user', None)
    if (getattr(sender, 'is_bot', False) is not True or sender.id != bot.id
            or getattr(getattr(parent, 'chat', None), 'id', None) != chat.id
            or not _authored(parent) or message_thread(chat, parent) != topic):
        return None
    match = _ticket.search(getattr(parent, 'text', '') or '')
    if match:
        return {'op':'confirm', 'requestId':request, 'ticket':match[1], 'promptId':_message_key(bot, topic, parent)}


async def _call(broker, profile, action, chat=None):
    params = {key:profile[key] for key in _identity}
    if chat:
        params['telegramId'] = chat
    return await broker('ingress.updates', {**params, 'input':action}, timeout=None)


def _chunks(text):
    from telegram.constants import MessageLimit
    from files.native import text_chunks, text_units
    maximum = MessageLimit.MAX_TEXT_LENGTH
    if text_units(text) <= maximum:
        return [text]
    # Последнее сообщение содержит целиком инструкцию и метку для ответа.
    marker = '\n\nОтветьте «Подтверждаю» на это сообщение.\n'
    body, sep, prompt = text.rpartition(marker)
    if sep and _ticket.search(text):
        return [*text_chunks(body, maximum), sep.strip() + '\n' + prompt]
    return list(text_chunks(text, maximum))


def _open(resolver, profile, chat, topic):
    if resolver.closed or getattr(resolver.release_gate, 'operation', None) is not None or resolver.journal is None:
        return False
    route = (chat, '' if topic == '1' else topic)
    return not resolver.journal.chat_state(profile, route)['paused']


async def _send(resolver, broker, profile, chat, topic, text):
    from files.native import verify_telegram_target
    target = {'chat_id':int(chat), **({'message_thread_id':int(topic)} if topic else {})}
    bot = resolver.adapter._bot
    sent = None
    for part in _chunks(text):
        current = await broker('identity.resolve', {'telegramId':chat})
        if (any(profile[key] != current[key] for key in (*_identity, 'role'))
                or current['telegramId'] != chat or not _open(resolver, profile, chat, topic)):
            raise PermissionError('Personal route changed')
        try:
            sent = await bot.send_message(**target, text=part, parse_mode=None, disable_web_page_preview=True)
        except Exception as error:
            if sent is not None:
                raise RuntimeError('Partial update message') from error
            raise
        verify_telegram_target(sent, target)
        _message_key(bot, topic, sent)
    return sent


async def answer(update, resolver, profile, broker, send_reply):
    """Завершить управление внутри доверенного входа даже при отказе локальной службы."""
    bot = resolver.adapter._bot
    action = command(update, bot)
    if action is None:
        return False
    message = update.message
    chat, topic = str(message.chat.id), message_thread(message.chat, message)
    if not _open(resolver, profile, chat, topic):
        return True
    try:
        result = await _call(broker, profile, action, chat)
        text = result.get('text') or _problems.get(result.get('problem'),
            'Решение устарело или недоступно. Откройте «Обновления» и повторите выбор.')
        sent = await _send(resolver, broker, profile, chat, topic, text)
        ticket = _ticket.search(text)
        if action['op'] == 'propose' and ticket:
            bound = await _call(broker, profile, {'op':'bind', 'requestId':action['requestId'],
                'ticket':ticket[1], 'promptId':_message_key(bot, topic, sent)}, chat)
            if bound.get('ok') is not True:
                raise ValueError('Prompt unavailable')
    except Exception as error:
        _log.warning('update_answer_unconfirmed error=%s', type(error).__name__)
        if _open(resolver, profile, chat, topic):
            await send_reply(resolver.adapter, chat, message, _problems['UNAVAILABLE'])
    return True


async def deliver(resolver, broker, profiles):
    """Выдать сводку одному действующему адресу профиля после повторной проверки доступа."""
    for profile in profiles:
        if resolver.closed or getattr(resolver.release_gate, 'operation', None) is not None:
            return
        try:
            pending = await _call(broker, profile, {'op':'pull'})
            if not pending.get('id'):
                continue
            chat = pending['telegramId']
            if not _open(resolver, profile, chat, ''):
                continue
            notice = {'id':pending['id']}
            claimed = await _call(broker, profile, {'op':'claim', **notice}, chat)
            if not claimed.get('text'):
                continue
            notice['attempt'] = claimed['attempt']
            try:
                sent = await _send(resolver, broker, profile, chat, '', claimed['text'])
            except Exception as error:
                from telegram.error import BadRequest, Forbidden, RetryAfter
                if isinstance(error, RetryAfter):
                    delay = error.retry_after
                    seconds = delay.total_seconds() if isinstance(delay, timedelta) else delay
                    await _call(broker, profile, {'op':'ack', **notice, 'outcome':'retry',
                                'retryAfterMs':math.ceil(seconds * 1000)}, chat)
                    continue
                if not isinstance(error, (BadRequest, Forbidden)):
                    raise
                await _call(broker, profile, {'op':'ack', **notice, 'outcome':'rejected'}, chat)
                continue
            await _call(broker, profile, {'op':'ack', **notice, 'outcome':'sent',
                        'messageId':str(sent.message_id)}, chat)
        except Exception as error:
            _log.warning('update_delivery_unconfirmed error=%s', type(error).__name__)
