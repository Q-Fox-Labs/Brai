# ABOUTME: Читает ожидающие решения Codex и передаёт подтверждённый ответ через публичный SDK BB.
# ABOUTME: Сверяет полномочия владельца и отпечаток показанного запроса перед отправкой решения.
"""Ожидающие решения одного подтверждённого BB-треда.

pending возвращает текст плана или пояснения в text, а вопросы в questions.
choices и requestHash связывают ответ с показанным запросом.
У закрытого для Hermes запроса choices пуст, requestHash равен None. Вызовы
получают authorize, асинхронную проверку исходного владельца. При отказе она
выбрасывает PermissionError. Accepted с bbStatus=resolving подтверждает приём
решения BB, пока рабочий процесс ещё получает его.
"""
import asyncio
from contextlib import suppress
import hashlib
import hmac
import json
import os
from pathlib import Path
import re
import unicodedata


THREAD_ID = re.compile(r'thr_[a-z0-9]+')
PROJECT_ID = re.compile(r'proj_[a-z0-9]+')
INTERACTION_ID = re.compile(r'pint_[a-z0-9]+')
HEX_ID = re.compile(r'[0-9a-f]{64}')
APPROVALS = ('allow_once', 'deny')
ASK_USER_QUESTION = 'ask-user-question'
ASK_ORIGIN = {'kind': 'plugin', 'pluginId': ASK_USER_QUESTION, 'rendererId': ASK_USER_QUESTION}
_SENSITIVE = re.compile(
    r'(?i)\b[0-9a-f]{64}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|'
    r'\b(?:github_pat_|gh[pousr]_|sk-(?:proj-)?|xox[baprs]-)[A-Za-z0-9_-]{12,}|'
    r'\b(?:authorization|[A-Z0-9_]*?(?:(?:api|access|account)[_-]?key|password|secret|token)|cookie)["\']?\s*[=:]\s*\S|'
    r'--(?:password|token|api-key|client-secret)(?:=|\s+)\S|\b(?:bearer|basic)\s+[A-Za-z0-9_./+=-]{12,}|'
    r'\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b|'
    r'https?://[^\s/@]+:[^\s/@]+@|\b\d{8,}:AA[A-Za-z0-9_-]{25,}\b',
)
_BLOCKED = {
    'command': 'Команду на хосте подтверждает оператор BB.',
    'file_change': 'Изменения файлов подтверждает оператор BB.',
    'permission_grant': 'Выдачу прав подтверждает оператор BB.',
    'tool_use': 'Запрос инструмента рассматривает оператор BB.',
    'unsupported': 'Этот запрос рассматривает оператор BB.',
}

