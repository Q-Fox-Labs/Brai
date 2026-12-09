# ABOUTME: Сохраняет исходящие события Hermes и квитанции заданий Приёма в SQLite ingress.
# ABOUTME: Telegram вызывается только после durable резерва отправки и свежей проверки прав.
import asyncio
from datetime import datetime, timezone
import hashlib
import json
import logging
import re
import uuid

from .delivery_journal import DeliveryJournal, canonical


logger = logging.getLogger(__name__)
CONTENT_ACTIONS = frozenset(('send', 'edit_message', 'send_file_set', 'send_image_file',
                            'send_document', 'send_video', 'send_voice', 'send_animation'))
DELIVERY_UNAVAILABLE = {'success': False, 'retryable': True, 'error_kind': 'intake_pending'}


def _hash(value):
    return hashlib.sha256(canonical(value).encode()).hexdigest()


def _event_ref(category, *parts):
    return str(uuid.uuid5(uuid.NAMESPACE_URL, canonical(['brai-telegram-intake', category, *parts])))


def _time():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _address(source):
    route = {key: source[key] for key in ('botId', 'chatId', 'threadId')}
    if (not re.fullmatch(r'[1-9][0-9]*', route['botId'])
            or not re.fullmatch(r'-?[1-9][0-9]*', route['chatId'])
            or route['threadId'] is not None and not re.fullmatch(r'[1-9][0-9]*', route['threadId'])):
        raise ValueError('Invalid Telegram address')
    return route


