# ABOUTME: Проверяет автоматическую доставку при настоящем SIGKILL личного native worker.
# ABOUTME: Создаёт только отдельные synthetic UID/HOME; Telegram и backend заменены тестовыми портами.
import asyncio
import array
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import time
from types import SimpleNamespace as NS
import uuid
from unittest.mock import patch


async def eventually(check, label, watch=None, timeout=180):
    """Дождаться наблюдаемого исхода; срок относится только к исполнению fixture."""
    async with asyncio.timeout(timeout):
        while not check():
            if watch is not None and watch.returncode is not None:
                raise ValueError('WORKER_EXITED')
            await asyncio.sleep(.05)


class FixtureAdmissions:
    """Имитировать привязку синтетического входа к ходу и маршруту."""
    def __init__(self, uid, telegram_id):
        self.uid = uid
        self.telegram_id = str(telegram_id)
        self.current = None

    def admit(self, params):
        """Сохранить допуск или отклонить подмену активного маршрута."""
        if params['expectedUid'] != self.uid or str(params['telegramId']) != self.telegram_id:
            raise PermissionError('Fixture admission UID changed')
        telegram = str(params['telegramId'])
        chat = str(params['chatId'])
        route = (telegram, chat, params.get('privateChat') is True and chat == telegram, params.get('threadId'))
        old = self.current
        if old is not None and (old['turnId'] != params['turnId'] or old['route'] != route):
            raise PermissionError('Fixture active turn or route changed')
        if old is None or old['inputId'] != params['inputId']:
            self.current = {'turnId': params['turnId'], 'inputId': params['inputId'], 'route': route}
        return {}

    def bind(self, params):
        """Подтвердить только неизменную привязку текущего входа."""
        old = self.current
        if (params['uid'] != self.uid or old is None or old['turnId'] != params['turnId']
                or old['inputId'] != params['inputId']):
            raise PermissionError('Fixture delivery input changed')
        delivery = params['deliveryId']
        if not delivery or old.get('deliveryId', delivery) != delivery:
            raise PermissionError('Fixture delivery binding changed')
        old['deliveryId'] = delivery
        return {'bound': True}

    def close(self, params):
        """Закрыть совпадающий допуск; повтор закрытия безопасен."""
        old = self.current
        if old is not None:
            if (params['uid'] != self.uid or old['turnId'] != params['turnId']
                    or 'inputId' in params and old['inputId'] != params['inputId']):
                raise PermissionError('Fixture close input changed')
            self.current = None
        return {'closed': True}