_SDK_BRIDGE = '''
import { pathToFileURL } from 'node:url';
const { createBBSdk, BbHttpError } = await import(pathToFileURL(process.argv[1]).href);
const sdk = createBBSdk();
const interactions = sdk.threads.interactions;
let raw = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) raw += chunk;
const { method, args } = JSON.parse(raw);
let result;
switch (method) {
  case 'list': result = await interactions.list(args); break;
  case 'get': result = await interactions.get(args); break;
  case 'resolve': result = await interactions.resolve(args); break;
  case 'respond': result = await interactions.respond(args); break;
  case 'questionSource': {
    const [thread, installed] = await Promise.all([sdk.threads.get(args), sdk.plugins.list()]);
    const plugin = installed.plugins.find((entry) => entry.id === 'ask-user-question');
    result = { threadId: thread.id, providerId: thread.providerId, plugin: plugin && {
      id: plugin.id, enabled: plugin.enabled, status: plugin.status, source: plugin.source,
      provenance: plugin.provenance, isOrphanedBuiltin: plugin.isOrphanedBuiltin,
    }};
    break;
  }
  case 'turnScope': {
    const target = { threadId: args.threadId };
    const types = ['client/turn/requested', 'turn/started', 'turn/input/accepted', 'turn/completed',
      'system/manager/user_message', 'thread/context/cleared'];
    const thread = await sdk.threads.get(target).catch((error) => {
      if (error instanceof BbHttpError && error.status === 404) return null;
      throw error;
    });
    if (!thread || thread.archivedAt != null || thread.deletedAt != null) {
      result = { threadId: args.threadId, closed: true };
      break;
    }
    const [queued, events] = await Promise.all([sdk.threads.queuedMessages.list(target),
      sdk.threads.events.list({ ...target, types, limit: '4', order: 'asc' })]);
    result = {
      threadId: thread.id, providerId: thread.providerId, projectId: thread.projectId,
      closed: false,
      queued: queued.length > 0,
      events: events.map(({ threadId, seq, type, scope, data }) => ({
        threadId, seq, type, scope,
        requestId: data.requestId ?? data.clientRequestId,
        initial: type === 'client/turn/requested' && data.source === 'spawn'
          && scope.kind === 'thread'
          && data.input?.length === 1 && data.input[0].type === 'text' && data.input[0].mentions?.length === 0
          && data.input[0].text === args.expectedPrompt,
      })),
    };
    break;
  }
  default: throw new Error('Unsupported method');
}
process.stdout.write(JSON.stringify(result));
'''


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _plain(value):
    return isinstance(value, str) and all(
        character in '\n\t' or unicodedata.category(character) not in ('Cc', 'Cf', 'Cs')
        for character in value
    )


def _safe_to_present(value, claim_token):
    if isinstance(value, str):
        return _plain(value) and not (claim_token and claim_token in value) and not _SENSITIVE.search(value)
    if isinstance(value, list):
        return all(_safe_to_present(item, claim_token) for item in value)
    if isinstance(value, dict):
        return all(_safe_to_present(key, claim_token) and _safe_to_present(item, claim_token)
                   for key, item in value.items())
    return True


def _header(row, thread_id):
    if (not isinstance(row, dict) or row.get('threadId') != thread_id
            or not _matches(INTERACTION_ID, row.get('id'))):
        raise ValueError('Invalid BB interaction identity')
    return {'threadId': thread_id, 'interactionId': row['id'], 'turnId': row.get('turnId')}


def _blocked(header, kind, text):
    return {**header, 'turnId': None, 'kind': kind, 'text': text, 'choices': [], 'requestHash': None}


def _is_builtin_question(row):
    payload = row.get('payload')
    return (row.get('origin') == ASK_ORIGIN and row.get('turnId') is None and row.get('providerId') is None
            and isinstance(payload, dict) and payload.get('kind') == 'plugin')


def _interaction_in_turn(row, turn_id):
    origin = row.get('origin')
    return row.get('turnId') == turn_id or (row.get('turnId') is None and isinstance(origin, dict)
                                           and origin.get('kind') == 'plugin')


def _first_turn(scope, thread_id, expected_project_id):
    if (not isinstance(scope, dict) or scope.get('threadId') != thread_id
            or scope.get('projectId') != expected_project_id or scope.get('providerId') != 'codex'
            or scope.get('closed') is not False):
        return 'finished', None
    events = scope.get('events')
    if not isinstance(events, list) or not all(
            isinstance(event, dict) and event.get('threadId') == thread_id and type(event.get('seq')) is int
            for event in events):
        return 'finished', None
    types = [event.get('type') for event in events]
    initial_types = ['client/turn/requested', 'turn/started', 'turn/input/accepted']
    if types != initial_types[:len(types)] or (events and events[0].get('initial') is not True):
        return 'finished', None
    if len(events) < len(initial_types):
        return 'pending', None
    requested, started, accepted = events
    turn = started.get('scope')
    request_id = requested.get('requestId')
    if (scope.get('queued') is not False or not isinstance(turn, dict) or turn.get('kind') != 'turn'
            or not isinstance(turn.get('turnId'), str) or not turn['turnId']
            or accepted.get('scope') != turn or not isinstance(request_id, str) or not request_id
            or accepted.get('requestId') != request_id or not requested['seq'] < started['seq'] < accepted['seq']):
        return 'finished', None
    return 'pending', turn['turnId']


