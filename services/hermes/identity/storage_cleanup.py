# ABOUTME: Сверяет необратимое удаление с исходным личным сообщением и точной версией из каталога.
import asyncio
import hashlib
import json
import re
import time

from .storage_selection import Entry, approval, direct_command, list_text, selection_digest


def human_input(event, profile):
    raw = getattr(event, 'raw_message', None)
    user = getattr(raw, 'from_user', None)
    chat = getattr(raw, 'chat', None)
    if (getattr(chat, 'type', None) != 'private' or getattr(user, 'is_bot', True)
            or str(getattr(user, 'id', '')) != str(profile['telegramId'])
            or chat.id != user.id or str(raw.message_id) != str(event.message_id)):
        return {}
    if any(getattr(raw, k, None) for k in ('edit_date','via_bot','forward_origin','forward_date',
            'is_automatic_forward','sender_chat','business_connection_id','sender_business_bot','external_reply')):
        return {}
    if any(e.type in ('blockquote','expandable_blockquote') for e in getattr(raw,'entities',()) or ()):
        return {}
    text = getattr(raw, 'text', None)
    if not isinstance(text,str) or not 0 < len(text) <= 4096:
        return {}
    parent = getattr(raw,'reply_to_message',None)
    reply = getattr(parent,'message_id',None)
    return {'storageText':text, **({'storageReply':str(reply)} if type(reply) is int and reply > 0 else {})}


def validated(items):
    if not isinstance(items,list) or not items:
        raise ValueError('Выберите файлы из каталога.')
    seen = set()
    for item in items:
        if (not isinstance(item,dict) or set(item) != {'area','id','version'}
                or item['area'] not in ('project','artifact','docker','publication') or not isinstance(item['id'],str)
                or not 0 < len(item['id']) <= 4096 or not isinstance(item['version'],str)
                or not re.fullmatch('[a-f0-9]{64}',item['version']) or (item['area'],item['id']) in seen):
            raise ValueError('Нужны точные ID и версии файлов из каталога.')
        seen.add((item['area'],item['id']))
    return sorted(items,key=lambda i:(i['area'],i['id']))


def access_binding(profile):
    fields = ('userId', 'profileId', 'role', 'generation')
    if 'appliedGeneration' in profile:
        fields += ('appliedGeneration',)
    return tuple(profile.get(key) for key in fields)


def context(profile, turn):
    if not turn or not turn.get('privateChat') or not turn.get('storageText') or not turn.get('messageId'):
        raise PermissionError('Удаление доступно по исходному сообщению владельца в личном чате.')
    binding = access_binding(profile)
    if binding != turn.get('storageBinding') or turn['chatId'] != str(turn['telegramId']):
        raise PermissionError('Профиль изменился.')
    return (*binding,turn['chatId'],turn.get('threadId'))


def notice_pages(rows):
    answer = 'Чтобы удалить весь перечисленный выбор, ответьте «да» именно на это последнее сообщение.'
    body = list_text(rows)
    # Telegram allows 4096 UTF-16 code units. Each part that can authorize deletion
    # is issued only after successful delivery of all preceding parts.
    token = selection_digest(rows)[:12]
    header = 'Выбор ' + token + ' · '
    digits = len(str(len(body) + 1))
    capacity = 4096 - len(header) - 2*digits - 2
    chunks = []
    chunk = []
    units = 0
    for char in body:
        cost = 1 if ord(char) <= 65535 else 2
        if units + cost > capacity:
            chunks.append(''.join(chunk))
            chunk = []
            units = 0
        chunk.append(char)
        units += cost
    if units + 1 + len(answer) <= capacity:
        chunks.append(''.join(chunk) + '\n' + answer)
    else:
        chunks.extend((''.join(chunk),answer))
    return [f'{header}{index}/{len(chunks)}\n{part}' for index,part in enumerate(chunks,1)]


