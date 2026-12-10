# ABOUTME: Связывает нативное решение Codex с исходным личным чатом и сообщением бота.
# ABOUTME: Хранит квитанции и отпечатки без текста запросов Codex и ответов пользователя.
import asyncio
import hashlib
import json
import re
import secrets

from .ipc import RpcError


DECISION_METHODS = {
    'ingress.development-notices': (set(), set()),
    'ingress.development-notice-check': ({'id'}, set()),
    'ingress.development-notified': ({'id'}, {'messageId', 'deferred', 'rejected'}),
    'ingress.development-answer': ({'telegramId', 'chatId', 'messageId', 'replyTo', 'text'}, {'threadId', 'noticeId'}),
}
TELEGRAM_MESSAGE = re.compile(r'[1-9][0-9]{0,19}')
NOTICE_ID = re.compile(r'[0-9a-f]{32}')
FINGERPRINT = re.compile(r'[0-9a-f]{64}')
BB_THREAD = re.compile(r'thr_[a-z0-9]+')
BB_INTERACTION = re.compile(r'pint_[a-z0-9]+')
TABLE_JOIN = '''FROM development_notices n JOIN development_watches w USING (request_id)
                JOIN grants g USING (request_id)'''
NOTICE_FIELDS = 'n.*, w.bb_thread, w.topic, w.active, g.uid, g.owner, g.profile, g.generation, g.telegram, g.project, g.token'
STATUS_TEXT = {
    'accepted': 'Codex принял ваш ответ.',
    'answering': 'Подтверждения от Codex пока нет. Проверьте состояние запроса в BB.',
    'answer_unknown': 'Codex не подтвердил получение ответа. Проверьте состояние этого запроса в BB.',
    'stale': 'Запрос Codex изменился или закрылся. Проверьте его состояние в BB.',
}
TEMPORARILY_UNAVAILABLE = 'Передача ответов в Codex временно недоступна. Позже отправьте новый ответ на сообщение с вопросом.'
NATIVE_ONLY = 'Откройте тред в BB, чтобы увидеть запрос Codex и ответить там.'
NOTICE_MARKER = 'Запрос Hermes '
TELEGRAM_TEXT_MAX = 4096  # Telegram sendMessage contract.


class DevelopmentAuthorityChanged(PermissionError):
    """Auth returned a current identity that differs from the originating grant."""


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def validate_decision_params(method, params):
    if 'id' in params and not _matches(NOTICE_ID, params['id']):
        raise ValueError('Invalid development notice ID')
    if method == 'ingress.development-notified':
        for flag in ('deferred', 'rejected'):
            if set(params) == {'id', flag} and params[flag] is True:
                return
        if set(params) != {'id', 'messageId'} or not _matches(TELEGRAM_MESSAGE, params['messageId']):
            raise ValueError('Invalid development notice receipt')
    if method == 'ingress.development-answer':
        if (any(not _matches(TELEGRAM_MESSAGE, params[key]) for key in ('telegramId', 'chatId', 'messageId', 'replyTo'))
                or not isinstance(params['text'], str) or len(params['text']) > TELEGRAM_TEXT_MAX
                or 'noticeId' in params and not _matches(NOTICE_ID, params['noticeId'])):
            raise ValueError('Invalid development answer')


def _request_hash(view):
    value = view.get('requestHash')
    return value if _matches(FINGERPRINT, value) else None


def _notice_binding(view):
    # AIDEV-NOTE: Даже запрос, который можно открыть только в BB, показываем один раз.
    if digest := _request_hash(view):
        return digest
    return hashlib.sha256(json.dumps([view.get('kind'), view.get('text')], ensure_ascii=True).encode()).hexdigest()


def _human_questions(view):
    questions = view.get('questions')
    if (view.get('kind') != 'user_question' or view.get('choices') != ['answer']
            or not isinstance(questions, list) or not questions):
        return None
    # The runner has already checked the native option values and question identifiers.
    return questions