def _questions(payload):
    questions = payload.get('questions')
    if not isinstance(questions, list) or not questions:
        raise ValueError('Incomplete BB question')
    ids = set()
    for question in questions:
        if (not isinstance(question, dict) or not isinstance(question.get('id'), str)
                or not question['id'].strip() or question['id'] in ids
                or not isinstance(question.get('prompt'), str) or not question['prompt'].strip()
                or any(type(question.get(key)) is not bool for key in ('required', 'multiSelect', 'allowFreeText'))
                or ('shortLabel' in question and not isinstance(question['shortLabel'], str))):
            raise ValueError('Incomplete BB question')
        ids.add(question['id'])
        options = question.get('options', [])
        if not isinstance(options, list) or (not options and not question['allowFreeText']):
            raise ValueError('Incomplete BB answer options')
        values = set()
        for option in options:
            if (not isinstance(option, dict) or not isinstance(option.get('value'), str)
                    or not option['value'].strip() or option['value'] in values
                    or not isinstance(option.get('label'), str) or not option['label'].strip()
                    or ('description' in option and not isinstance(option['description'], str))):
                raise ValueError('Incomplete BB answer option')
            values.add(option['value'])
    return questions


def _builtin_questions(payload):
    """Проверить формат встроенного AskUserQuestion без превью и дополнительных полей."""
    data = payload.get('data')
    presentation = {'label': {'pending': 'Asking a question', 'completed': 'Asked'},
                    'icon': {'glyph': 'MessageQuestion'}}
    if (set(payload) - {'kind', 'title', 'data', 'presentation'} or not isinstance(data, dict)
            or set(data) != {'questions'} or not isinstance(data['questions'], list)
            or not 1 <= len(data['questions']) <= 10 or payload.get('presentation') not in (None, presentation)):
        raise ValueError('Unsupported BB question form')
    questions = []
    for index, question in enumerate(data['questions']):
        if (not isinstance(question, dict)
                or set(question) != {'id', 'prompt', 'shortLabel', 'multiSelect', 'options', 'allowFreeText'}
                or question['id'] != f'q{index}' or question['allowFreeText'] is not True
                or not isinstance(question['shortLabel'], str) or not question['shortLabel'].strip()
                or not isinstance(question['options'], list) or not 2 <= len(question['options']) <= 4):
            raise ValueError('Unsupported BB question form')
        for option_index, option in enumerate(question['options']):
            if (not isinstance(option, dict) or set(option) != {'value', 'label', 'description'}
                    or option['value'] != f'q{index}o{option_index}'
                    or not isinstance(option['description'], str) or not option['description'].strip()):
                raise ValueError('Unsupported BB question form option')
        questions.append({**question, 'required': True})
    expected = questions[0]['shortLabel'] if len(questions) == 1 else f'{len(questions)} questions'
    if payload.get('title') != expected:
        raise ValueError('Unexpected BB question form title')
    return _questions({'questions': questions})


def _plan_text(payload):
    subject = payload['subject']
    if (set(subject) != {'kind', 'itemId', 'plan', 'planFilePath'}
            or set(payload) != {'kind', 'subject', 'reason', 'availableDecisions'}
            or not isinstance(subject['itemId'], str) or not subject['itemId']):
        raise ValueError('Not a BB plan text review')
    plan, path, reason = subject['plan'], subject['planFilePath'], payload['reason']
    if (not isinstance(plan, str) or not plan.strip() or (path is not None and not isinstance(path, str))
            or (reason is not None and not isinstance(reason, str))):
        raise ValueError('Incomplete BB plan')
    text = 'План\n' + plan
    if path is not None:
        text += '\n\nФайл плана\n' + path
    if reason:
        text += '\n\nПричина\n' + reason
    return text