async def request(broker, uid, profile, params):
    items = validated(params['items'])
    lock = broker.storage_locks.setdefault(uid,asyncio.Lock())
    async with lock:
        turn = broker.turns.get(uid)
        scope = context(profile,turn)
        async def current():
            checked = await broker.resolve(turn['telegramId'],require_generation=True)
            if checked['uid'] != uid or broker.turns.get(uid) is not turn or context(checked,turn) != scope:
                raise PermissionError('Личная команда изменилась.')
        await current()
        claim = (scope,turn['inputId'],items)
        if turn.get('storageAuthorized') != claim:
            selected = await broker.control.call('storage.delete',{'op':'select','uid':uid,'items':items,'text':turn['storageText']})
            if selected.get('status') == 'refresh_catalog':
                return {'status':'refresh_catalog','message':'Список файлов изменился или устарел. Обновите storage_files и сверьте имена и версии.'}
            rows = [Entry(**r) for r in selected['entries']]
            offer = broker.storage_offers.get(uid)
            direct = direct_command(turn['storageText'],rows,[Entry(**r) for r in selected['matches']],
                                    qualified=selected.get('qualifiedOnly') is True)
            bound = offer and (offer['scope'],offer['items']) == (scope,items) and offer['expires'] > time.monotonic()
            confirmed = (bound and turn.get('storageReply') == offer['messageId']
                         and approval(turn['storageText']) and turn['inputId'] != offer['inputId'])
            if not (direct or confirmed):
                if turn['storageText'].strip().casefold().rstrip('.!') in ('нет','отмена','отмени','не удаляй','no','cancel'):
                    return {'status':'cancelled'}
                if offer and offer['scope'] == scope and turn['inputId'] == offer['inputId']:
                    return {'status':'awaiting_confirmation'}
                await current()
                for notice in notice_pages(rows):
                    await current()
                    sent = await broker.control.call('storage.delete',{'op':'notice','uid':uid,'telegramId':turn['telegramId'],
                        'message':notice,'replyToMessageId':turn['messageId'],**({'threadId':turn['threadId']} if turn.get('threadId') else {})})
                await current()
                broker.storage_offers[uid] = dict(scope=scope,items=items,inputId=turn['inputId'],
                    messageId=str(sent['messageId']),expires=time.monotonic()+900)
                return {'status':'awaiting_confirmation'}
        turn['storageAuthorized'] = claim
        results = []
        for item in items:
            await current()
            key = hashlib.sha256(json.dumps([scope,turn['inputId'],item],sort_keys=True).encode()).hexdigest()
            try:
                if item['area'] == 'docker':
                    from . import project_compose
                    if item['id'] == 'retained-engine' and profile['role'] in ('user','guest'):
                        from . import project_compose_archive
                        result = await project_compose_archive.remove(broker,uid,profile,item,current)
                    elif profile['role'] not in ('creator','admin'):
                        raise PermissionError('Недостаточно прав.')
                    elif item['id'] == 'sha256:' + item['version']:
                        result = await project_compose.remove_image(broker,uid,profile,item['id'],current)
                    elif item['id'].startswith('volume:'):
                        result = await project_compose.remove_volume(broker,uid,profile,item,current)
                    else:
                        raise ValueError('Неизвестный объект Docker.')
                elif item['area'] == 'publication':
                    from . import project_publication
                    project, sep, revision = item['id'].partition('/')
                    if not sep or revision != item['version']:
                        raise PermissionError('Недостаточно прав.')
                    remove = (project_publication.remove_retained_revision if profile['role'] == 'guest'
                              else project_publication.remove_revision)
                    result = await remove(broker,uid,profile,project,revision,current)
                else:
                    result = await broker.control.call('storage.delete',{'uid':uid,'op':'apply','item':item,'commandId':key,
                        'ownerId':profile['userId'],'profileId':profile['profileId'],'role':profile['role'],
                        'generation':profile['generation']},timeout=None)
            except (OSError,RuntimeError,TimeoutError,ValueError):
                result = {'status':'unconfirmed'}
            messages = {'changed':'Файл или его версия изменились. Обновите каталог.', 'busy':'Файл сейчас занят записью.',
                'unreadable':'Не удалось прочитать файл для сверки.', 'restore_pending':'Восстановление файла ещё не завершилось.',
                'unverified':'Сервис не подтвердил принадлежность сохранённых данных. Файл сохранён.',
                'unconfirmed':'Сервис не подтвердил результат. Повторите тот же запрос и проверьте каталог.'}
            if item['area'] == 'docker':
                messages['busy'] = 'Docker сохранил объект. Его использует контейнер либо на образ ссылаются другие теги.'
            if item['area'] == 'publication':
                messages['active'] = ('Отзыв публикации ещё завершается. Повторите очистку после её остановки.'
                                      if profile['role'] == 'guest' else
                                      'Сайт использует эту версию. Сначала снимите её с публикации или выберите другую.')
            results.append({**item,**result,**({'message':messages[result['status']]} if result.get('status') in messages else {})})
        return {'status':'processed','items':results}