async def run(config, fixture, native, receipt):
    """Root fixture с sealed candidate и штатными Worker, Resolver, Mirror и SQLite."""
    from telegram import Bot, Update, User
    from identity.ordinary_admission import BatchOwnership
    from identity.chat_journal import IdentityJournal
    from identity.routes import RouteLedger
    from identity import telegram_runtime
    from gateway.config import Platform
    from gateway.session import SessionSource
    from gateway.platforms.event import MessageType

    source = Path(config['sourceRoot'])
    source_sha = config['sourceSha']
    root = fixture.RUN_BASE / str(uuid.uuid4())
    root.parent.mkdir(mode=0o711, parents=True, exist_ok=True)
    root.mkdir(mode=0o711)
    identity = root.stat().st_dev, root.stat().st_ino
    workers, servers, log_tasks = [], [], []
    broker_runs = []
    deliveries = []
    connection_errors = []
    consumer = supervisor = None
    batch_tasks = []
    resolver = None
    proof = {'kind': 'hermes-durable-delivery-faults', 'sourceSha': source_sha,
             'realNativeWorker': True, 'realTelegram': False, 'realInference': False,
             'backend': 'synthetic', 'scenarios': []}
    async def wait(check, label, watch=None, timeout=180):
        def checked():
            for name, task in (('consumer', consumer), ('supervisor', supervisor)):
                if task is not None and task.done():
                    if task.cancelled():
                        raise RuntimeError('Fixture ' + name + ' cancelled')
                    error = task.exception()
                    if error is not None:
                        raise error
                    raise RuntimeError('Fixture ' + name + ' stopped')
            for task in batch_tasks:
                if task.done() and not task.cancelled() and task.exception() is not None:
                    raise task.exception()
            return check()
        await eventually(checked, label, watch=watch, timeout=timeout)
    stage = 'prepare'
    try:
        runtime = root / 'candidate'
        stage = 'candidate-archive'
        fixture.stage_archive(fixture.candidate_archive(source, config['sourceSha']), runtime)
        stage = 'software-compose'
        # Current accepted FileStore includes its private runtime reader.
        # Extend the fixture catalog explicitly; admission still verifies every manifest byte.
        if 'runtime_reads.py' not in fixture.FILES_PAYLOAD:
            fixture.FILES_PAYLOAD = (*fixture.FILES_PAYLOAD, 'runtime_reads.py')
        software, _instructions, _files = fixture.prepare_software(root, runtime, native, receipt)
        stable_instructions = software / 'system-instructions'
        if not stable_instructions.is_dir():
            publisher = fixture.module(fixture.operator_asset('system_instructions.py'), 'fixture_instruction_publisher')
            stable_instructions = root / 'system-instructions'
            publisher.publish(software / 'instructions', stable_instructions)
        stage = 'profile-prepare'
        uid = fixture.unused_uid()
        ingress_uid = fixture.unused_uid((uid,))
        home = root / 'profiles/personal'
        home.parent.mkdir(mode=0o711)
        configuration = fixture.prepare_home(home, uid, ingress_uid, runtime, root / 'broker.sock')
        # Streaming has its separate boundary tests. This stand exercises durable final replies.
        settings = json.loads((home / 'config.yaml').read_text())
        settings['display']['platforms']['telegram']['streaming'] = False
        (home / 'config.yaml').write_text(json.dumps(settings))
        lock = root / 'pm.lock'; lock.touch(mode=0o600); os.chown(lock, uid, uid)
        launcher = home.parent / 'worker_launcher.py'
        launcher.write_text("""import logging, sys, traceback
_mcp_log = logging.getLogger('tools.mcp_tool')
_mcp_log.setLevel(logging.DEBUG)
_mcp_handler = logging.StreamHandler(sys.stderr)
_mcp_handler.setFormatter(logging.Formatter('MCPDIAG %(levelname)s %(message)s'))
_mcp_log.addHandler(_mcp_handler)
class _FixtureErrors(logging.Handler):
    def emit(self, record):
        if record.exc_info:
            print('FIXTUREERR ' + ''.join(traceback.format_exception(*record.exc_info))[-6000:], file=sys.stderr, flush=True)
for _name in ('gateway', 'agent', 'run_agent'):
    logging.getLogger(_name).addHandler(_FixtureErrors())
""" + fixture.WORKER_LAUNCHER)
        launcher.chmod(0o444)
        broker = fixture.FixtureBroker(uid, configuration)
        broker_runs = [broker]
        async def broker_port(reader, writer):
            await broker.handle(reader, writer)
        original_catalog = fixture.synthetic_model_catalog
        def synthetic_catalog():
            # Native endpoint metadata consumes the OpenAI-compatible data list;
            # retain the Codex models list for its separate catalog consumer.
            return {**original_catalog(), 'data': [{'id': 'gpt-6-luna', 'context_length': 65536}]}
        fixture.synthetic_model_catalog = synthetic_catalog
        model = fixture.FixtureModel(None, uid)
        provider_unavailable = False
        provider_failures = []
        async def model_port(reader, writer):
            if not provider_unavailable:
                return await model.handle(reader, writer)
            try:
                fixture.require(fixture.peer_credentials(writer)[1] == uid, 'MODEL_PEER_DENIED')
                headers = await reader.readuntil(b'\r\n\r\n')
                lines = headers.split(b'\r\n')
                if lines[0].startswith(b'POST '):
                    lengths = [line.split(b':', 1)[1].strip() for line in lines
                               if line.lower().startswith(b'content-length:')]
                    fixture.require(len(lengths) == 1 and lengths[0].isdigit(), 'INVALID_LENGTH')
                    request = json.loads(await reader.readexactly(int(lengths[0])))
                    fixture.require(isinstance(request, dict), 'INVALID_REQUEST')
                    provider_failures.append(503)
                    payload = b'{"error":{"message":"synthetic provider outage","type":"server_error"}}'
                    writer.write(b'HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: '
                                 + str(len(payload)).encode() + b'\r\n\r\n' + payload)
                else:
                    payload = json.dumps(fixture.synthetic_model_catalog()).encode()
                    writer.write(b'HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: '
                                 + str(len(payload)).encode() + b'\r\n\r\n' + payload)
                await writer.drain()
            finally:
                writer.close()
                await writer.wait_closed()
        for name, handler in (('broker.sock', broker_port), ('model.sock', model_port)):
            path = root / name
            servers.append(await asyncio.start_unix_server(handler, path=path, limit=65537))
            path.chmod(0o666)
        profile = {'profileId': str(uuid.uuid4()), 'userId': fixture.OWNER, 'uid': uid,
                   'telegramId': fixture.TELEGRAM, 'authorTelegramId': fixture.TELEGRAM,
                   'role': 'user', 'generation': 0, 'workerSocket': str(home / 'control/worker.sock')}
        bot = Bot('123:fixture'); bot._bot_user = User(123, 'fixture', True)
        topic_started, topic_release = asyncio.Event(), asyncio.Event()
        topic_requests = []
        deliveries, consumed, dispatches = [], [], []
        fail_send = False
        reply_attempts = []
        original_reply = telegram_runtime.Resolver.durable_reply
        async def traced_reply(instance, owner_profile, owner, action, payload, ident, source_id):
            reply_attempts.append({'id': ident, 'input': source_id, 'action': action,
                                   'content': payload.get('content'), 'stage': stage})
            return await original_reply(instance, owner_profile, owner, action, payload, ident, source_id)
        batch_mode = False
        batch_owner = None
        batch_popped, batch_send = asyncio.Event(), asyncio.Event()
        batch_dispatches = []
        class TelegramPort:
            _bot = bot
            async def send(self, **payload):
                nonlocal fail_send
                if fail_send:
                    return {'success': False, 'error': 'fixture-offline'}
                deliveries.append(dict(payload))
                return {'success': True, 'message_id': str(len(deliveries) + 1000)}
            async def send_typing(self, **payload):
                return None
            async def send_draft(self, **payload):
                return {'success': True}
            async def edit_message(self, **payload):
                return {'success': True, 'message_id': str(payload['message_id'])}

        admissions = FixtureAdmissions(uid, profile['telegramId'])
        async def auth(method, params, **kwargs):
            if method in ('ingress.profiles', 'ingress.profiles-strict'):
                return {'profiles': [profile], 'allProfileIds': [profile['profileId']]}
            if method == 'ingress.resolve-known':
                return {'state': 'known', 'profile': profile}
            if method == 'ingress.input-ready':
                return {'ready': True}
            if method == 'identity.resolve': return profile
            if method == 'ingress.topic-suggestion':
                topic_requests.append(params)
                topic_started.set()
                await topic_release.wait()
                return {'title': 'Синтетическая тема', 'icon': 0}
            if method == 'ingress.admit':
                return admissions.admit(params)
            if method == 'ingress.bind-delivery':
                return admissions.bind(params)
            if method == 'ingress.close':
                return admissions.close(params)
            if method == 'ingress.status': return {}
            raise AssertionError('Unexpected fixture Auth operation: ' + method)

        ingress = root / 'ingress'; ingress.mkdir(mode=0o700)
        def create():
            value = telegram_runtime.Resolver(TelegramPort(), ledger=RouteLedger(ingress / 'delivery.sqlite3'),
                                              journal=IdentityJournal(ingress / 'chats'))
            value.mirror.app = NS(bot=bot, update_queue=asyncio.Queue())
            return value
        def item(ident, thread=11, **fields):
            return Update.de_json({'update_id': ident, 'message': {'message_id': ident, 'date': 1,
                'message_thread_id': thread, 'is_topic_message': True, 'chat': {'id': 123, 'type': 'private'},
                'from': {'id': 123, 'is_bot': False, 'first_name': 'Fixture'},
                'text': 'Reply with SYNTHETIC_OK.', **fields}}, bot)
        async def consume_batch(event, ident):
            adapter = batch_owner.adapter
            key = 'restart-topic'
            previous = dict(adapter._pending_text_batch_tasks)
            existing = adapter._pending_text_batches.get(key)
            batch_owner.tag(event, ident)
            if existing is None:
                adapter._pending_text_batches[key] = event
            else:
                existing.text += '\n' + event.text
                previous[key].cancel()
            async def flush():
                # Native debounce rearms a task and mutates the SAME MessageEvent.
                # Force pop before dispatch so the lifetime regression is observable.
                await batch_ready.wait()
                combined = adapter._pending_text_batches.pop(key)
                batch_popped.set()
                await batch_send.wait()
                batch_dispatches.append(list(combined._brai_release_updates))
                dispatches.extend(combined._brai_release_updates)
                await resolver._bridge(profile).dispatch(combined)
                consumed.extend(combined._brai_release_updates)
            task = asyncio.create_task(flush()); batch_tasks.append(task)
            adapter._pending_text_batch_tasks[key] = task
            batch_owner.text(event, previous, 'after')

        async def consume():
            while True:
                raw = await resolver.mirror.app.update_queue.get()
                key = f'123:{raw.update_id}'
                resolver.mirror.enter(key, raw)
                deferred = await resolver.mirror.classify(key, raw)
                if not deferred:
                    if raw.update_id == 17:
                        fixture.require(await telegram_runtime.admit_update(raw, resolver.adapter), 'TOPIC_MESSAGE_DENIED')
                    message = raw.message
                    source = SessionSource(platform=Platform.TELEGRAM, chat_id='123', chat_type='dm',
                                           user_id='123', thread_id=str(message.message_thread_id), is_bot=False)
                    event = NS(source=source, message_id=str(message.message_id), text=message.text,
                               message_type=MessageType.TEXT, _brai_release_updates=[raw.update_id])
                    try:
                        dispatches.append(raw.update_id)
                        if batch_mode:
                            await consume_batch(event, raw.update_id)
                        else:
                            await resolver._bridge(profile).dispatch(event)
                    except (ConnectionError, OSError):
                        pass
                    consumed.append(raw.update_id)
                resolver.mirror.finish(key, {'completed': True, 'deferred': deferred})
                if batch_mode and raw.update_id == 8:
                    batch_ready.set()

        async def launch():
            nonlocal broker
            # Each process gets the unchanged fixture backend contract and its
            # own bounded diagnostic transcript. Product queues stay untouched.
            if workers:
                broker = fixture.FixtureBroker(uid, configuration)
                broker_runs.append(broker)
            unit = 'brai-native-fixture-' + uuid.uuid4().hex
            args = fixture.worker_unit_args(unit, uid, ingress_uid, home, software, runtime, root / 'broker.sock',
                root / 'model.sock', receipt['paths']['python'], lock, launcher,
                dependency_paths={'venv': receipt['paths']['venv'], 'site-packages': receipt['paths']['sitePackages']})
            if not any(arg.endswith(':/opt/brai-profile/system-instructions') for arg in args):
                args.insert(args.index('/usr/bin/env'), '--property=BindReadOnlyPaths=' + str(stable_instructions) + ':/opt/brai-profile/system-instructions')
            process = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.STDOUT, env={'PATH': '/usr/bin:/bin'}, start_new_session=True)
            workers.append((unit, process))
            log_tasks.append(asyncio.create_task(fixture.capture(process.stdout, 8 * 1024 * 1024)))
            return unit, process

        async def kill_worker(unit, process):
            status = await asyncio.to_thread(subprocess.check_output,
                ['/usr/bin/systemctl', 'show', unit, '--property=MainPID', '--value'])
            pid = int(status.strip())
            fixture.require(pid > 1 and Path('/proc', str(pid)).stat().st_uid == uid, 'FAULT_TARGET_CHANGED')
            pidfd = os.pidfd_open(pid)
            try:
                signal.pidfd_send_signal(pidfd, signal.SIGKILL)
            finally:
                os.close(pidfd)
            await process.wait()
            proof.setdefault('signals', []).append({'signal': 'SIGKILL', 'uid': uid, 'pid': pid,
                                                    'unitExit': process.returncode})

        async def stop_owned(unit, process):
            try:
                await fixture.stop_unit(unit, process)
            except ValueError:
                # --collect can remove a transient unit between show and stop.
                # Accept only independently verified terminal state and empty own cgroup.
                response = await asyncio.to_thread(subprocess.run, ['/usr/bin/systemctl', 'show', unit,
                    '--property=LoadState,ActiveState,MainPID,ControlGroup'], stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE, check=False)
                state = fixture.parse_unit_state(response)
                fixture.require(state['ActiveState'] in ('inactive', 'failed') and state['MainPID'] == '0', 'CLEANUP_UNIT_SURVIVED')
                fixture.require(not fixture.cgroup_pids(state['ControlGroup'], unit), 'CLEANUP_CGROUP_SURVIVED')
                await process.wait()

        native_open = asyncio.open_unix_connection
        async def open_as_ingress(path=None, **kwargs):
            if str(path) != str(home / 'control/worker.sock'):
                return await native_open(path, **kwargs)
            # Сокет соединяет отдельный UID, а не Root-контроллер fixture. Сам
            # подключённый дескриптор передаётся обратно без TCP-прокси.
            parent, child = socket.socketpair()
            code = '''import array,socket,sys
channel=socket.socket(fileno=int(sys.argv[1]))
peer=socket.socket(socket.AF_UNIX,socket.SOCK_STREAM)
peer.connect(sys.argv[2])
channel.sendmsg([b"x"],[(socket.SOL_SOCKET,socket.SCM_RIGHTS,array.array("i",[peer.fileno()]))])
peer.close();channel.close()
'''
            try:
                process = await asyncio.create_subprocess_exec('/usr/bin/python3', '-I', '-B', '-c', code,
                    str(child.fileno()), str(path), pass_fds=(child.fileno(),), user=ingress_uid,
                    group=ingress_uid, extra_groups=[], stdin=asyncio.subprocess.DEVNULL,
                    stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE)
                child.close()
                data, control, _, _ = await asyncio.to_thread(parent.recvmsg, 1, socket.CMSG_SPACE(array.array('i').itemsize))
                status = await process.wait()
                if status or data != b'x' or len(control) != 1:
                    detail = (await process.stderr.read()).decode('utf-8', 'replace')[-1000:]
                    raise ConnectionError('Fixture ingress connection failed: ' + detail)
                level, kind, raw = control[0]
                if level != socket.SOL_SOCKET or kind != socket.SCM_RIGHTS:
                    raise ConnectionError('Fixture ingress descriptor missing')
                descriptors = array.array('i'); descriptors.frombytes(raw[:descriptors.itemsize])
                peer = socket.socket(fileno=descriptors[0]); peer.setblocking(False)
                return await native_open(sock=peer, **kwargs)
            finally:
                parent.close(); child.close()

        from identity.ingress import Bridge
        connect = Bridge.connect
        async def traced_connect(self):
            try:
                return await connect(self)
            except Exception as error:
                connection_errors.append({'type': type(error).__name__, 'detail': str(error)[:1000]})
                raise
        with patch.dict(os.environ, {'BRAI_IDENTITY_INSTANCE': 'dev'}), patch.object(telegram_runtime, 'broker_call', auth), patch.object(telegram_runtime.Resolver, 'durable_reply', traced_reply), patch('asyncio.open_unix_connection', open_as_ingress), patch.object(Bridge, 'connect', traced_connect):
            resolver = create()
            await resolver.mirror.hydrate()
            supervisor = asyncio.create_task(resolver._supervise())
            consumer = asyncio.create_task(consume())
            stage = 'worker-absent'
            raw = item(1)
            await resolver.mirror.capture([raw], 123)
            # Polling ordinarily queues this same captured Update once.
            await resolver.mirror.app.update_queue.put(raw)
            await wait(lambda: not resolver.mirror.snapshots, 'deferred')
            fixture.require(resolver.mirror.inbox.observe(profile, 123, 1)['state'] == 'captured', 'EARLY_ACK')
            stage = 'first-worker-start'
            unit, process = await launch()
            stage = 'first-automatic-reply'
            await wait(lambda: len(deliveries) >= 1, 'first-delivery', watch=process)
            fixture.require('SYNTHETIC_OK' in deliveries[0].get('content', ''), 'INITIAL_SYNTHETIC_MODEL_FAILED')
            await wait(lambda: not resolver.turns, 'first-idle')
            fixture.require(resolver.mirror.inbox.observe(profile, 123, 1)['state'] == 'accepted', 'INPUT_NOT_ACCEPTED')
            proof['scenarios'].append('worker-absent-automatic-admission')

            stage = 'sigkill-and-queue'
            await kill_worker(unit, process)
            await wait(lambda: profile['uid'] not in resolver.ready_profiles, 'offline-observed')
            for ident, thread in ((2, 11), (3, 12)):
                raw = item(ident, thread)
                await resolver.mirror.capture([raw], 123)
                await resolver.mirror.app.update_queue.put(raw)
            await wait(lambda: not resolver.mirror.snapshots, 'offline-deferred')
            unit, process = await launch()
            await wait(lambda: len(deliveries) >= 3, 'two-queued-replies')
            await wait(lambda: not resolver.turns, 'second-idle')
            fixture.require([p.get('metadata', {}).get('thread_id') for p in deliveries[:3]] == ['11', '11', '12'], 'TOPIC_ORDER_CHANGED')
            proof['scenarios'].append('sigkill-then-two-topics-automatic-admission')

            stage = 'lost-dispatch-receipt'
            bridge = resolver._bridge(profile)
            peer = await bridge.connect()
            original_call = peer.call
            lost = False
            async def lose_ack(method, params, **kwargs):
                nonlocal lost
                value = await original_call(method, params, **kwargs)
                if method == 'dispatch' and not lost:
                    lost = True
                    raise ConnectionError('fixture-lost-receipt')
                return value
            peer.call = lose_ack
            raw = item(4)
            await resolver.mirror.capture([raw], 123)
            await resolver.mirror.app.update_queue.put(raw)
            await wait(lambda: len(deliveries) >= 4, 'lost-ack-reply')
            await wait(lambda: resolver.mirror.inbox.observe(profile, 123, 4)['state'] == 'accepted', 'lost-ack-reconciled')
            fixture.require(dispatches.count(4) == 1, 'LOST_ACK_REEXECUTED')
            proof['scenarios'].append('lost-dispatch-receipt-status-reconciliation')
            peer.call = original_call
            await wait(lambda: not resolver.turns, 'lost-ack-idle')

            stage = 'saved-reply-retry'
            fail_send = True
            raw = item(5)
            await resolver.mirror.capture([raw], 123)
            await resolver.mirror.app.update_queue.put(raw)
            await wait(lambda: 5 in consumed and not resolver.turns, 'reply-generated')
            requests_before = len(model.requests)
            await kill_worker(unit, process)
            fail_send = False
            unit, process = await launch()
            await wait(lambda: len(deliveries) >= 5, 'saved-reply-delivered')
            peer = await resolver._bridge(profile).connect()
            await peer.call('outbox.flush', {'owner': profile['userId']})
            fixture.require(len(deliveries) == 5, 'SAVED_REPLY_DUPLICATED')
            fixture.require(len(model.requests) == requests_before, 'OUTBOX_RERAN_MODEL')
            proof['scenarios'].append('reply-transport-failure-worker-sigkill-saved-bytes-retry')

            stage = 'pause'
            resolver.journal.set_chat_pause(profile, ('123', '13'), True)
            raw = item(6, 13)
            await resolver.mirror.capture([raw], 123)
            await resolver.mirror.app.update_queue.put(raw)
            await wait(lambda: not resolver.mirror.snapshots, 'paused-deferred')
            fixture.require(6 not in dispatches, 'PAUSED_INPUT_EXECUTED')
            proof['scenarios'].append('pause-preserved')
            fixture.require(not consumer.done() and not supervisor.done(), 'AUTOMATIC_PROCESSOR_DIED')
            stage = 'ingress-restart-and-merged-batch'
            await kill_worker(unit, process)
            for task in (consumer, supervisor):
                task.cancel()
            await asyncio.gather(consumer, supervisor, return_exceptions=True)
            for bridge in resolver.bridges.values():
                if bridge.peer is not None: bridge.peer.writer.close()
                if bridge.task is not None: bridge.task.cancel()
            await asyncio.gather(*(b.task for b in resolver.bridges.values() if b.task), return_exceptions=True)
            for ident in (7, 8):
                await resolver.mirror.capture([item(ident, 14)], 123)
            resolver.ledger.close()
            resolver = create()
            await resolver.mirror.hydrate()
            batch_mode = True
            batch_ready = asyncio.Event()
            adapter = NS(_bot=bot, _pending_text_batches={}, _pending_text_batch_tasks={},
                         _pending_photo_batches={}, _media_group_events={}, _held_inbound_events=[],
                         _text_batch_key=lambda event: 'restart-topic')
            batch_owner = BatchOwnership(adapter, resolver.mirror)
            supervisor = asyncio.create_task(resolver._supervise())
            consumer = asyncio.create_task(consume())
            requests_before = len(model.requests)
            unit, process = await launch()
            await wait(batch_popped.is_set, 'merged-pop', watch=process)
            fixture.require(all(f'123:{ident}' in resolver.mirror.snapshots for ident in (7, 8)), 'MERGED_ADMISSION_LOST')
            batch_send.set()
            await wait(lambda: len(deliveries) >= 6, 'merged-delivery', watch=process)
            await wait(lambda: not resolver.turns, 'merged-idle')
            await asyncio.gather(*batch_tasks, return_exceptions=True)
            for ident in (7, 8):
                fixture.require(resolver.mirror.inbox.observe(profile, 123, ident)['state'] == 'accepted', 'MERGED_INPUT_NOT_ACCEPTED')
            fixture.require(batch_dispatches == [[7, 8]], 'MERGED_INPUT_REDISPATCHED')
            binding = resolver.mirror.inbox.delivery_for(profile, 123, 7)
            fixture.require(binding is not None and binding == resolver.mirror.inbox.delivery_for(profile, 123, 8), 'MERGED_BINDING_SPLIT')
            fixture.require(len(model.requests) > requests_before, 'MERGED_MODEL_NOT_CALLED')
            merged_model_requests = len(model.requests) - requests_before
            fixture.require(resolver.journal.chat_state(profile, ('123', '13'))['paused'], 'PAUSE_LOST_ON_RESTART')
            proof['scenarios'].append('ingress-and-worker-restart-two-messages-one-native-turn')
            fixture.require(len(deliveries) == 6 and all('SYNTHETIC_OK' in p.get('content', '') for p in deliveries), 'REPLIES_UNPROVEN')
            stage = 'provider-failure-and-automatic-continuation'
            # Дать полному циклу штатных повторов собственное время жизни worker.
            await stop_owned(unit, process)
            await wait(lambda: profile['uid'] not in resolver.ready_profiles, 'provider-worker-offline')
            unit, process = await launch()
            batch_mode = False
            provider_unavailable = True
            raw = item(9, 15)
            await resolver.mirror.capture([raw], 123)
            await resolver.mirror.app.update_queue.put(raw)
            # Native завершает собственный цикл повторов до итогового уведомления.
            await wait(lambda: len(deliveries) >= 7, 'provider-failure-notice', watch=process, timeout=None)
            fixture.require(len(provider_failures) >= 1 and 'SYNTHETIC_OK' not in deliveries[6].get('content', ''),
                            'PROVIDER_FAILURE_NOT_OBSERVED')
            # Native owns the complete provider retry schedule; do not end the test mid-retry.
            await wait(lambda: not resolver.turns, 'failed-turn-idle', watch=process, timeout=None)
            requests_before_recovery = len(model.requests)
            provider_unavailable = False
            await wait(lambda: any('SYNTHETIC_OK' in item.get('content', '') for item in deliveries[7:]),
                             'automatic-provider-recovery', watch=process)
            fixture.require(dispatches.count(9) == 1, 'RECOVERY_REQUIRES_NEW_INPUT')
            fixture.require(len(model.requests) > requests_before_recovery, 'RECOVERY_MODEL_NOT_CALLED')
            proof['scenarios'].append('provider-503-auto-continue-without-new-message')
            proof['providerFailures'] = len(provider_failures)

            stage = 'topic-naming-with-pending-proposal'
            await wait(lambda: not resolver.turns, 'recovered-turn-idle', watch=process)
            plugin_root = runtime / 'services/hermes/telegram'
            names = fixture.module(plugin_root / 'topic_names.py', 'fixture_topic_names')
            rename = fixture.module(plugin_root / 'topic_rename.py', 'fixture_topic_rename')
            resolver.enable_topic_naming(names, rename)
            created = item(16, 16, text=None, forum_topic_created={
                'name': 'Временное имя', 'icon_color': 7322096, 'is_name_implicit': True})
            raw = item(17, 16)
            async def edit_topic(_bot, **payload):
                edits.append(payload)
                return True
            async def topic_icons(_bot):
                return [NS(custom_emoji_id='90', emoji='🌿')]
            edits = []
            with patch.dict(telegram_runtime._resolvers, {id(resolver.adapter): resolver}), \
                 patch.object(Bot, 'edit_forum_topic', edit_topic), \
                 patch.object(Bot, 'get_forum_topic_icon_stickers', topic_icons):
                async with resolver.mirror.pump_lock:
                    await resolver.mirror.capture([created], 123)
                    resolver.mirror.enter('123:16', created)
                    fixture.require(not await resolver.mirror.classify('123:16', created), 'TOPIC_CREATE_DEFERRED')
                    fixture.require(await telegram_runtime.admit_update(created, resolver.adapter), 'TOPIC_CREATE_DENIED')
                    resolver.mirror.finish('123:16', {'completed': True, 'deferred': False})
                    await resolver.mirror.recovery_tasks['123:16']
                    await resolver.mirror.capture([raw], 123)
                    deliveries_before = len(deliveries)
                    await resolver.mirror.app.update_queue.put(raw)
                await wait(topic_started.is_set, 'topic-started', watch=process, timeout=5)
                await wait(lambda: len(deliveries) > deliveries_before, 'topic-native-reply', watch=process)
                fixture.require(not edits and 'SYNTHETIC_OK' in deliveries[-1].get('content', ''), 'TOPIC_BLOCKED_REPLY')
                topic_release.set()
                await asyncio.gather(*resolver.topic_tasks)
            fixture.require(topic_requests == [{'telegramId': '123', 'profileId': profile['profileId'],
                'input': {'request': raw.message.text, 'icons': ['🌿']}}], 'TOPIC_UNEXPECTED_MODEL_INPUT')
            fixture.require(edits == [{'chat_id': 123, 'message_thread_id': 16,
                'name': 'Синтетическая тема', 'icon_custom_emoji_id': '90'}], 'TOPIC_WRONG_TELEGRAM_EDIT')
            proof['scenarios'].append('implicit-topic-edit-follows-unblocked-native-reply')
            proof.update(state='verified', delivered=len(deliveries), uniqueInputs=len(set(consumed)),
                         processKills=3, mergedInputs=2, mergedNativeTurns=len(batch_dispatches),
                         mergedModelRequests=merged_model_requests,
                         modelRequests=len(model.requests)+len(provider_failures), manualQueueResets=0)
    except BaseException as error:
        proof.update(state='failed', stage=stage, errorType=type(error).__name__, code=fixture.safe_error_code(error))
        import traceback
        proof['errorTraceback'] = [
            {'file': Path(frame.filename).name, 'line': frame.lineno, 'function': frame.name}
            for frame in traceback.extract_tb(error.__traceback__)
        ]
        proof['syntheticReplyAttempts'] = locals().get('reply_attempts', [])
        proof['connectionErrors'] = connection_errors[-10:]
        if str(error) in {'FAULT_KILL_FAILED', 'FAULT_NOT_OBSERVED', 'TOPIC_ORDER_CHANGED', 'WORKER_EXITED',
                          'EARLY_ACK', 'INPUT_NOT_ACCEPTED', 'LOST_ACK_REEXECUTED', 'OUTBOX_RERAN_MODEL',
                          'PAUSED_INPUT_EXECUTED', 'AUTOMATIC_PROCESSOR_DIED', 'REPLIES_UNPROVEN',
                          'SAVED_REPLY_DUPLICATED', 'MERGED_ADMISSION_LOST', 'MERGED_INPUT_NOT_ACCEPTED',
                          'MERGED_INPUT_REDISPATCHED', 'MERGED_BINDING_SPLIT', 'MERGED_MODEL_NOT_CALLED', 'PAUSE_LOST_ON_RESTART'}:
            proof['code'] = str(error)
        proof['workerExitCodes'] = [process.returncode for _unit, process in workers]
        proof['controllerUid'] = os.geteuid()
        proof['deliverySummary'] = [{'syntheticMarker': 'SYNTHETIC_OK' in p.get('content', ''),
                                     'thread': p.get('metadata', {}).get('thread_id')} for p in deliveries]
        if consumer is not None and consumer.done() and not consumer.cancelled():
            proof['consumerError'] = type(consumer.exception()).__name__ if consumer.exception() else None
            if consumer.exception():
                import traceback
                proof['consumerTraceback'] = [
                    {'file': Path(frame.filename).name, 'line': frame.lineno, 'function': frame.name}
                    for frame in traceback.extract_tb(consumer.exception().__traceback__)
                ]
    finally:
        for task in (consumer, supervisor, *locals().get('batch_tasks', [])):
            if task is not None:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)
        if resolver is not None:
            for task in resolver.topic_tasks:
                task.cancel()
            await asyncio.gather(*resolver.topic_tasks, return_exceptions=True)
            for bridge in resolver.bridges.values():
                if bridge.peer is not None: bridge.peer.writer.close()
                if bridge.task is not None: bridge.task.cancel()
            await asyncio.gather(*(b.task for b in resolver.bridges.values() if b.task), return_exceptions=True)
            resolver.ledger.close()
        cleanup_errors = []
        for unit, process in workers:
            try:
                await stop_owned(unit, process)
            except Exception as error:
                cleanup_errors.append({'unit': unit, 'type': type(error).__name__, 'code': fixture.safe_error_code(error)})
        for server in servers:
            server.close()
            server.abort_clients()
            await server.wait_closed()
        for task in log_tasks:
            if not task.done(): task.cancel()
        logs = await asyncio.gather(*log_tasks, return_exceptions=True)
        proof['workerExceptions'] = [row for raw in logs if isinstance(raw, bytes)
                                     for row in fixture.worker_exception_diagnostics(raw)]
        if proof.get('state') != 'verified':
            proof['brokerMethods'] = [{'method': event['method'], 'allowed': event['allowed']}
                                      for run in broker_runs for event in run.events]
            proof['mcpDiagnostics'] = [line[:300] for raw in logs if isinstance(raw, bytes)
                for line in raw.decode('utf-8', 'replace').splitlines()
                if line.startswith('MCPDIAG ')][-20:]
            proof['workerLogTail'] = [line[:500] for raw in logs if isinstance(raw, bytes)
                for line in raw.decode('utf-8', 'replace').splitlines()
                if line and not line.startswith(('#', 'import ', 'MCPDIAG '))][-80:]
            proof['fixtureErrors'] = [raw.decode('utf-8', 'replace').split('FIXTUREERR ', 1)[1][:6000]
                for raw in logs if isinstance(raw, bytes) and b'FIXTUREERR ' in raw]
        if cleanup_errors:
            proof.update(state='failed', cleaned=False, cleanupErrors=cleanup_errors, fixtureRoot=str(root))
        else:
            try:
                fixture.remove_owned_root(root, identity)
            except Exception as error:
                proof.update(state='failed', cleaned=False, fixtureRoot=str(root),
                             cleanupErrors=[{'type': type(error).__name__, 'code': fixture.safe_error_code(error)}])
            else:
                proof['cleaned'] = True
    return proof