def _notice_text(watch, view):
    project = {'brai': 'Brai', 'admin': 'Admin'}[watch['project']]
    heading = f'Codex ждёт решения по проекту {project}. Тред в BB {watch["bb_thread"]}.'
    description = view.get('text')
    fields = [heading]
    actionable = bool(_request_hash(view))
    questions = _human_questions(view)
    if actionable and questions:
        for number, question in enumerate(questions, 1):
            optional = '' if question['required'] else ' (можно пропустить)'
            label = question.get('shortLabel')
            prompt = f'{label}\n{question["prompt"]}' if label and label != question['prompt'] else question['prompt']
            fields.append(f'{number}. {prompt}{optional}')
            for index, option in enumerate(question.get('options', ()), 1):
                label = option['label']
                if option.get('description'):
                    label += f' — {option["description"]}'
                fields.append(f'   {index}) {label}')
            if question['multiSelect']:
                fields.append('   Можно выбрать несколько вариантов.')
            if question['allowFreeText']:
                fields.append('   Можно написать свой вариант.')
        if len(questions) == 1:
            if questions[0].get('options'):
                fields.append('Ответьте на это сообщение номером или точной текстовой подписью варианта.')
                if questions[0]['multiSelect']:
                    fields.append('Для нескольких вариантов перечислите их номера через запятую.')
            if questions[0]['allowFreeText']:
                fields.append('Свой вариант можно написать обычным текстом в ответ на это сообщение.')
        else:
            fields.append('Ответьте на это сообщение. Для каждого вопроса напишите отдельную строку, '
                          'например «Ответ 1: 2» для выбора второго варианта.')
            if any(question['multiSelect'] for question in questions):
                fields.append('Для нескольких вариантов напишите их номера через запятую, например «Ответ 1: 1, 3».')
            if any(question['allowFreeText'] for question in questions):
                fields.append('Для своего варианта напишите «Ответ 1: текст ваш вариант».')
    elif actionable and view.get('kind') == 'plan' and isinstance(description, str) and description:
        fields.append(description)
        actions = [label for choice, label in (('allow_once', '«Разрешить один раз»'), ('deny', '«Отклонить»'))
                   if choice in view.get('choices', ())]
        actionable = bool(actions)
        if actions:
            fields.append('Ответьте на это сообщение точной фразой ' + ' или '.join(actions) + '.')
    else:
        actionable = False
    if not actionable:
        if view.get('kind') == 'command':
            fields.append('Codex запрашивает разрешение выполнить команду на сервере.')
        fields.append(NATIVE_ONLY)
    text = '\n\n'.join(fields)
    with_marker = f'{text}\n\n{NOTICE_MARKER}{"0" * 32}'
    if len(with_marker.encode('utf-16-le')) // 2 > TELEGRAM_TEXT_MAX:
        return f'{heading}\n\nЗапрос слишком длинный для сообщения в Telegram. {NATIVE_ONLY}', False
    return text, actionable


def _question_answer(question, value, *, natural=False):
    options = question.get('options', ())
    if options and re.fullmatch(r'[0-9]+(?:[ \t]*,[ \t]*[0-9]+)*', value):
        selection = [item.strip() for item in value.split(',')]
        if (len(selection) != len(set(selection)) or len(selection) > 1 and not question['multiSelect']
                or any(not re.fullmatch(r'[1-9][0-9]*', item) or len(item) > len(str(len(options)))
                       or int(item) > len(options) for item in selection)):
            return None
        return {'selected': [options[int(item) - 1]['value'] for item in selection]}
    labels = [option['value'] for option in options if option['label'] == value]
    if len(labels) == 1:
        return {'selected': labels}
    if len(labels) > 1:
        return None
    if question['allowFreeText'] and value.startswith('текст ') and value[6:].strip():
        return {'selected': [], 'freeText': value[6:].strip()}
    if natural and question['allowFreeText'] and value:
        return {'selected': [], 'freeText': value}
    return None


def _decision(view, text):
    if questions := _human_questions(view):
        text = text.strip()
        if len(questions) == 1 and not text.startswith('Ответ 1:'):
            answer = _question_answer(questions[0], text, natural=True)
            return {'kind': 'user_answer', 'answers': {questions[0]['id']: answer}} if answer else None
        answers = {}
        for line in text.splitlines():
            match = re.fullmatch(r'Ответ ([1-9][0-9]*):[ \t]+(.+)', line.strip())
            if not match or len(match[1]) > len(str(len(questions))) or int(match[1]) > len(questions):
                return None
            question = questions[int(match[1]) - 1]
            if question['id'] in answers:
                return None
            answer = _question_answer(question, match[2])
            if not answer:
                return None
            answers[question['id']] = answer
        if answers and all(not question['required'] or question['id'] in answers for question in questions):
            return {'kind': 'user_answer', 'answers': answers}
        return None
    if view.get('kind') != 'plan':
        return None
    answer = {'Разрешить один раз': 'allow_once', 'Отклонить': 'deny'}.get(text.strip())
    return {'decision': answer} if answer in view.get('choices', ()) else None