def _snapshot(header, row, kind, text, choices, questions, claim_token, initial_turn):
    if not _safe_to_present([text, questions], claim_token):
        return _blocked(header, kind, 'Содержимое запроса требует защищённого окна BB. Откройте запрос там.')
    shown = {**header, 'kind': kind, 'text': text, 'choices': choices}
    if questions is not None:
        shown['questions'] = questions
    identity = {key: row.get(key) for key in ('providerId', 'providerThreadId', 'providerRequestId',
                                             'origin', 'createdAt', 'expiresAt', 'payload')}
    encoded = json.dumps([initial_turn, shown, identity], ensure_ascii=False, sort_keys=True, separators=(',', ':'),
                         allow_nan=False).encode()
    return {**shown, 'requestHash': hashlib.sha256(encoded).hexdigest()}


def _view(row, thread_id, claim_token, *, initial_turn, allow_builtin_question=False):
    header = _header(row, thread_id)
    origin = row.get('origin')
    payload = row.get('payload')
    if row.get('statusReason') is not None or row.get('resolution') is not None:
        return _blocked(header, 'unsupported', _BLOCKED['unsupported'])
    if _is_builtin_question(row) and allow_builtin_question:
        try:
            questions = _builtin_questions(payload)
        except ValueError:
            return _blocked(header, 'unsupported', _BLOCKED['unsupported'])
        return _snapshot(header, row, 'user_question', '', ['answer'], questions, claim_token, initial_turn)
    if (row.get('providerId') != 'codex' or not isinstance(payload, dict)
            or (origin is not None and (not isinstance(origin, dict) or origin.get('kind') != 'provider'))):
        return _blocked(header, 'unsupported', _BLOCKED['unsupported'])
    if not _safe_to_present(header, claim_token) or not isinstance(header['turnId'], str) or not header['turnId']:
        return _blocked(header, 'unsupported', _BLOCKED['unsupported'])
    questions = None
    if payload.get('kind') == 'approval' and isinstance(payload.get('subject'), dict):
        kind = payload['subject'].get('kind')
        if kind != 'plan':
            kind = kind if isinstance(kind, str) and kind in _BLOCKED else 'unsupported'
            return _blocked(header, kind, _BLOCKED[kind])
        available = payload.get('availableDecisions')
        choices = [choice for choice in APPROVALS if choice in available] if isinstance(available, list) else []
        if not choices:
            return _blocked(header, kind, 'Для согласования этого плана требуется оператор BB.')
        try:
            text = _plan_text(payload)
        except ValueError:
            return _blocked(header, kind, 'Для проверки этого запроса требуется оператор BB.')
    elif payload.get('kind') == 'user_question':
        kind, text, choices = 'user_question', '', ['answer']
        try:
            questions = _questions(payload)
        except ValueError:
            return _blocked(header, kind, 'Для просмотра всех вариантов откройте вопрос в BB.')
    else:
        return _blocked(header, 'unsupported', _BLOCKED['unsupported'])
    return _snapshot(header, row, kind, text, choices, questions, claim_token, initial_turn)