class IntakeEgress:
    """Исполняет принятые задания доставки только через собственный native Bot."""

    def __init__(self, resolver, *, bot_id, credentials_ref, output_source, result_source,
                 binding, publish, check_delivery, record_delivery, active):
        self.resolver = resolver
        self.db = resolver.ledger.db
        self._bot_id = bot_id
        self.credentials_ref = credentials_ref
        self.output_source = output_source
        self.result_source = result_source
        self.binding = binding
        self.publish = publish
        self.check_delivery = check_delivery
        self.record_delivery = record_delivery
        self.active = active
        self._pump = asyncio.Lock()
        self.db.execute('''CREATE TABLE IF NOT EXISTS intake_outgoing (
            seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, input_id TEXT NOT NULL,
            fingerprint TEXT NOT NULL, body TEXT NOT NULL, event_id TEXT UNIQUE NOT NULL, event TEXT NOT NULL,
            published INTEGER NOT NULL DEFAULT 0, receipt TEXT)''')
        self.db.execute('''CREATE TABLE IF NOT EXISTS intake_deliver_jobs (
            seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL,
            output_id TEXT NOT NULL REFERENCES intake_outgoing(id), job TEXT NOT NULL,
            phase TEXT NOT NULL, telegram_ids TEXT NOT NULL DEFAULT '[]', result TEXT, published INTEGER NOT NULL DEFAULT 0)''')
        self.db.execute('CREATE INDEX IF NOT EXISTS intake_outgoing_input ON intake_outgoing(input_id)')
        self.db.execute('CREATE INDEX IF NOT EXISTS intake_deliver_output ON intake_deliver_jobs(output_id)')

    @property
    def bot_id(self):
        """Получить ID native Bot после инициализации PTB."""
        current = self._bot_id() if callable(self._bot_id) else self._bot_id
        bot = str(current)
        if not re.fullmatch(r'[1-9][0-9]*', bot):
            raise ValueError('Native Bot identity unavailable')
        return bot

    @property
    def busy(self):
        """Проверить, заканчивается ли операция владельца доставки."""
        return self._pump.locked()

    def owns(self, ident):
        """Проверить, что прежний выход уже закреплён за Приёмом."""
        return self.db.execute('SELECT 1 FROM intake_outgoing WHERE id=?', (ident,)).fetchone() is not None

    async def stage(self, ident, input_id, body, route, fingerprint):
        """Сохранить первый конверт и вернуть только существующую фактическую квитанцию."""
        DeliveryJournal.identity(ident, fingerprint)
        old = self.db.execute('SELECT input_id,fingerprint,receipt FROM intake_outgoing WHERE id=?',
                              (ident,)).fetchone()
        if old is None:
            job = await self.binding(input_id)
            if job is None:
                if not self.active:
                    return None
                raise PermissionError('Missing durable Intake input binding')
            event = await self._outgoing_event(ident, job, body, route)
            self.db.execute('''INSERT OR IGNORE INTO intake_outgoing
                (id,input_id,fingerprint,body,event_id,event) VALUES(?,?,?,?,?,?)''',
                (ident, input_id, fingerprint, canonical(body), event['eventId'], canonical(event)))
            old = self.db.execute('SELECT input_id,fingerprint,receipt FROM intake_outgoing WHERE id=?',
                                  (ident,)).fetchone()
        if old[:2] != (input_id, fingerprint):
            raise ValueError('Intake outgoing identity conflict')
        return json.loads(old[2]) if old[2] else dict(DELIVERY_UNAVAILABLE)

    async def _outgoing_event(self, ident, job, body, route):
        profile = body['profile']
        owner = profile['userId']
        original = job['event']['data']
        source = original['sourceRef']
        address = _address(source)
        thread = route[1] or None
        # In a private alias chat the stable supervisor profile may carry the primary account.
        actor = route[0] if not route[0].startswith('-') else str(profile['telegramId'])
        auth = {'userId': owner, 'profileId': profile['profileId'],
                'actorTelegramId': actor,
                'authorTelegramId': str(profile['authorTelegramId']),
                'role': profile['role'], 'generation': profile['generation']}
        if (job['ownerId'] != owner or source.get('auth') != auth
                or source.get('chatGeneration') != body['generation']
                or address != {'botId': self.bot_id, 'chatId': route[0], 'threadId': thread}):
            raise PermissionError('Intake outgoing owner or route changed')
        payload = body['payload']
        text = payload.get('content') if body['action'] in ('send', 'edit_message') else None
        attachments = await self.resolver.intake_attachment_metadata(profile, body)
        if not isinstance(text, str) or not text.strip():
            text = None
        if text is None and not attachments:
            raise ValueError('Intake output has no content')
        event_id = _event_ref('output', self.output_source, self.bot_id, owner, ident)
        return {'version': 1, 'eventId': event_id, 'type': 'message.outgoing',
                'source': self.output_source, 'ownerId': owner, 'occurredAt': _time(),
                'correlationId': job['event'].get('correlationId') or job['packetId'],
                'causationId': job['packetId'],
                'data': {'materialId': event_id, 'revision': 1, 'author': {'kind': 'agent', 'id': self.bot_id},
                         'conversationId': original['conversationId'], 'replyToMessageId': job['inboxRef']['messageId'],
                         'sourceRef': {**address, 'auth': auth, 'chatGeneration': body['generation']},
                         'text': text, 'attachments': attachments}}

    async def _publish_outputs(self, rows):
        refs = []
        for ident, raw, published in rows:
            event = json.loads(raw)
            if not published:
                await self.publish(event)
                self.db.execute('UPDATE intake_outgoing SET published=1 WHERE id=?', (ident,))
            refs.append({'source': event['source'], 'eventId': event['eventId']})
        return refs

    async def outputs(self, input_id):
        """Опубликовать все сохранённые события хода до результата задания Hermes."""
        return await self._publish_outputs(self.db.execute('''SELECT id,event,published FROM intake_outgoing
            WHERE input_id=? ORDER BY seq''', (input_id,)).fetchall())

    async def submit(self, **job):
        """Принять доверенное задание, связанное с точным локальным исходящим событием."""
        event, provenance, context = (job[name] for name in ('event', 'provenance', 'context'))
        ident = job['operationId']
        packet = job['packetId']
        owner = job['ownerId']
        if (job['scenario'] != 'outgoing.v1' or not ident.startswith(packet + '/deliver/')
                or not ident.removeprefix(packet + '/deliver/').isdecimal()
                or context['ownerId'] != owner or context['packetId'] != packet
                or context['sourceId'] != self.output_source
                or event['ownerId'] != owner or event['type'] != 'message.outgoing'
                or not isinstance(job['inboxRef'].get('messageId'), str) or not job['inboxRef']['messageId']
                or provenance != {'packetId': packet, 'materialId': event['data']['materialId'],
                                  'revision': event['data']['revision'], 'inputHash': _hash(event)}):
            raise PermissionError('Intake delivery job binding changed')
        source = event['data']['sourceRef']
        destination = {'transport': 'telegram', 'connectionId': context['connectionId'], **_address(source)}
        if destination != context['destination'] or destination['botId'] != self.bot_id:
            raise PermissionError('Intake delivery destination changed')
        raw = canonical(event)
        row = self.db.execute('SELECT id,event FROM intake_outgoing WHERE event_id=?', (event['eventId'],)).fetchone()
        if row is None or row[1] != raw:
            raise PermissionError('Intake delivery has no local content')
        recover = self.db.execute('SELECT output_id,job FROM intake_deliver_jobs WHERE id=?', (ident,)).fetchone()
        frozen = canonical(job)
        if recover is None:
            last = self.db.execute('''SELECT phase,result FROM intake_deliver_jobs
                WHERE output_id=? ORDER BY seq DESC LIMIT 1''', (row[0],)).fetchone()
            if last is not None and (last[0] != 'finished' or json.loads(last[1])['data']['outcome'] != 'failed'):
                raise PermissionError('Intake delivery must reconcile the previous attempt')
            self.db.execute('INSERT INTO intake_deliver_jobs (id,output_id,job,phase) VALUES(?,?,?,?)',
                            (ident, row[0], frozen, 'pending'))
        elif recover != (row[0], frozen):
            raise ValueError('Intake delivery job identity conflict')
        return {'accepted': True, 'operationId': ident, 'ownerId': owner, 'provenance': provenance,
                'receiptRef': _event_ref('admission', self.bot_id, owner, ident)}

    async def _execute(self, ident, output_id, job, phase, body):
        earlier = self.db.execute('''SELECT 1 FROM intake_outgoing output JOIN intake_outgoing prior
            ON prior.input_id=output.input_id AND prior.seq<output.seq
            WHERE output.id=? AND prior.receipt IS NULL LIMIT 1''', (output_id,)).fetchone()
        if earlier is not None and phase == 'pending':
            return
        attempted = phase == 'sending'

        async def before_send(recheck=None):
            nonlocal attempted
            destination = job['context']['destination']
            request = {'ownerId': job['ownerId'], 'resolutionId': job['context']['resolutionId'],
                       'destinationHash': _hash(destination)}
            permission = await self.check_delivery(request)
            if (not isinstance(permission, dict) or permission.get('allowed') is not True
                    or any(permission.get(key) != request[key] for key in ('resolutionId', 'destinationHash'))
                    or permission.get('credentialsRef') != self.credentials_ref):
                raise PermissionError('Intake delivery authorization unavailable')
            if recheck is not None:
                recheck()
            if not attempted and not self.db.execute("UPDATE intake_deliver_jobs SET phase='sending' "
                    "WHERE id=? AND phase='pending'", (ident,)).rowcount:
                raise PermissionError('Intake delivery reservation changed')
            attempted = True

        def record_messages(ids, *, complete=False):
            phase, raw = self.db.execute('SELECT phase,telegram_ids FROM intake_deliver_jobs WHERE id=?',
                                         (ident,)).fetchone()
            messages = json.loads(raw)
            if (phase != 'sending' or not ids or not all(re.fullmatch(r'[1-9][0-9]*', str(value)) for value in ids)
                    or len(set(messages + list(map(str, ids)))) != len(messages) + len(ids)):
                raise ValueError('Invalid Telegram message receipt')
            self.db.execute('UPDATE intake_deliver_jobs SET telegram_ids=?,phase=? WHERE id=?',
                            (canonical(messages + list(map(str, ids))), 'confirmed' if complete else 'sending', ident))

        if phase == 'pending':
            try:
                await self.resolver.deliver_intake(body, job['context']['destination'], before_send, record_messages)
            except asyncio.CancelledError:
                raise
            except Exception as error:
                if not attempted and not isinstance(error, (PermissionError, ValueError)):
                    logger.warning('intake_delivery_deferred operationId=%s error=%s', ident, type(error).__name__)
                    return
        phase, raw_ids = self.db.execute('SELECT phase,telegram_ids FROM intake_deliver_jobs WHERE id=?',
                                        (ident,)).fetchone()
        messages = json.loads(raw_ids)
        telegram = None
        if phase == 'confirmed':
            # The Bot API receipt was committed before indexing or publishing the outcome.
            telegram = {**_address(job['context']['destination']), 'messageIds': messages}
            outcome = 'succeeded'
            receipt = {'success': True, 'message_id': messages[-1]}
            if len(messages) > 1:
                receipt['continuation_message_ids'] = messages[:-1]
                receipt['raw_response'] = {'message_ids': messages}
        else:
            outcome = 'unknown' if phase == 'sending' else 'failed'
            receipt = {'success': False, 'retryable': False,
                       'error_kind': 'delivery_unknown' if outcome == 'unknown' else 'forbidden'}
        key = {'ownerId': job['ownerId'], 'operationId': ident, 'provenance': job['provenance']}
        result = {**key, 'receiptRef': _event_ref('receipt', self.bot_id, job['ownerId'], ident)}
        if telegram is None:
            result['code'] = receipt['error_kind']
            if messages:
                result['knownMessageIds'] = messages
        else:
            result['telegram'] = telegram
        event = {'version': 1, 'eventId': _event_ref('result', self.result_source, *key.values()),
                 'type': 'operation.result', 'source': self.result_source, 'ownerId': job['ownerId'],
                 'occurredAt': _time(), 'correlationId': job['event']['correlationId'], 'causationId': job['packetId'],
                 'data': {'packetId': job['packetId'], 'operationId': ident, 'outcome': outcome, 'result': result}}
        # Both rows share the same durable commit. A crash before it leaves `sending` unknown.
        self.db.execute('BEGIN IMMEDIATE')
        try:
            self.db.execute("UPDATE intake_deliver_jobs SET phase='finished',result=? WHERE id=?",
                            (canonical(event), ident))
            self.db.execute('UPDATE intake_outgoing SET receipt=? WHERE id=?', (canonical(receipt), output_id))
            self.db.execute('COMMIT')
        except BaseException:
            self.db.execute('ROLLBACK')
            raise

    async def pump(self):
        """Восстановить публикации и сохранённые задания без повтора неясной отправки."""
        async with self._pump:
            outgoing = self.db.execute('''SELECT id,event,published FROM intake_outgoing
                WHERE published=0 ORDER BY seq''').fetchall()
            for row in outgoing:
                try:
                    await self._publish_outputs([row])
                except Exception as error:
                    logger.warning('intake_outgoing_pending deliveryId=%s error=%s', row[0], type(error).__name__)
            for ident, output_id, raw, phase, body in self.db.execute('''SELECT j.id,j.output_id,j.job,j.phase,o.body
                    FROM intake_deliver_jobs j JOIN intake_outgoing o ON o.id=j.output_id
                    WHERE j.phase<>'finished' ORDER BY j.seq''').fetchall():
                await self._execute(ident, output_id, json.loads(raw), phase, json.loads(body))
            for ident, raw, stored_job in self.db.execute('''SELECT id,result,job FROM intake_deliver_jobs
                    WHERE phase='finished' AND published=0 ORDER BY seq''').fetchall():
                try:
                    event = json.loads(raw)
                    if event['data']['outcome'] == 'succeeded':
                        result = event['data']['result']
                        receipt = {key: result[key] for key in ('ownerId', 'operationId', 'provenance', 'receiptRef')}
                        receipt['messageId'] = json.loads(stored_job)['inboxRef']['messageId']
                        ack = await self.record_delivery({**receipt, 'telegram': result['telegram']})
                        if ack != receipt:
                            raise ValueError('Intake Inbox delivery acknowledgement unavailable')
                    await self.publish(event)
                except Exception as error:
                    logger.warning('intake_delivery_result_pending operationId=%s error=%s', ident, type(error).__name__)
                else:
                    self.db.execute('UPDATE intake_deliver_jobs SET published=1 WHERE id=?', (ident,))
