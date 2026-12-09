# ABOUTME: Подаёт настоящий PTB update через ReleaseGate и строит событие кодом IntakeIngress.
# ABOUTME: В этом отдельном прогоне Auth читает тестовую БД, а NATS-адаптер работает в соседнем процессе.
import asyncio
import json
import os
from pathlib import Path
import sys
from types import SimpleNamespace

from telegram import Bot
from telegram.ext import Updater
from identity.chat_journal import IdentityJournal
from identity.intake_ingress import IntakeIngress
from identity.native_ingress import ReleaseGate
from identity.ordinary_admission import BatchOwnership, Mirror
from identity.transport_inbox import TransportInbox
from identity.update_inbox import UpdateInbox


async def request(method, body):
    """Соединить процесс polling с портами владельцев одноразового стенда."""
    async with rpc_lock:
        print(json.dumps({'method': method, 'body': body}), flush=True)
        line = await asyncio.to_thread(sys.stdin.readline)
    if not line:
        raise RuntimeError('Fixture owner port disconnected')
    return json.loads(line)


rpc_lock = asyncio.Lock()


class Source(SimpleNamespace):
    def to_dict(self):
        return vars(self)


async def main():
    config = json.loads(sys.stdin.readline())
    journal = IdentityJournal(Path(os.environ['PRIMARY_DIR']) / 'telegram-journal')
    inbox = UpdateInbox(journal)
    transport = TransportInbox(journal)

    async def resolve(actor):
        profile = await request('auth.resolve', {'actor': actor})
        return {'state': 'known', 'profile': profile}

    for route in config['routes']:
        profile = (await resolve(route['chatId']))['profile']
        inbox.install_v2(profile)
    bot = Bot(config['routes'][0]['botId'] + ':synthetic', base_url=config['baseUrl'],
              base_file_url=config['baseFileUrl'])
    queue = asyncio.Queue()
    updater = Updater(bot, queue)
    mirror = Mirror(inbox, resolve, transport=transport)
    mirror.hydrated = True
    adapter = SimpleNamespace(_bot=bot)
    resolver = SimpleNamespace(mirror=mirror, adapter=adapter, journal=journal, closed=False)
    ingress = IntakeIngress(resolver, credentials_ref='fixture_bot', mode='active')
    mirror.intake = ingress
    batch = BatchOwnership(adapter, mirror)
    serving = ingress.start('/run/intake-primary.sock', os.getuid(), os.getgid())
    while ingress.server is None:
        if serving.done():
            serving.result()
        await asyncio.sleep(0.01)
    gate = ReleaseGate(SimpleNamespace(bot=bot, updater=updater, update_queue=queue))
    gate.resolver = resolver
    await updater.initialize()
    gate.install()
    try:
        await request('bridge.ready', {})
        await updater.start_polling()
        for count in config['batchSizes']:
            updates = [await queue.get() for _ in range(count)]
            first = updates[0].effective_message
            if count > 1 and (not first.media_group_id or any(
                    item.effective_message.media_group_id != first.media_group_id
                    or item.effective_chat.id != first.chat.id
                    or item.effective_message.message_thread_id != first.message_thread_id for item in updates)):
                raise AssertionError('Fixture batch crosses Telegram route')
            event = None
            for update in updates:
                profile = (await resolve(str(update.effective_user.id)))['profile']
                msg = update.effective_message
                # PTB and ReleaseGate already persisted these updates before advancing the offset.
                item = SimpleNamespace(text=msg.text, message_id=str(msg.message_id), message_type='text',
                                       source=Source(chat_id=str(msg.chat.id), thread_id=str(msg.message_thread_id)),
                                       media_urls=[], _brai_identity_inputs=[])
                media = msg.voice or msg.document or (msg.photo[-1] if msg.photo else None)
                if media:
                    local = Path(os.environ['PRIMARY_DIR']) / f'media-{msg.message_id}'
                    await (await media.get_file()).download_to_drive(custom_path=local)
                    item.text = msg.caption
                    item.message_type = 'voice' if msg.voice else 'document' if msg.document else 'photo'
                    filename = 'voice.ogg' if msg.voice else msg.document.file_name if msg.document else 'telegram.jpg'
                    item.media_urls = [str(local)]
                    item._brai_identity_inputs = [{'itemId': f'{msg.message_id}:0', 'path': str(local),
                                                   'filename': filename, 'caption': msg.caption}]
                key = f'{bot.id}:{update.update_id}'
                mirror.tracker.enter(key, update)
                if await mirror.tracker.classify(key, update):
                    raise AssertionError('Synthetic profile not admitted')
                batch.tag(item, update.update_id)
                if event is None:
                    event = item
                else:
                    batch.merge(event, item)
                    event.media_urls.extend(item.media_urls)
                    event._brai_identity_inputs.extend(item._brai_identity_inputs)
            owner = SimpleNamespace(worker_uid=profile['uid'], profile_id=profile['profileId'], owner=profile['userId'])
            if not await ingress.route(event, owner):
                raise AssertionError('Primary route bypassed')
            remaining, [same] = ingress.store.split_updates(str(bot.id), [update.update_id for update in updates])
            if remaining:
                raise AssertionError('Unregistered update')
            wire, _, ack = ingress.store.saved_event(same)
            if wire['eventId'] != same or not ack or ack['stream'] != 'BRAI_INTAKE_INGRESS_V1':
                raise AssertionError('Gateway receipt mismatch')
            await request('accepted', {'eventId': same})
            for _ in updates:
                queue.task_done()
        # Keep the real gateway, its auth lookups and media IPC alive until Intake
        # has read every original byte and the observer has checked both owners.
        while not (Path(os.environ['PRIMARY_DIR']) / 'poll-finish').exists():
            await asyncio.sleep(.05)
    finally:
        if updater.running:
            await updater.stop()
        await updater.shutdown()
        if gate.restore:
            gate.restore()
        serving.cancel()
        await asyncio.gather(serving, return_exceptions=True)


asyncio.run(main())