def _resolution(view, decision):
    if not isinstance(decision, dict):
        raise ValueError('Invalid development decision')
    if view['kind'] == 'plan':
        if set(decision) != {'decision'} or decision['decision'] not in view['choices']:
            raise ValueError('Decision unavailable for this operation')
        if decision['decision'] == 'allow_once':
            return {'decision': 'allow_once', 'grantedPermissions': None}
        return {'decision': 'deny'}
    if (view['kind'] != 'user_question' or set(decision) != {'kind', 'answers'} or decision['kind'] != 'user_answer'
            or not isinstance(decision['answers'], dict)):
        raise ValueError('Invalid answers to BB questions')
    answers = decision['answers']
    questions = {question['id']: question for question in view['questions']}
    if answers.keys() - questions.keys():
        raise ValueError('Unknown BB question')
    submitted = {}
    for question_id, question in questions.items():
        if question_id not in answers:
            if question['required']:
                raise ValueError('Required BB question has no answer')
            continue
        answer = answers[question_id]
        if not isinstance(answer, dict) or not set(answer) <= {'selected', 'freeText'}:
            raise ValueError('Invalid BB answer')
        selected = answer.get('selected', [])
        allowed = {option['value'] for option in question.get('options', [])}
        if (not isinstance(selected, list) or any(not isinstance(value, str) or value not in allowed for value in selected)
                or len(selected) != len(set(selected)) or (len(selected) > 1 and not question['multiSelect'])):
            raise ValueError('Invalid BB selection')
        result = {'selected': selected.copy()}
        if 'freeText' in answer:
            free_text = answer['freeText']
            if (not question['allowFreeText'] or not _plain(free_text) or not free_text.strip() or selected
                    or len(free_text.encode('utf-16-le')) // 2 > 4096):
                raise ValueError('Invalid BB free-text answer')
            result['freeText'] = free_text
        if not selected and 'freeText' not in result:
            raise ValueError('Empty BB answer')
        submitted[question_id] = result
    return {'kind': 'user_answer', 'answers': submitted}


class DevelopmentInteractions:
    """Использовать публичный SDK BB из непривилегированного процесса владельца BB."""

    def __init__(self, sdk_path, *, node_path=Path('/usr/local/bin/node')):
        self.sdk_path = Path(sdk_path)
        self.node_path = Path(node_path)
        if not self.sdk_path.is_absolute() or not self.node_path.is_absolute():
            raise ValueError('Absolute BB SDK and Node paths required')

    async def _exchange(self, method, args):
        if os.getuid() == 0 or os.geteuid() == 0:
            raise PermissionError('BB SDK requires a non-root account')
        env = {'HOME': str(Path.home()), 'PATH': os.environ.get('PATH', os.defpath)}
        if data_dir := os.environ.get('BB_DATA_DIR'):
            env['BB_DATA_DIR'] = data_dir
        try:
            process = await asyncio.create_subprocess_exec(
                self.node_path, '--input-type=module', '-e', _SDK_BRIDGE, str(self.sdk_path),
                env=env,
                stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            )
            try:
                output, _ = await process.communicate(json.dumps({'method': method, 'args': args}).encode())
            except asyncio.CancelledError:
                with suppress(ProcessLookupError):
                    process.kill()
                await process.wait()
                raise
            if process.returncode != 0:
                raise ConnectionError('BB interactions unavailable')
            return json.loads(output)
        except (OSError, ValueError):
            raise ConnectionError('BB interactions unavailable') from None

    async def _builtin_available(self, thread_id):
        source = await self._exchange('questionSource', {'threadId': thread_id})
        return (isinstance(source, dict) and source.get('threadId') == thread_id and source.get('providerId') == 'codex'
                and source.get('plugin') == {'id': ASK_USER_QUESTION, 'enabled': True, 'status': 'running',
                                             'source': 'builtin:ask-user-question', 'provenance': 'builtin',
                                             'isOrphanedBuiltin': False})

    async def _turn_scope(self, thread_id, expected_project_id, expected_prompt):
        if not _matches(PROJECT_ID, expected_project_id) or not isinstance(expected_prompt, str) or not expected_prompt:
            return 'finished', None
        scope = await self._exchange('turnScope', {'threadId': thread_id, 'expectedPrompt': expected_prompt})
        return _first_turn(scope, thread_id, expected_project_id)

    async def watch(self, thread_id, *, authorize, claim_token=None, expected_project_id=None, expected_prompt=None):
        """Вернуть состояние исходного хода и безопасные представления ожидающих запросов."""
        if not _matches(THREAD_ID, thread_id) or (claim_token is not None and not _matches(HEX_ID, claim_token)):
            raise ValueError('Invalid BB thread or claim identity')
        await authorize()
        state, turn_id = await self._turn_scope(thread_id, expected_project_id, expected_prompt)
        if state == 'finished':
            return {'state': state}
        if turn_id is None:
            return {'state': state, 'interactions': []}
        rows = await self._exchange('list', {'threadId': thread_id})
        if not isinstance(rows, list) or not all(isinstance(row, dict) for row in rows):
            raise ConnectionError('Invalid BB interactions response')
        waiting = [row for row in rows if row.get('status') == 'pending']
        builtin = False
        if waiting:
            builtin = any(_is_builtin_question(row) for row in waiting) and await self._builtin_available(thread_id)
            state, turn_id = await self._turn_scope(thread_id, expected_project_id, expected_prompt)
            if state == 'finished':
                return {'state': state}
        result = [_view(row, thread_id, claim_token, initial_turn=turn_id, allow_builtin_question=builtin) for row in waiting
                  if turn_id is not None and _interaction_in_turn(row, turn_id)]
        if len({view['interactionId'] for view in result}) != len(result):
            raise ConnectionError('Duplicate BB interaction identity')
        await authorize()
        return {'state': state, 'interactions': result}

    async def pending(self, thread_id, **options):
        """Вернуть только список проверенных ожидающих запросов."""
        return (await self.watch(thread_id, **options)).get('interactions', [])

    async def resolve(self, thread_id, interaction_id, request_hash, decision, *, authorize, claim_token=None,
                      expected_project_id=None, expected_prompt=None):
        """Отправить одно подтверждённое решение. Не повторять вызов при неизвестном исходе."""
        if (not _matches(THREAD_ID, thread_id) or not _matches(INTERACTION_ID, interaction_id)
                or not _matches(HEX_ID, request_hash) or (claim_token is not None and not _matches(HEX_ID, claim_token))):
            raise ValueError('Invalid BB decision identity')
        await authorize()
        args = {'threadId': thread_id, 'interactionId': interaction_id}
        row = await self._exchange('get', args)
        if not isinstance(row, dict) or row.get('status') != 'pending' or row.get('id') != interaction_id:
            raise ValueError('BB interaction is no longer pending')
        builtin = _is_builtin_question(row) and await self._builtin_available(thread_id)
        state, turn_id = await self._turn_scope(thread_id, expected_project_id, expected_prompt)
        if state != 'pending' or turn_id is None or not _interaction_in_turn(row, turn_id):
            raise ValueError('BB interaction is outside the initial development turn')
        view = _view(row, thread_id, claim_token, initial_turn=turn_id, allow_builtin_question=builtin)
        if view['requestHash'] is None or not hmac.compare_digest(view['requestHash'], request_hash):
            raise ValueError('BB interaction has changed or requires native review')
        resolution = _resolution(view, decision)
        await authorize()
        # AIDEV-NOTE: BB хранит payload по неизменяемому ID и атомарно переводит pending в resolving.
        # Явное решение SDK не использует резервные варианты команды bb interactions approve.
        try:
            if builtin:
                updated = await self._exchange('respond', {**args, 'value': {'answers': resolution['answers']}})
            else:
                updated = await self._exchange('resolve', {**args, 'resolution': resolution})
        except ConnectionError:
            return {'state': 'outcome_unknown'}
        if not isinstance(updated, dict) or updated.get('threadId') != thread_id or updated.get('id') != interaction_id:
            return {'state': 'outcome_unknown'}
        accepted = updated.get('resolution')
        if builtin:
            if (not _is_builtin_question(updated) or updated.get('status') != 'resolved'
                    or not isinstance(accepted, dict) or accepted.get('kind') != 'plugin_submitted'):
                return {'state': 'outcome_unknown'}
        elif updated.get('status') not in ('resolving', 'resolved') or accepted != resolution:
            return {'state': 'outcome_unknown'}
        return {'state': 'accepted', 'bbStatus': updated['status']}