class DevelopmentDecisions:
    """Runs only in the root broker, on its existing protected grant database."""

    def __init__(self, db, resolve, runner):
        self.db = db
        self.resolve = resolve
        self.runner = runner
        self.polling = asyncio.Lock()
        self.db.executescript('''
            CREATE TABLE IF NOT EXISTS development_watches (
                request_id TEXT PRIMARY KEY, chat TEXT NOT NULL, topic INTEGER, input_id TEXT NOT NULL,
                bb_thread TEXT UNIQUE, active INTEGER NOT NULL DEFAULT 1
            );
            CREATE TABLE IF NOT EXISTS development_notices (
                request_id TEXT NOT NULL, interaction_id TEXT NOT NULL, binding TEXT NOT NULL,
                chat TEXT NOT NULL, dispatch_id TEXT UNIQUE, message_id TEXT, answer_id TEXT,
                state TEXT NOT NULL DEFAULT 'queued',
                PRIMARY KEY (request_id, interaction_id, binding), UNIQUE (chat, message_id), UNIQUE (chat, answer_id)
            );
            CREATE INDEX IF NOT EXISTS development_watches_active
                ON development_watches(active) WHERE bb_thread IS NOT NULL;
        ''')

    def stage(self, request_id, turn):
        origin = (turn['chatId'], turn.get('threadId'), turn['inputId'])
        if origin[0] != turn['telegramId'] or not _matches(TELEGRAM_MESSAGE, origin[0]):
            raise PermissionError('Development watch requires an originating private chat')
        with self.db:
            self.db.execute('''INSERT OR IGNORE INTO development_watches (request_id,chat,topic,input_id)
                               VALUES (?,?,?,?)''', (request_id, *origin))
            row = self.db.execute('SELECT chat,topic,input_id FROM development_watches WHERE request_id=?',
                                  (request_id,)).fetchone()
            if tuple(row) != origin:
                raise PermissionError('Development origin changed')

    def confirm(self, request_id, thread):
        if not _matches(BB_THREAD, thread):
            raise ValueError('Invalid development thread')
        with self.db:
            row = self.db.execute('SELECT bb_thread FROM development_watches WHERE request_id=?',
                                  (request_id,)).fetchone()
            if row is None:  # Existing grants created before the decision route have no originating topic.
                return
            if row['bb_thread'] is not None and row['bb_thread'] != thread:
                raise PermissionError('Development receipt changed')
            self.db.execute('UPDATE development_watches SET bb_thread=? WHERE request_id=?', (thread, request_id))

    async def _authorize(self, row):
        current = await self.resolve(row['telegram'], require_generation=True)
        if current.get('role') != 'creator' or any(current.get(key) != row[column] for key, column in (
                ('uid', 'uid'), ('userId', 'owner'), ('profileId', 'profile'), ('generation', 'generation'),
                ('telegramId', 'telegram'))):
            raise DevelopmentAuthorityChanged('Development authority changed')

    async def _runner(self, row, operation, **payload):
        request = {'project': row['project'], 'requestId': row['request_id'], 'claimToken': row['token']}

        async def authorize():
            await self._authorize(row)

        return await self.runner(request, authorize, operation=operation,
                                 payload={'threadId': row['bb_thread'], **payload})

    @staticmethod
    def _views(row, pending):
        views = {}
        for view in pending:
            if (not isinstance(view, dict) or view.get('threadId') != row['bb_thread']
                    or not _matches(BB_INTERACTION, view.get('interactionId')) or view['interactionId'] in views):
                raise ValueError('Invalid development interaction association')
            views[view['interactionId']] = view
        return views

    def _retire(self, request_id):
        with self.db:
            self.db.execute('UPDATE development_watches SET active=0 WHERE request_id=?', (request_id,))
            self.db.execute('''UPDATE development_notices SET state='stale' WHERE request_id=?
                               AND state IN ('queued','reserved','delivered')''', (request_id,))

    async def notices(self):
        if self.polling.locked():
            return {'notices': []}
        async with self.polling:
            watches = self.db.execute('''SELECT w.*, g.uid, g.owner, g.profile, g.generation, g.telegram, g.project, g.token
                                         FROM development_watches w JOIN grants g USING (request_id)
                                         WHERE active=1 AND bb_thread IS NOT NULL ORDER BY w.rowid''').fetchall()
            candidates = []
            for watch in watches:
                try:
                    await self._authorize(watch)
                    snapshot = await self._runner(watch, 'development.pending')
                    if snapshot['state'] == 'finished':
                        self._retire(watch['request_id'])
                    elif snapshot['state'] == 'pending':
                        views = self._views(watch, snapshot['interactions'])
                        candidates.extend(self._queue(watch, views))
                except DevelopmentAuthorityChanged:
                    self._retire(watch['request_id'])
                except (RpcError, OSError, ValueError):
                    # Authorization/transport errors leave the watch intact for a fresh check.
                    continue

            for watch, view, rowid in sorted(candidates, key=lambda item: item[2]):
                text, _ = _notice_text(watch, view)
                dispatch = secrets.token_hex(16)
                with self.db:
                    change = self.db.execute('''UPDATE development_notices SET state='reserved', dispatch_id=?
                        WHERE rowid=? AND state IN ('queued','reserved')''', (dispatch, rowid))
                if change.rowcount:
                    notice = {'id': dispatch, 'chatId': watch['chat'], 'text': f'{text}\n\n{NOTICE_MARKER}{dispatch}'}
                    if watch['topic'] is not None:
                        notice['threadId'] = watch['topic']
                    return {'notices': [notice]}
        return {'notices': []}

    def _queue(self, watch, views):
        request_id = watch['request_id']
        current = {(interaction, _notice_binding(view)): view for interaction, view in views.items()}
        with self.db:
            for interaction, binding in current:
                self.db.execute('''INSERT OR IGNORE INTO development_notices (request_id,interaction_id,binding,chat)
                                   VALUES (?,?,?,?)''', (request_id, interaction, binding, watch['chat']))
            rows = self.db.execute('''SELECT rowid, interaction_id, binding, state FROM development_notices
                                      WHERE request_id=? AND state IN ('queued','reserved','delivered')''',
                                   (request_id,)).fetchall()
            candidates = []
            for rowid, interaction, binding, state in rows:
                view = current.get((interaction, binding))
                if view is None:
                    self.db.execute("UPDATE development_notices SET state='stale' WHERE rowid=?", (rowid,))
                elif state != 'delivered':
                    candidates.append((watch, view, rowid))
        return candidates

    async def notice_check(self, id):
        row = self.db.execute(f'SELECT {NOTICE_FIELDS} {TABLE_JOIN} WHERE dispatch_id=?', (id,)).fetchone()
        if row is None or row['state'] != 'reserved' or not row['active']:
            return {'allowed': False}
        try:
            await self._authorize(row)
        except DevelopmentAuthorityChanged:
            self._retire(row['request_id'])
            return {'allowed': False}
        except PermissionError:
            return {'allowed': False}
        with self.db:
            change = self.db.execute('''UPDATE development_notices SET state='sending' WHERE dispatch_id=?
                AND state='reserved' AND request_id IN (SELECT request_id FROM development_watches WHERE active=1)''', (id,))
        return {'allowed': change.rowcount == 1}

    def notified(self, id, messageId=None, deferred=False, rejected=False):
        with self.db:
            if deferred:
                row = self.db.execute('SELECT state, message_id FROM development_notices WHERE dispatch_id=?',
                                      (id,)).fetchone()
                if row is not None and (row['state'] not in ('reserved', 'stale') or row['message_id'] is not None):
                    raise ValueError('Development notice already authorized for sending')
                # Reinsert at the back of the queue. A stale copy of the old dispatch cannot send.
                self.db.execute('''UPDATE development_notices SET dispatch_id=NULL, state='queued',
                    rowid=(SELECT max(rowid)+1 FROM development_notices) WHERE dispatch_id=? AND state='reserved' ''', (id,))
                return {'ok': True}
            if rejected:
                self.db.execute("UPDATE development_notices SET state='send_rejected' WHERE dispatch_id=? AND state='sending'", (id,))
                row = self.db.execute('SELECT state FROM development_notices WHERE dispatch_id=?', (id,)).fetchone()
                if row is None or row['state'] != 'send_rejected':
                    raise ValueError('Invalid rejected development delivery')
                return {'ok': True}
            self.db.execute("""UPDATE development_notices SET state='delivered',message_id=?
                                WHERE dispatch_id=? AND state='sending' """, (messageId, id))
            row = self.db.execute('SELECT message_id FROM development_notices WHERE dispatch_id=?', (id,)).fetchone()
            if row is None or row['message_id'] != messageId:
                raise ValueError('Invalid development notice receipt')
        return {'ok': True}

    @staticmethod
    def _handled(text):
        return {'handled': True, 'text': text}

    async def answer(self, telegramId, chatId, messageId, replyTo, text, threadId=None, noticeId=None):
        if telegramId != chatId or int(messageId) <= int(replyTo):
            return {'handled': False}
        row = self.db.execute(f'''SELECT {NOTICE_FIELDS} {TABLE_JOIN}
                                  WHERE n.chat=? AND n.message_id=? AND w.topic IS ?''',
                              (chatId, replyTo, threadId)).fetchone()
        if row is None and noticeId is not None:
            row = self.db.execute(f'''SELECT {NOTICE_FIELDS} {TABLE_JOIN}
                WHERE n.chat=? AND w.topic IS ? AND n.dispatch_id=? AND n.state='sending' AND n.message_id IS NULL''',
                (chatId, threadId, noticeId)).fetchone()
        if row is None or row['telegram'] != telegramId:
            return {'handled': False}
        try:
            await self._authorize(row)
        except PermissionError:
            return self._handled('Проверить ваши права для этого запроса не удалось.')
        if row['message_id'] is None:
            return self._handled('Доставка вопроса не подтверждена. Проверьте тред в BB.')
        if row['state'] in STATUS_TEXT:
            return self._handled(STATUS_TEXT[row['state']])
        if not row['active']:
            return self._handled(STATUS_TEXT['stale'])
        if row['answer_id'] is not None and int(messageId) <= int(row['answer_id']):
            return self._handled(TEMPORARILY_UNAVAILABLE)
        try:
            snapshot = await self._runner(row, 'development.pending')
            if snapshot['state'] == 'outcome_unknown':
                return self._handled('Не удалось проверить запрос Codex. Попробуйте ответить позже.')
            if snapshot['state'] == 'finished':
                self._retire(row['request_id'])
                return self._handled(STATUS_TEXT['stale'])
            view = self._views(row, snapshot['interactions']).get(row['interaction_id'])
        except (RpcError, OSError, ValueError):
            return self._handled('Не удалось проверить запрос Codex. Попробуйте ответить позже.')
        if view is None or _notice_binding(view) != row['binding']:
            self._state(row, 'delivered', 'stale')
            return self._handled(STATUS_TEXT['stale'])
        if not _notice_text(row, view)[1]:
            return self._handled(NATIVE_ONLY)
        decision = _decision(view, text)
        if decision is None:
            return self._handled('Ответьте на сообщение бота одной из фраз или в формате, указанном в нём.')
        try:
            await self._authorize(row)
        except PermissionError:
            return self._handled('Проверить ваши права для этого запроса не удалось.')

        # AIDEV-NOTE: После этой записи неизвестный исход не даёт повторить внешнюю мутацию.
        with self.db:
            claimed = self.db.execute('''UPDATE development_notices SET state='answering',answer_id=?
                WHERE dispatch_id=? AND state='delivered' AND answer_id IS ?
                AND request_id IN (SELECT request_id FROM development_watches WHERE active=1)
                AND NOT EXISTS (SELECT 1 FROM development_notices WHERE chat=? AND answer_id=?)''',
                (messageId, row['dispatch_id'], row['answer_id'], chatId, messageId))
        if not claimed.rowcount:
            outcome = self.db.execute('SELECT state, answer_id FROM development_notices WHERE dispatch_id=?',
                                      (row['dispatch_id'],)).fetchone()
            if outcome['state'] == 'delivered' and outcome['answer_id'] is not None:
                return self._handled(TEMPORARILY_UNAVAILABLE)
            return self._handled(STATUS_TEXT.get(outcome['state'], STATUS_TEXT['stale']))
        try:
            result = await self._runner(row, 'development.resolve', interactionId=row['interaction_id'],
                                        requestHash=row['binding'], decision=decision)
            state = 'accepted' if result['state'] == 'accepted' else 'answer_unknown'
        except (PermissionError, ValueError):
            state = 'stale'
        except RpcError as error:
            if error.code == -32601:
                # The old runner had no mutation handler. Only a new Telegram reply may try again.
                self._state(row, 'answering', 'delivered')
                return self._handled(TEMPORARILY_UNAVAILABLE)
            state = 'answer_unknown'
        except OSError:
            state = 'answer_unknown'
        self._state(row, 'answering', state)
        return self._handled(STATUS_TEXT[state])

    def _state(self, row, previous, state):
        with self.db:
            self.db.execute('UPDATE development_notices SET state=? WHERE dispatch_id=? AND state=?',
                            (state, row['dispatch_id'], previous))
