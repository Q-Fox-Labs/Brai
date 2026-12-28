# ABOUTME: Проверяет связку Telegram ingress с брокером личного процесса.
# ABOUTME: Все сетевые вызовы заменены локальными подставными ответами.
import asyncio
import importlib.util
import json
import sys
import time
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import AsyncMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity import telegram_runtime as runtime
from identity.ingress import Bridge
from identity.ipc import RpcError
from identity.reply_outbox import ReplyOutbox
from identity.routes import RouteLedger
from identity.delivery_journal import delivery_id
from identity.broker import Broker
from identity import welcome_telegram


def profile():
    return {'uid': 101, 'userId':'owner', 'telegramId':'123', 'workerSocket':'/tmp/worker'}


def known_sender():
    return {'state': 'known', 'profile': {**profile(), 'profileId': 'p1', 'role': 'user',
                                         'authorTelegramId': '123', 'generation': 1}}


def event():
    return NS(source=NS(chat_id='123', thread_id=None, chat_type='dm'), text='hello', user_name='test',
              message_id='55', message_type=NS(value='photo'), timestamp=None, reply_expected=True,
              media_urls=['/ingress/a'], media_types=['image/png'], media_text_inlined=[], reply_to_message_id=None,
              _brai_identity_inputs=[{'path':'/ingress/a','itemId':'55:0','caption':'hello','groupId':'album'}])

def topic_module(name):
    path = Path(__file__).resolve().parents[2] / 'telegram' / (name + '.py')
    module = importlib.util.module_from_spec(spec := importlib.util.spec_from_file_location(name, path))
    spec.loader.exec_module(module)
    return module


class DevelopmentAdmissionTest(unittest.IsolatedAsyncioTestCase):
    async def test_only_raw_authored_creator_text_in_dev_is_admitted(self):
        source = 'Разработка Brai: проверь сборку'
        author = NS(id=123, is_bot=False)
        raw = dict(message_id=55, from_user=author, chat=NS(id=123, type='private'), text=source)
        cases = [
            ('dev', 'creator', {}, source),
            ('dev', 'creator', {'text':'Разработка Admin\nпервая строка\nвторая'}, 'Разработка Admin\nпервая строка\nвторая'),
            ('dev', 'user', {}, None), ('dev', 'admin', {}, None), ('dev', 'guest', {}, None),
            ('release', 'creator', {}, None), ('dev', 'creator', {'text':'обычная задача'}, None),
            ('dev', 'creator', {'text':'Разработка Braı: вопрос'}, None),
            ('dev', 'creator', {'forward_origin':object()}, None),
            ('dev', 'creator', {'edit_date':object()}, None),
            ('dev', 'creator', {'entities':[NS(offset=0,type='blockquote')]}, None),
            ('dev', 'creator', {'from_user': NS(id=123, is_bot=True)}, None),
            ('dev', 'creator', {'from_user': NS(id=124, is_bot=False)}, None),
        ]
        for instance, role, changed, expected in cases:
            with self.subTest(instance=instance, role=role, changed=list(changed)):
                resolver = runtime.Resolver(NS(), journal=None)
                self.addCleanup(resolver.ledger.close)
                incoming = NS(source=NS(chat_id='123',thread_id=None,chat_type='dm'),
                              text='Разработка Admin: обогащенный текст', message_id='55',message_type='text',
                              raw_message=NS(**{**raw, **changed}), media_urls=[])
                call = AsyncMock(return_value={'developmentStart':True})
                with patch.dict(runtime.os.environ, {'BRAI_IDENTITY_INSTANCE':instance}), patch.object(runtime, 'broker_call', call):
                    await resolver.prepare({**profile(), 'role':role}, incoming)
                bound = [args[1]['text'] for args, kwargs in call.call_args_list if args[0] == 'ingress.development-bind']
                self.assertEqual(bound, [expected] if expected else [])


class DevelopmentDecisionsTelegramTest(unittest.IsolatedAsyncioTestCase):
    def reply(self):
        chat = NS(type='private', id=123)
        source = NS(id=123,is_bot=False)
        bot = NS(id=22,is_bot=True)
        parent = NS(chat=chat, from_user=bot, text='Вопрос\nЗапрос Hermes ' + '8' * 32, message_id=50, is_topic_message=True, message_thread_id=7)
        message = NS(chat=chat, from_user=source, message_id=51, text='Первый',
                     is_topic_message=True, message_thread_id=7, reply_to_message=parent)
        return NS(message=message), NS(_bot=bot)

    async def test_exact_private_reply_is_consumed_before_ordinary_dispatch(self):
        update, adapter = self.reply()
        call = AsyncMock(return_value={'handled':True, 'text':'Ответ передан в Codex.'})
        send = AsyncMock()
        self.assertTrue(await runtime.development_telegram.answer(update, adapter, call, send))
        call.assert_awaited_once_with('ingress.development-answer', {'telegramId':'123','chatId':'123',
            'messageId':'51','replyTo':'50','text':'Первый','threadId':7,'noticeId':'8' * 32}, timeout=None)
        send.assert_awaited_once_with(adapter,'123',update.message,'Ответ передан в Codex.')
        call.return_value = {'handled':False}
        self.assertTrue(await runtime.development_telegram.answer(update, adapter, call, send))
        self.assertIn('не нашёл', send.await_args.args[-1])
        call.reset_mock()
        update.message.reply_to_message.text = 'Предыдущее обычное сообщение'
        self.assertFalse(await runtime.development_telegram.answer(update, adapter, call, send))
        call.assert_not_awaited()

    async def test_reply_to_unconfirmed_notice_stays_out_of_ordinary_chat(self):
        update, adapter = self.reply()
        notice_id = '8' * 32
        update.message.reply_to_message.text = f'Вопрос по документации\nЗапрос Hermes {notice_id}'
        call = AsyncMock(side_effect=PermissionError('broker unavailable'))
        send = AsyncMock()
        self.assertTrue(await runtime.development_telegram.answer(update, adapter, call, send))
        self.assertEqual(call.await_args.args[1]['noticeId'], notice_id)
        self.assertIn('BB', send.await_args.args[-1])
        call.reset_mock()
        self.assertTrue(await runtime.development_telegram.answer(update, adapter, call, send, available=False))
        call.assert_not_awaited()
        update.message.reply_to_message.text = 'Обычный ответ'
        self.assertFalse(await runtime.development_telegram.answer(update, adapter, call, send, available=False))

    async def test_notice_send_rejection_is_distinct_from_lost_telegram_response(self):
        notice = {'id':'8' * 32, 'chatId':'123', 'text':'Выберите документ'}
        calls = []
        async def broker(method, params, **opts):
            calls.append((method, params))
            return {'ingress.development-notices':{'notices':[notice]}, 'identity.resolve':{'role':'creator'},
                    'ingress.development-notice-check':{'allowed':True}}.get(method, {'ok':True})
        sender = AsyncMock(side_effect=TimeoutError())
        resolver = NS(adapter=NS(_bot=NS(send_message=sender)), journal=None, closed=False, release_gate=None)
        for rejected in (False, True):
            calls.clear()
            with patch.object(runtime.development_telegram, '_rejected_by_telegram', return_value=rejected):
                await runtime.development_telegram.deliver(resolver, broker)
            receipts = [params for method, params in calls if method == 'ingress.development-notified']
            self.assertEqual(receipts, [{'id':notice['id'], 'rejected':True}] if rejected else [])

    async def test_other_bot_sender_topic_forward_and_edit_never_supply_a_decision(self):
        for key,value in (('from_user',NS(id=44,is_bot=False)),('message_thread_id',8),
                          ('edit_date',True),('via_bot',True),('forward_origin',object()),
                          ('entities',[NS(type='blockquote')]),('parent_bot',NS(id=111,is_bot=True))):
            update, adapter = self.reply()
            if key == 'parent_bot':
                update.message.reply_to_message.from_user = value
            else:
                setattr(update.message, key, value)
            call = AsyncMock()
            self.assertFalse(await runtime.development_telegram.answer(update, adapter, call, AsyncMock()))
            call.assert_not_awaited()

    async def test_notice_checks_role_and_uses_exact_topic_at_send(self):
        notice = {'id':'q','chatId':'123','threadId':7,'text':'Что проверить?'}
        events = []
        async def broker(method, params, **opts):
            events.append((method, params))
            if method == 'ingress.development-notices':
                return {'notices':[notice]}
            if method == 'identity.resolve':
                return {'role':'creator'}
            if method == 'ingress.development-notice-check':
                return {'allowed':True}
            return {'ok':True}
        sender = AsyncMock(return_value=NS(chat_id=123, message_thread_id=7, message_id=50))
        resolver = NS(adapter=NS(_bot=NS(send_message=sender)), journal=None, closed=False, release_gate=None)
        await runtime.development_telegram.deliver(resolver, broker)
        sender.assert_awaited_once_with(chat_id=123, message_thread_id=7, text=notice['text'], parse_mode=None,
                                       disable_web_page_preview=True)
        self.assertEqual([m for m, _ in events], ['ingress.development-notices','identity.resolve',
                                                  'ingress.development-notice-check','ingress.development-notified'])
        self.assertEqual(events[-1][1], {'id':'q','messageId':'50'})
        resolver.release_gate = NS(operation='live-release')
        await runtime.development_telegram.deliver(resolver, broker)
        self.assertEqual(events[-1], ('ingress.development-notified',{'id':'q','deferred':True}))
        self.assertEqual(sender.await_count, 1)
        resolver.release_gate = None
        resolver.journal = NS(chat_state=Mock(return_value={'paused':True}))
        notice['threadId'] = 1
        await runtime.development_telegram.deliver(resolver, broker)
        resolver.journal.chat_state.assert_called_once_with({'role':'creator'}, ('123', ''))
        self.assertEqual(sender.await_count, 1)



class TopicNamingTest(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.owner = {**profile(), 'profileId': 'profile-a', 'role': 'user', 'generation': 8}
        self.other = {**self.owner, 'uid': 102, 'userId': 'other', 'profileId': 'profile-b', 'telegramId': '124'}
        self.bot = NS(id=11, edit_forum_topic=AsyncMock(return_value=True),
                      get_forum_topic_icon_stickers=AsyncMock(return_value=[
                          NS(custom_emoji_id='90', emoji='🌿'), NS(custom_emoji_id='91', emoji='🐾')]),
                      get_chat_member=AsyncMock(return_value=NS(status='administrator', can_manage_topics=True)))
        self.resolver = runtime.Resolver(NS(_bot=self.bot))
        self.resolver.enable_topic_naming(topic_module('topic_names'), topic_module('topic_rename'))
        self.addAsyncCleanup(self.resolver.close)
        self.resolver._account = AsyncMock(return_value=self.owner)

    def update(self, thread, *, chat='123', **fields):
        message = NS(message_id=thread, message_thread_id=thread, is_topic_message=True, **fields)
        return NS(message=message, effective_message=message, update_id=42, effective_chat=NS(id=int(chat),
                  type='private' if chat == '123' else 'supergroup', is_forum=True))

    async def test_one_proposal_per_implicit_topic_without_waiting_for_model(self):
        started, done = asyncio.Event(), asyncio.Event()
        async def generate(method, params, *, timeout):
            self.assertEqual(method, 'ingress.topic-suggestion')
            self.assertEqual(params, {'telegramId': '123', 'profileId': 'profile-a',
                                      'input': {'request': 'помоги с садом', 'icons': ['🌿', '🐾']}})
            started.set()
            await done.wait()
            return {'title': 'План сада', 'icon': 0}

        self.resolver.observe_topic(self.update(88, forum_topic_created=NS(api_kwargs={'is_name_implicit': True})), self.owner)
        self.resolver.observe_topic(self.update(89, forum_topic_created=NS(name='Задано вручную')), self.owner)
        with patch.object(runtime, 'broker_call', AsyncMock(side_effect=generate)) as broker:
            self.resolver.observe_topic(self.update(89, text='другая тема'), self.owner)
            self.resolver.observe_topic(self.update(88, text='чужой текст'), self.other)
            self.resolver.observe_topic(self.update(88, text='помоги с садом'), self.owner)
            await asyncio.wait_for(started.wait(), 1)
            self.resolver.observe_topic(self.update(88, text='следующее сообщение'), self.owner)
            self.bot.edit_forum_topic.assert_not_called()
            done.set()
            await asyncio.gather(*self.resolver.topic_tasks)
            broker.assert_awaited_once()
        self.bot.edit_forum_topic.assert_awaited_once_with(chat_id=123, message_thread_id=88,
                                                          name='План сада', icon_custom_emoji_id='90')
        self.resolver.observe_topic_edit(self.update(88, forum_topic_edited=NS(name='План сада')))
        row = self.resolver.ledger.db.execute("SELECT state FROM topic_names WHERE thread='88'").fetchone()
        self.assertEqual(row, ('applied',))

    async def test_late_result_cannot_overwrite_observed_manual_edit(self):
        self.resolver.observe_topic(self.update(88, chat='-124', forum_topic_created=NS(is_name_implicit=True)), self.owner)
        async def generate(*args, **kwargs):
            self.resolver.observe_topic_edit(self.update(88, chat='-124', forum_topic_edited=NS(name='Мой заголовок')))
            return {'title': 'План сада', 'icon': 0}
        with patch.object(runtime, 'broker_call', AsyncMock(side_effect=generate)):
            self.resolver.observe_topic(self.update(88, chat='-124', caption='сад'), self.owner)
            await asyncio.gather(*self.resolver.topic_tasks)
        self.bot.edit_forum_topic.assert_not_called()

    async def test_welcome_uses_the_recorded_update_once_and_keeps_manual_titles(self):
        self.assertTrue(self.resolver.observe_welcome_topic(self.update(88,
            forum_topic_created=NS(is_name_implicit=True))))
        self.assertTrue(self.resolver.observe_welcome_topic(self.update(89,
            forum_topic_created=NS(name='Моё название'))))
        propose = AsyncMock(return_value={'title':'Доступ к Браю','icon':0})
        with patch.object(runtime, 'suggest_welcome_topic', propose), \
             patch.object(runtime, 'broker_call', AsyncMock(return_value={'state':'unregistered'})):
            self.resolver.welcome_topic_input(self.update(89,text='Заданное название'))
            self.resolver.welcome_topic_input(self.update(88,text='Как получить доступ?'))
            self.resolver.welcome_topic_input(self.update(88,text='Повтор'))
            await asyncio.gather(*self.resolver.topic_tasks)
        propose.assert_awaited_once_with(('11','123','88'),42,['🌿','🐾'])
        self.bot.edit_forum_topic.assert_awaited_once_with(chat_id=123, message_thread_id=88,
                                                         name='Доступ к Браю', icon_custom_emoji_id='90')

    async def test_welcome_title_is_cancelled_by_manual_edit_or_guest_provisioning(self):
        for thread, current, manual in ((88, {'state':'unregistered'}, True),
                                        (89, {'state':'unregistered','welcomePending':True}, False)):
            self.resolver.observe_welcome_topic(self.update(thread,
                forum_topic_created=NS(is_name_implicit=True)))

            async def propose(*_args):
                if manual:
                    self.resolver.observe_topic_edit(self.update(thread, forum_topic_edited=NS(name='Моя тема')))
                return {'title':'Доступ к Браю','icon':0}

            with patch.object(runtime, 'suggest_welcome_topic', propose), \
                 patch.object(runtime, 'broker_call', AsyncMock(return_value=current)):
                self.resolver.welcome_topic_input(self.update(thread,text='Как получить доступ?'))
                await asyncio.gather(*self.resolver.topic_tasks)
        self.bot.edit_forum_topic.assert_not_awaited()

    async def test_welcome_keeps_first_recorded_topic_input_if_sending_reply_fails(self):
        update = self.update(88,text='Как получить доступ?')
        update.effective_user = NS(id=123,full_name='Посетитель')
        response = NS(raise_for_status=lambda:None,json=lambda:{'text':'Доступ','topicEligible':True})
        client = AsyncMock()
        client.__aenter__.return_value.post.return_value = response
        first_input = Mock()
        with patch.dict(sys.modules,{'httpx':NS(AsyncClient=lambda **_:client)}), \
             patch.object(welcome_telegram,'enabled',return_value=True), \
             patch.object(welcome_telegram,'gateway',return_value=('http://127.0.0.1',{})):
            with self.assertRaisesRegex(RuntimeError,'delivery unconfirmed'):
                await welcome_telegram.dispatch(update,self.resolver.adapter,AsyncMock(return_value=False),
                    on_topic_input=first_input)
        first_input.assert_called_once_with(update)

    async def test_explicit_title_is_exact_and_fenced_to_current_group_turn(self):
        route = ('-124', '88')
        self.resolver.ledger.admit(self.owner, route, {'thread_id': '88'}, '90')
        self.resolver.turns[self.owner['uid']] = {'id':'scope', 'messageId':'90', 'route':route, 'actor':'123'}
        self.resolver.delivery_context = AsyncMock(return_value=(None, None, None, lambda: None, None))
        with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
            rename = self.resolver.rename_current_topic
            with self.assertRaises(PermissionError):
                await rename(self.owner, 'owner', {'messageId':'89', 'args':{'title':'Мой сад'}}, 'scope')
            self.bot.get_chat_member.return_value = NS(status='member')
            with self.assertRaises(PermissionError):
                await rename(self.owner, 'owner', {'messageId':'90', 'args':{'title':'Мой сад'}}, 'scope')
            self.bot.get_chat_member.return_value = NS(status='creator')
            self.assertEqual(await rename(self.owner, 'owner', {'messageId':'90', 'args':{'title':'  Мой сад  '}}, 'scope'),
                             {'ok': True, 'title': '  Мой сад  '})
            broker.assert_not_awaited()
        self.bot.edit_forum_topic.assert_awaited_once_with(chat_id=-124, message_thread_id=88, name='  Мой сад  ')

    async def test_generated_rename_keeps_existing_icon_without_reading_icon_catalogue(self):
        route = ('123', '77')
        self.resolver.ledger.admit(self.owner, route, {'thread_id':'77'}, '90')
        self.resolver.turns[self.owner['uid']] = {'id':'scope', 'messageId':'90', 'route':route}
        self.resolver.delivery_context = AsyncMock(return_value=(None, None, None, lambda: None, None))
        generator = AsyncMock(return_value={'title':'Мой сад', 'icon':None})
        with patch.object(runtime, 'broker_call', generator):
            result = await self.resolver.rename_current_topic(self.owner, 'owner',
                {'messageId':'90', 'args':{'text':'Советы по саду'}}, 'scope')
        self.assertEqual(result, {'ok':True, 'title':'Мой сад'})
        generator.assert_awaited_once_with('ingress.topic-suggestion', {'telegramId':'123', 'profileId':'profile-a',
            'input':{'request':'Советы по саду', 'icons':[]}}, timeout=1800)
        self.bot.get_forum_topic_icon_stickers.assert_not_awaited()
        self.bot.edit_forum_topic.assert_awaited_once_with(chat_id=123, message_thread_id=77, name='Мой сад')


class WelcomeServiceEventTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        errors = NS(BadRequest=ValueError, Forbidden=PermissionError,
                    RetryAfter=BlockingIOError, TelegramError=ConnectionError)
        self.enterContext(patch.dict(sys.modules, {'telegram.error':errors}))

    async def test_typing_is_refreshed_in_the_original_topic_until_welcome_replies(self):
        second = asyncio.Event()
        calls = []

        async def send_chat_action(**kwargs):
            calls.append(kwargs)
            if len(calls) == 1:
                raise ConnectionError('transient error')
            second.set()

        async def post(*args, **kwargs):
            await asyncio.wait_for(second.wait(), timeout=5)
            return NS(raise_for_status=lambda:None, json=lambda:{'text':'Ответ'})

        bot = NS(id=11, send_chat_action=AsyncMock(side_effect=send_chat_action))
        client = AsyncMock()
        client.__aenter__.return_value.post.side_effect = post
        update = NS(effective_message=NS(text='Вопрос', is_topic_message=True, message_thread_id=77),
                    effective_chat=NS(type='private', id=123), effective_user=NS(id=123), update_id=42)

        async def reply(*args, **kwargs):
            self.assertEqual(len(calls), 2)
            return True

        with patch.dict(sys.modules, {'httpx':NS(AsyncClient=lambda **_:client)}), \
             patch.object(welcome_telegram, 'enabled', return_value=True), \
             patch.object(welcome_telegram, 'gateway', return_value=('http://127.0.0.1', {})):
            self.assertTrue(await welcome_telegram.dispatch(update, NS(_bot=bot), reply))
        self.assertEqual(calls, [dict(chat_id=123, action='typing', message_thread_id=77)] * 2)

    async def test_cancelling_the_wait_cancels_an_in_flight_typing_request(self):
        started, cancelled = asyncio.Event(), asyncio.Event()

        async def send_chat_action(**kwargs):
            started.set()
            try:
                await asyncio.Future()
            finally:
                cancelled.set()

        async def turn():
            async with welcome_telegram.typing_while_waiting(NS(send_chat_action=send_chat_action), 123, None):
                await asyncio.Future()

        task = asyncio.create_task(turn())
        await asyncio.wait_for(started.wait(), timeout=1)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.assertTrue(cancelled.is_set())

    async def test_service_events_do_not_call_welcome_or_reply(self):
        chat = NS(id=123,type='private')
        user = NS(id=123)
        bot = NS(id=11, send_chat_action=AsyncMock())
        adapter = NS(_bot=bot)
        reply = AsyncMock()
        for fields in ({'forum_topic_created':NS(name='Тема')},
                       {'forum_topic_closed':NS()}, {'pinned_message':NS()},
                       {'successful_payment':NS(), 'effective_attachment':NS()}):
            with self.subTest(fields=fields):
                update = NS(effective_message=NS(**fields), effective_chat=chat,
                            effective_user=user, update_id=42)
                with patch.dict(sys.modules,{'httpx':NS(AsyncClient=Mock())}), \
                     patch.object(welcome_telegram, 'enabled', return_value=True), \
                     patch.object(welcome_telegram, 'gateway', side_effect=AssertionError('Unexpected Welcome gateway')) as gateway:
                    await welcome_telegram.dispatch(update,adapter,reply)
                gateway.assert_not_called()
        reply.assert_not_awaited()
        bot.send_chat_action.assert_not_awaited()

    async def test_service_event_stays_quiet_during_auth_and_topic_failures(self):
        adapter = NS(_bot=NS(id=11),send=AsyncMock())
        update = NS(effective_message=NS(forum_topic_created=NS(name='Тема')),
                    effective_chat=NS(id=123,type='private'),effective_user=NS(id=123),update_id=42)
        for result in (TimeoutError(), {'state':'forbidden'}, {'state':'unregistered'},
                       {'state':'unregistered','welcomePending':True}):
            with self.subTest(result=result):
                snapshot = {'state':'unregistered'}
                mirror = NS(snapshot=lambda _key:snapshot,transport=NS(transition=Mock()))
                resolver = NS(mirror=mirror,observe_welcome_topic=Mock(side_effect=OSError()))
                with patch.dict(runtime._resolvers,{id(adapter):resolver}), \
                     patch.object(runtime,'welcome_enabled',return_value=True), \
                     patch.object(runtime,'broker_call',AsyncMock(side_effect=[result])), \
                     patch.object(runtime,'dispatch_welcome',AsyncMock()) as dispatch:
                    self.assertFalse(await runtime.admit_update(update,adapter))
                dispatch.assert_not_awaited()
        adapter.send.assert_not_awaited()

    async def test_discarded_file_still_gets_its_refusal_on_replay(self):
        message = NS(document=NS())
        update = NS(message=message,effective_message=message,update_id=42,
                    effective_chat=NS(id=123,type='private'),effective_user=NS(id=123))
        headers = {'authorization':'Bearer fixture'}
        response = NS(raise_for_status=lambda:None,json=lambda:{'text':'Файлы недоступны'})
        client = AsyncMock()
        client.__aenter__.return_value.post.return_value = response
        reply = AsyncMock(return_value=True)
        with patch.object(welcome_telegram,'enabled',return_value=True):
            for kind in ('document','live_photo'):
                raw = {'message':{'message_id':42,kind:{'file_id':'example'},'caption':'ignored'}}
                filtered = welcome_telegram.filtered_payload(update,raw,{'state':'unregistered'})
                self.assertEqual(filtered,{'message':{'message_id':42,welcome_telegram.IGNORED_FILE:True}})
            update.effective_message = NS(api_kwargs={welcome_telegram.IGNORED_FILE:True})
            with patch.dict(sys.modules,{'httpx':NS(AsyncClient=lambda **_:client)}), \
                 patch.object(welcome_telegram,'gateway',return_value=('http://127.0.0.1',headers)):
                self.assertTrue(await welcome_telegram.dispatch(update,NS(_bot=NS(id=11)),reply))
        request = client.__aenter__.return_value.post.await_args.kwargs['json']
        self.assertEqual(request['kind'],'file')
        self.assertNotIn('text',request)
        reply.assert_awaited_once()


class TelegramRuntimeTest(unittest.IsolatedAsyncioTestCase):
    def test_shared_profile_links_preserve_visible_people_only(self):
        person = NS(id=233, is_bot=False)
        raw = NS(forward_origin=NS(sender_user=person), entities=[NS(user=person),NS(user=NS(id=234,is_bot=True))])
        self.assertEqual(runtime.shared_profile_links(raw), ['tg://user?id=233'])
        hidden = NS(forward_origin=NS(sender_user_name='Имя'), contact=NS(phone_number='555-0100'))
        self.assertEqual(runtime.shared_profile_links(hidden), [])

    async def test_onboarding_callbacks_do_not_read_a_worker_binding(self):
        for callback, latest, expected in (('welcome.submit','unregistered','handled'),
                                            ('welcome.submit:12345678-1234-1234-1234-123456789abc','unregistered','handled'),
                                            ('welcome.submit','known','blocked'),
                                            ('native.menu','unregistered','handled')):
            with self.subTest(callback=callback, latest=latest):
                resolver = runtime.Resolver(NS(_bot=NS(id=123)))
                self.addCleanup(resolver.ledger.close)
                snapshot = {'state':'unregistered'}
                resolver.mirror = NS(snapshot=lambda key:snapshot,
                    transport=NS(transition=Mock()), handled=AsyncMock())
                resolver.interactive_binding = AsyncMock()
                update = NS(update_id=88, callback_query=NS(data=callback), effective_user=NS(id=42))
                resolve = AsyncMock(return_value={'state':latest})
                dispatch = AsyncMock(return_value=False)
                with patch.object(runtime, 'welcome_enabled', return_value=True), \
                     patch.object(runtime, 'broker_call', resolve), \
                     patch.object(runtime, 'dispatch_welcome', dispatch):
                    self.assertFalse(await resolver.interactive_admit(update))
                resolver.interactive_binding.assert_not_awaited()
                self.assertEqual(dispatch.await_count, int(bool(welcome_telegram.application_callback(callback)) and latest == 'unregistered'))
                if expected == 'blocked':
                    self.assertEqual(snapshot['state'],'binding_changed')
                    resolver.mirror.transport.transition.assert_called_once_with(123, 88, 'handing_off', 'blocked')
                    resolver.mirror.handled.assert_not_awaited()
                else:
                    resolver.mirror.handled.assert_awaited_once_with(update)

    async def test_welcome_reserves_first_video_only_after_rechecking_personal_route(self):
        resolver = runtime.Resolver(NS())
        resolver.journal = NS(chat_state=lambda owner, route: {'paused': False, 'generation': 0},
                              routes={}, chat_states=lambda owner: [], chat_admission=lambda *args: True,
                              chat_started=lambda *args: None)
        self.addCleanup(resolver.ledger.close)
        owner = {**profile(), 'role': 'user', 'generation': 1}
        asset = '11111111-1111-4111-8111-111111111111'
        peer_call = AsyncMock(return_value={'artifactId': asset})
        resolver._account = AsyncMock(return_value=owner)

        async def connect(bridge):
            self.assertTrue(bridge.require_scope)
            self.assertEqual(await bridge.read_chat_states(owner['userId']),
                             {'owner': owner['userId'], 'routes': []})
            return NS(call=peer_call)

        async def deliver(binding, method, payload, route, metadata, turn, current, *, before_send):
            self.assertEqual(route, ('123', ''))
            self.assertEqual(metadata, {})
            self.assertEqual(payload['items'][0]['presentation'], 'video_note')
            self.assertEqual(payload['items'][0]['artifact'], {'artifact_id': asset})
            self.assertEqual(payload['reply_to'], '42')
            self.assertFalse(resolver.ledger.welcome_claimed(owner, '123'))
            await before_send()
            self.assertTrue(resolver.ledger.welcome_claimed(owner, '123'))

        resolver._deliver_route = AsyncMock(side_effect=deliver)
        with patch.dict(runtime.os.environ, {'BRAI_IDENTITY_INSTANCE': 'dev'}), \
                patch.object(runtime.Bridge, 'connect', connect):
            message = NS(message_id=42, message_thread_id=1, is_topic_message=True)
            resolver.schedule_welcome(owner, message)
            resolver.schedule_welcome(owner, message)
            await asyncio.gather(*resolver.welcome_tasks.values())
            resolver.schedule_welcome(owner, message)
        resolver._deliver_route.assert_awaited_once()
        peer_call.assert_awaited_once()
        self.assertEqual(resolver._account.await_count, 2)

    async def test_welcome_does_not_claim_or_send_after_binding_changes(self):
        resolver = runtime.Resolver(NS())
        resolver.journal = NS(chat_state=lambda owner, route: {'paused': False, 'generation': 0})
        self.addCleanup(resolver.ledger.close)
        owner = {**profile(), 'role': 'user', 'generation': 1}
        asset = '11111111-1111-4111-8111-111111111111'
        peer_call = AsyncMock(return_value={'artifactId': asset})
        resolver._bridge = lambda _owner: NS(connect=AsyncMock(return_value=NS(call=peer_call)))
        resolver._account = AsyncMock(side_effect=[owner, {**owner, 'generation': 2}])
        transmitted = []

        async def deliver(*args, before_send, **kwargs):
            await before_send()
            transmitted.append(True)

        resolver._deliver_route = deliver
        with self.assertLogs(runtime._logger, level='WARNING'):
            await resolver._welcome_video(owner, ('123',''), '42')
        self.assertFalse(transmitted)
        self.assertFalse(resolver.ledger.welcome_claimed(owner, '123'))

    async def test_reply_preserves_selected_quote_and_saved_artifact(self):
        aid = '11111111-1111-4111-8111-111111111111'
        journal = NS(chat_state=lambda owner, route: {'paused': False, 'generation': 0},
                     replied_message=lambda owner, route, ident: {
            'text': 'Первая часть. Вторая часть.', 'attachments': [{'artifactId': aid}]})
        resolver = runtime.Resolver(NS(), journal=None)
        resolver.journal = journal
        self.addCleanup(resolver.ledger.close)
        source = NS(chat_id='123', thread_id=None, chat_type='dm')
        reply = NS(message_id=17, from_user=NS(id=99, is_bot=True), text=None, caption=None)
        incoming = NS(source=source, text='Что это значит?', message_id='18', message_type='text',
                      reply_to_message_id='17', raw_message=NS(reply_to_message=reply,
                          quote=NS(text='Вторая часть.')), reply_expected=True, media_urls=[])
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            data = await resolver.prepare(profile(), incoming)
        self.assertEqual(data['reply_to_text'], 'Исходное сообщение: Первая часть. Вторая часть.\nВыбранная цитата: Вторая часть.')
        self.assertEqual(data['_brai_reply_refs'], [aid])
        self.assertEqual(data['reply_to_message_id'], '17')
        self.assertEqual(data['media_urls'], [])

    async def test_avatar_answer_looks_up_only_preceding_delivered_preview_in_same_topic(self):
        aid = '11111111-1111-4111-8111-111111111111'
        refs = [{'artifactId': aid, 'inputMessageId': '15'}]
        previous = Mock(return_value=refs)
        resolver = runtime.Resolver(NS(), journal=None)
        resolver.journal = NS(chat_state=lambda owner, route: {'paused': False, 'generation': 0},
                              avatar_output_files=previous)
        self.addCleanup(resolver.ledger.close)
        source = NS(chat_id='123', thread_id='77', chat_type='dm')
        incoming = NS(source=source, text='Да, ставь', message_id='18', message_type='text',
                      raw_message=NS(text='Да, ставь'), media_urls=[])
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            result = await resolver.prepare(profile(), incoming)
        self.assertEqual(result['_brai_previous_avatar_refs'], refs)
        previous.assert_called_once_with(profile(), ('123', '77'), '18', selected=None)

    async def test_group_reply_never_opens_another_profiles_bot_message(self):
        journal = NS(chat_state=lambda owner, route: {'paused': False, 'generation': 0},
                     replied_message=lambda owner, route, ident: None)
        resolver = runtime.Resolver(NS(), journal=None)
        resolver.journal = journal
        self.addCleanup(resolver.ledger.close)
        source = NS(chat_id='-10012', thread_id='77', chat_type='group', user_id='123')
        reply = NS(message_id=17, from_user=NS(id=99, is_bot=True), text='Чужой профиль', caption=None)
        incoming = NS(source=source, text='Вопрос', message_id='18', message_type='text',
                      reply_to_message_id='17', raw_message=NS(reply_to_message=reply), media_urls=[])
        owner = {**profile(), 'role': 'user', 'generation': 1}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value=owner)):
            data = await resolver.prepare(owner, incoming)
        self.assertEqual(data['reply_to_text'], 'Содержимое исходного сообщения недоступно.')
        self.assertEqual(data['_brai_reply_refs'], [])
        incoming.message_id = '19'
        incoming.raw_message.quote = NS(text='Выделенный фрагмент')
        with patch.object(runtime, 'broker_call', AsyncMock(return_value=owner)):
            data = await resolver.prepare(owner, incoming)
        self.assertEqual(data['reply_to_text'], 'Выбранная цитата: Выделенный фрагмент')
        self.assertNotIn('Чужой профиль', data['reply_to_text'])

    async def test_private_old_bot_reply_uses_telegram_text_without_journal(self):
        resolver = runtime.Resolver(NS(_bot=NS(id=99)), journal=None)
        self.addCleanup(resolver.ledger.close)
        source = NS(chat_id='123', thread_id=None, chat_type='dm')
        reply = NS(message_id=17, from_user=NS(id=99, is_bot=True), text='Старый ответ', caption=None)
        incoming = NS(source=source, text='Вопрос', message_id='18', message_type='text',
                      reply_to_message_id='17', raw_message=NS(reply_to_message=reply), media_urls=[])
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            data = await resolver.prepare(profile(), incoming)
        self.assertEqual(data['reply_to_text'], 'Старый ответ')
        self.assertEqual(data['_brai_reply_refs'], [])

    async def test_private_old_rich_bot_reply_uses_native_extracted_text(self):
        resolver = runtime.Resolver(NS(_bot=NS(id=99)), journal=None)
        self.addCleanup(resolver.ledger.close)
        reply = NS(message_id=17, from_user=NS(id=99, is_bot=True), text=None, caption=None)
        incoming = NS(source=NS(chat_id='123', thread_id=None, chat_type='dm'), text='Вопрос',
                      message_id='18', message_type='text', reply_to_message_id='17',
                      reply_to_text='Распознанный rich-текст', raw_message=NS(reply_to_message=reply), media_urls=[])
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            data = await resolver.prepare(profile(), incoming)
        self.assertEqual(data['reply_to_text'], 'Распознанный rich-текст')

    async def test_rich_reply_keeps_original_and_selected_quote(self):
        resolver = runtime.Resolver(NS(_bot=NS(id=99), _extract_rich_reply_text=lambda message: 'Полный rich-текст'), journal=None)
        self.addCleanup(resolver.ledger.close)
        reply = NS(message_id=17, from_user=NS(id=99, is_bot=True), text=None, caption=None)
        incoming = NS(source=NS(chat_id='123', thread_id=None, chat_type='dm'), text='Вопрос',
                      message_id='18', message_type='text', reply_to_message_id='17',
                      raw_message=NS(reply_to_message=reply, quote=NS(text='rich')), media_urls=[])
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            data = await resolver.prepare(profile(), incoming)
        self.assertIn('Исходное сообщение: Полный rich-текст', data['reply_to_text'])
        self.assertIn('Выбранная цитата: rich', data['reply_to_text'])

    async def test_external_reply_preserves_selected_quote_without_searching_current_chat(self):
        resolver = runtime.Resolver(NS(), journal=None)
        self.addCleanup(resolver.ledger.close)
        incoming = NS(source=NS(chat_id='123', thread_id=None, chat_type='dm'), text='Вопрос',
                      message_id='18', message_type='text', media_urls=[], reply_to_message_id=None,
                      raw_message=NS(reply_to_message=None, external_reply=NS(message_id=17),
                                     quote=NS(text='Выбранная часть')))
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            data = await resolver.prepare(profile(), incoming)
        self.assertEqual(data['reply_to_message_id'], '17')
        self.assertTrue(data['_brai_reply_external'])
        self.assertIn('Выбранная цитата: Выбранная часть', data['reply_to_text'])
        self.assertEqual(data['_brai_reply_refs'], [])

    async def test_batched_replies_keep_each_message_and_quote(self):
        resolver = runtime.Resolver(NS(_bot=NS(id=99)), journal=None)
        self.addCleanup(resolver.ledger.close)
        source = NS(chat_id='123', thread_id=None, chat_type='dm')
        def reply(message_id, target, quote):
            old = NS(message_id=target, from_user=NS(id=123, is_bot=False), text='Исходный текст', caption=None)
            return NS(source=source, text='Вопрос ' + message_id, message_id=message_id,
                      reply_to_message_id=str(target), raw_message=NS(reply_to_message=old, quote=NS(text=quote)))
        first = NS(source=source, text='Первый\nВопрос 2\nВопрос 3', message_id='1',
                   message_type='text', media_urls=[], _brai_batched_replies=[reply('2', 70, 'один'), reply('3', 71, 'два')])
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            data = await resolver.prepare(profile(), first)
        contexts = data['_brai_batched_reply_contexts']
        self.assertEqual([(item['message'], item['target'], item['input']) for item in contexts],
                         [('2', '70', 'Вопрос 2'), ('3', '71', 'Вопрос 3')])
        self.assertIn('один', contexts[0]['text'])
        self.assertIn('два', contexts[1]['text'])

    async def test_video_note_outbox_is_at_most_once_and_rollback_does_not_block(self):
        owner = {**profile(), 'profileId': 'profile', 'role': 'creator', 'generation': 0}
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        resolver._account = AsyncMock(return_value=owner)
        resolver.authorize_delivery = lambda *args: None
        key = resolver.ledger.owner(owner)
        payload = {'chat_id': '123', 'metadata': {}, 'kind': 'single', 'fallback': False,
                   'items': [{'artifact': {'artifact_id': 'sample'}, 'caption': '', 'presentation': 'video_note'}]}
        ident = delivery_id('queued-video')
        body = {'profile': owner, 'generation': 0, 'action': 'send_file_set', 'payload': payload,
                'operatorAssignmentId': 'video-note:' + ident, 'videoNoteDelivery': True}
        outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply, retry_unknown=True)
        outbox.enqueue(ident, key, body)
        async def send_once(*args, before_send, before_retry, require_reply):
            self.assertFalse(require_reply)
            await before_send()
            raise TimeoutError('Telegram outcome unknown')
        resolver._deliver_route = AsyncMock(side_effect=send_once)
        await outbox.flush_owner(key)
        self.assertEqual(outbox.result(ident)['error_kind'], 'delivery_unknown')
        await outbox.flush_owner(key)
        resolver._deliver_route.assert_awaited_once()

        # Old ingress does not recognise videoNoteDelivery and rejects the unknown
        # presentation before sending. Its existing assignment branch must advance.
        old_id, next_id = delivery_id('rollback-video'), delivery_id('ordinary-after-rollback')
        old_body = {**body, 'operatorAssignmentId': 'video-note:' + old_id}
        async def old_delivery(saved, **kwargs):
            if 'operatorAssignmentId' in saved:
                raise ValueError('Unknown presentation')
            return {'success': True, 'message_id': '57'}
        old_outbox = ReplyOutbox(resolver.ledger.db, old_delivery, retry_unknown=True)
        old_outbox.enqueue(old_id, key, old_body)
        old_outbox.enqueue(next_id, key, {'action': 'send'})
        await old_outbox.flush_owner(key)
        self.assertEqual(old_outbox.result(old_id)['error_kind'], 'preparation_failed')
        self.assertTrue(old_outbox.result(next_id)['success'])

    async def test_login_reply_is_suppressed_after_restart_without_a_fake_delivery(self):
        owner = {**profile(), 'profileId': 'profile', 'role': 'creator', 'generation': 0}
        route = ('123', '77')
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        resolver.ledger.admit(owner, route, {'thread_id': '77'}, '55')
        message = {'message_id': 55, 'text': 'пришли код', 'message_thread_id': 77,
                   'is_topic_message': True, 'chat': {'id': 123, 'type': 'private'}}
        source = {'chat': '123', 'actor_id': '123', 'chat_generation': 0, 'state': 'accepted',
                  'auth_author': '123', 'auth_role': 'creator', 'auth_generation': 0,
                  'payload': json.dumps({'message': message})}
        resolver.mirror = NS(inbox=NS(delivery_source=lambda *args: source))
        deliver = resolver._deliver_route = AsyncMock(return_value={'success': True, 'message_id': '56'})
        resolver._account = AsyncMock(return_value=owner)
        resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply)
        warning = '⚠️ Не удалось получить ответ. Попробуйте ещё раз или переформулируйте сообщение.'
        payload = {'chat_id': '123', 'content': warning, 'reply_to': '55', 'metadata': {'thread_id': '77'}}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'sent': True})) as broker:
            result = await resolver.durable_reply(owner, 'owner', 'send', payload,
                delivery_id('login-output'), delivery_id('login-input'))
        self.assertEqual(result, {'success': False, 'retryable': False, 'error_kind': 'login_reply_suppressed'})
        self.assertEqual(resolver.reply_outbox.result(delivery_id('login-output')), result)
        self.assertEqual(broker.await_args.args[0], 'ingress.login-receipt')
        deliver.assert_not_awaited()
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'sent': True})) as broker:
            result = await resolver.durable_reply(owner, 'owner', 'send', {**payload, 'content': 'Не удалось проверить X'},
                delivery_id('real-error'), delivery_id('login-input'))
        self.assertEqual(result, {'success': True, 'message_id': '56'})
        broker.assert_not_awaited()
        deliver.reset_mock()
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'sent': False})):
            result = await resolver.durable_reply(owner, 'owner', 'send', payload,
                delivery_id('normal-output'), delivery_id('normal-input'))
        self.assertEqual(result, {'success': True, 'message_id': '56'})
        deliver.assert_awaited_once()

    async def test_queued_warning_rechecks_login_receipt_before_retry(self):
        owner = {**profile(), 'profileId': 'profile', 'role': 'creator', 'generation': 0}
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        resolver.ledger.admit(owner, ('123', '77'), {'thread_id': '77'}, '55')
        source = {'chat': '123', 'actor_id': '123', 'chat_generation': 0, 'state': 'accepted',
                  'auth_author': '123', 'auth_role': 'creator', 'auth_generation': 0,
                  'payload': json.dumps({'message': {'message_id': 55, 'text': 'пришли код',
                    'message_thread_id': 77, 'is_topic_message': True, 'chat': {'id': 123, 'type': 'private'}}})}
        resolver.mirror = NS(inbox=NS(delivery_source=lambda *args: source))
        resolver._account = AsyncMock(return_value=owner)
        resolver._deliver_route = AsyncMock(return_value={'success': False, 'retryable': True})
        resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply)
        ident = delivery_id('pending-warning')
        payload = {'chat_id': '123', 'content': '⚠️ Не удалось получить ответ. Попробуйте ещё раз или переформулируйте сообщение.',
                   'reply_to': '55', 'metadata': {'thread_id': '77'}}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'sent': False})):
            await resolver.durable_reply(owner, 'owner', 'send', payload, ident, delivery_id('pending-input'))
        self.assertEqual(resolver._deliver_route.await_count, 1)
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'sent': True})):
            await resolver.reply_outbox.flush()
        self.assertEqual(resolver._deliver_route.await_count, 1)
        self.assertEqual(resolver.reply_outbox.result(ident)['error_kind'], 'login_reply_suppressed')

    async def test_unknown_login_receipt_does_not_claim_code_was_not_sent(self):
        owner = {**profile(), 'profileId': 'profile', 'role': 'creator', 'generation': 0}
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        resolver.ledger.admit(owner, ('123', ''), {}, '55')
        resolver._account = AsyncMock(return_value=owner)
        resolver._deliver_route = AsyncMock(return_value={'success': True, 'message_id': '56'})
        body = {'profile': owner, 'generation': 0, 'action': 'send', 'loginDeliveryId': 'a' * 64,
                'payload': {'chat_id': '123', 'metadata': {}, 'reply_to': '55',
                    'content': '⚠️ Не удалось получить ответ. Попробуйте ещё раз или переформулируйте сообщение.'}}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'sent': False, 'unknown': True})):
            await resolver._deliver_saved_reply(body)
        self.assertIn('Не удалось подтвердить отправку кода', resolver._deliver_route.await_args.args[2]['content'])

    async def test_queued_media_warning_keeps_input_binding_after_turn_is_lost(self):
        from identity.scope import request_scope
        owner = {**profile(), 'profileId': 'profile', 'role': 'creator', 'generation': 0}
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        resolver.ledger.admit(owner, ('123', '77'), {'thread_id': '77'}, '55')
        source_id, output_id = delivery_id('media-input'), delivery_id('media-output')
        source = {'chat': '123', 'actor_id': '123', 'chat_generation': 0, 'state': 'accepted',
                  'auth_author': '123', 'auth_role': 'creator', 'auth_generation': 0,
                  'payload': json.dumps({'message': {'message_id': 55, 'caption': 'код', 'document': {},
                    'message_thread_id': 77, 'is_topic_message': True, 'chat': {'id': 123, 'type': 'private'}}})}
        resolver.mirror = NS(inbox=NS(delivery_source=lambda *args: source))
        resolver._account = AsyncMock(return_value=owner)
        resolver.deliver = AsyncMock(return_value={'success': False, 'retryable': True})
        resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply)
        resolver.turns[101] = {'id': 'turn', 'route': ('123', '77'), 'inputId': 'a' * 64,
                               'delivery': {'delivery_id': source_id}}
        payload = {'chat_id': '123', 'content': '⚠️ Не удалось получить ответ. Попробуйте ещё раз или переформулируйте сообщение.',
                   'reply_to': '55', 'metadata': {'thread_id': '77'}}
        token = request_scope.set('turn')
        try:
            with patch.object(runtime, 'broker_call', AsyncMock(return_value={'sent': False, 'unknown': False})):
                await resolver.durable_reply(owner, 'owner', 'send', payload, output_id, source_id)
        finally:
            request_scope.reset(token)
        resolver.turns.clear()
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'sent': True, 'unknown': False})):
            result = await resolver.durable_reply(owner, 'owner', 'send', payload, output_id, source_id)
        self.assertEqual(result['error_kind'], 'login_reply_suppressed')
        self.assertEqual(resolver.deliver.await_count, 1)

    async def test_restored_profile_reply_uses_canonical_owner_and_reaches_transport(self):
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        registered = {**profile(), 'profileId': 'profile', 'status': 'active'}
        async def auth(method, params, timeout=35):
            if method == 'authorize':
                return {'userId': 'owner', 'profileId': 'profile', 'role': 'user', 'generation': 0}
            self.assertEqual(method, 'identity.resolve')
            return {'user': {'id': 'owner', 'profileId': 'profile', 'telegramId': '123', 'status': 'active'}}
        broker = Broker({'ingressUid': 995}, NS(call=auth))
        async def broker_rpc(method, params):
            return await broker.call(995, method, params)
        with patch.object(broker, 'profiles', return_value={101: registered}):
            restored = (await broker.call(995, 'ingress.profiles', {}))['profiles'][0]
            self.assertNotIn('authorTelegramId', restored)
            active = await broker.call(995, 'identity.resolve', {'telegramId': '123'})
        self.assertEqual(active['authorTelegramId'], '123')
        route = ('123', '77')
        resolver.ledger.admit(restored, route, {'thread_id': '77'}, '55')
        resolver._deliver_route = AsyncMock(return_value={'success': True, 'message_id': '56'})
        outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply)
        ident = delivery_id('restored-reply')
        body = {'profile': restored, 'action': 'send', 'generation': 0,
                'payload': {'chat_id': '123', 'content': 'Ответ', 'metadata': {'thread_id': '77'}}}
        outbox.enqueue(ident, RouteLedger.owner(restored), body)
        with patch.object(broker, 'profiles', return_value={101: registered}), \
                patch.object(runtime, 'broker_call', broker_rpc):
            await outbox.flush()
        self.assertEqual(outbox.result(ident), {'success': True, 'message_id': '56'})
        resolver._deliver_route.assert_awaited_once()

    async def test_saved_avatar_keeps_original_input_if_another_turn_is_active(self):
        from identity.scope import request_scope
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        owner = profile()
        route = ('123', '77')
        resolver.ledger.admit(owner, route, {'thread_id': '77'}, '55')
        resolver.turns[owner['uid']] = {'route': route, 'id': 'turn', 'messageId': '58'}
        resolver._account = AsyncMock(return_value=owner)
        resolver._deliver_route = AsyncMock(return_value={'success': True, 'message_id': '59'})
        resolver.deliver = AsyncMock()
        body = {'profile': owner, 'action': 'send_file_set', 'generation': 0, 'inputMessageId': '55',
                'payload': {'chat_id': '123', 'metadata': {'thread_id': '77'}}}
        token = request_scope.set('turn')
        try:
            result = await resolver._deliver_saved_reply(body)
        finally:
            request_scope.reset(token)
        self.assertTrue(result['success'])
        resolver.deliver.assert_not_called()
        self.assertEqual(resolver._deliver_route.await_args.args[4]['_brai_input_message_id'], '55')

    async def test_startup_hold_defers_durable_recovery(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        resolver.release_gate = NS(operation='release-123')
        resolver.mirror = NS(restartable=True, pump=AsyncMock())
        resolver.reply_outbox = NS(flush=AsyncMock())
        peer = NS(call=AsyncMock())
        async def tick(delay):
            if resolver.release_gate.operation is None:
                raise asyncio.CancelledError
            resolver.mirror.pump.assert_not_awaited()
            resolver.reply_outbox.flush.assert_not_awaited()
            self.assertEqual([c.args[0] for c in peer.call.await_args_list], ['health'])
            resolver.release_gate.operation = None
        with patch.dict(runtime.os.environ, {'BRAI_IDENTITY_RELEASE_HOLD_OPERATION': 'release-123'}), \
                patch.object(runtime, 'broker_call', AsyncMock(return_value={'profiles': [profile()]})), \
                patch.object(resolver, '_bridge', return_value=NS(connect=AsyncMock(return_value=peer))), \
                patch.object(runtime.asyncio, 'sleep', tick):
            with self.assertRaises(asyncio.CancelledError):
                await resolver._supervise()
        resolver.mirror.pump.assert_awaited_once()
        resolver.reply_outbox.flush.assert_awaited_once()
        self.assertEqual([c.args[0] for c in peer.call.await_args_list], ['health', 'health', 'outbox.flush'])

    async def test_decision_observer_requires_dev_and_advertised_creator_profile(self):
        for instance, flags, expected in (
                ('dev', {}, False), ('release', {'developmentDecisions':True}, False),
                ('dev', {'developmentDecisions':True}, True)):
            with self.subTest(instance=instance, flags=flags):
                resolver = runtime.Resolver(NS())
                self.addAsyncCleanup(resolver.close)
                observe = AsyncMock()
                stop_after_one_poll = AsyncMock(side_effect=asyncio.CancelledError)
                response = {'profiles':[{**profile(), **flags}]}
                with patch.dict(runtime.os.environ, {'BRAI_IDENTITY_INSTANCE':instance}), \
                        patch.object(runtime, 'broker_call', AsyncMock(return_value=response)), \
                        patch.object(resolver, '_bridge', return_value=NS(connect=AsyncMock())), \
                        patch.object(resolver, '_development_notices', observe), \
                        patch.object(runtime.asyncio, 'sleep', stop_after_one_poll):
                    with self.assertRaises(asyncio.CancelledError):
                        await resolver._supervise()
                self.assertEqual(observe.await_count, int(expected))

    async def test_supervisor_accepts_and_sends_reply_in_second_accounts_topic(self):
        resolver = runtime.Resolver(NS(send=AsyncMock(return_value={'success': True, 'message_id': '56'})))
        self.addAsyncCleanup(resolver.close)
        registered = {**profile(), 'profileId': 'profile', 'role': 'user', 'generation': 0}
        active = {**registered, 'authorTelegramId': '123', 'telegramId': '456'}
        bridge = resolver._bridge(registered)
        incoming = event()
        incoming.source = NS(chat_id='456', user_id='456', thread_id='77', chat_type='dm')
        incoming.media_urls = []
        incoming._brai_identity_inputs = []
        payload = {'chat_id': '456', 'content': 'Ответ', 'reply_to': '55',
                   'metadata': {'thread_id': '77'}}
        async def broker(method, params):
            if method == 'identity.resolve':
                self.assertEqual(params['telegramId'], '456')
                return active
            if method == 'ingress.admit':
                self.assertEqual(params['telegramId'], '456')
            return {}
        with patch.object(runtime, 'broker_call', broker):
            self.assertIs(await resolver(incoming.source), bridge)
            prepared = await bridge.prepare_event(incoming)
            response = await bridge.send('send', payload, scope_id=prepared['delivery_scope'])
        self.assertEqual(bridge.worker_telegram_id, '123')
        self.assertEqual(response, {'success': True, 'message_id': '56'})
        self.assertTrue(resolver.ledger.owns(registered, ('456', '77'), '55', outgoing=False))
        self.assertTrue(resolver.ledger.owns(registered, ('456', '77'), '56', outgoing=True))
        self.assertFalse(resolver.ledger.owns(registered, ('123', '77'), '56'))
        self.assertEqual(resolver.adapter.send.await_args.kwargs['chat_id'], '456')

    async def test_saved_second_account_reply_recovers_legacy_admission(self):
        for denied in (None, 'unlinked', 'other_message', 'other_generation'):
            with self.subTest(denied=denied):
                resolver = runtime.Resolver(NS(send=AsyncMock(return_value={'success': True, 'message_id': '56'})))
                self.addAsyncCleanup(resolver.close)
                registered = {**profile(), 'profileId': 'profile', 'role': 'user', 'generation': 0}
                active = {**registered, 'authorTelegramId': '123', 'telegramId': '456'}
                legacy = {**registered, 'telegramId': '456'}
                route = ('456', '77')
                source = {'chat': '456', 'actor_id': '456', 'chat_generation': 0, 'state': 'accepted',
                          'auth_author': '123', 'auth_role': 'user', 'auth_generation': 0,
                          'payload': json.dumps({'message': {'message_thread_id': 77, 'is_topic_message': True, 'message_id': 55}})}
                resolver.ledger.admit(legacy, route, {'thread_id': '77'}, '55')
                resolver.ledger.record(legacy, route, '57', outgoing=False)
                resolver.ledger.record(legacy, route, '58', outgoing=True)
                resolver.mirror = NS(restartable=True, accepted=AsyncMock(),
                                     inbox=NS(delivery_source=lambda *args: source))
                resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply)
                bridge = resolver._bridge(registered)
                target = '57' if denied == 'other_message' else '55'
                payload = {'chat_id': '456', 'content': 'Ответ', 'reply_to': target, 'metadata': {'thread_id': '77'}}
                ident = delivery_id('stored-reply')
                kwargs = {'scope_id': 'finished-turn', 'delivery_id': ident,
                          'input_delivery_id': delivery_id('stored-input')}
                async def broker(method, params):
                    self.assertEqual((method, params), ('identity.resolve', {'telegramId': '456'}))
                    if denied == 'unlinked':
                        raise PermissionError('Account unlinked')
                    return {**active, 'generation': 1} if denied == 'other_generation' else active
                with patch.object(runtime, 'broker_call', broker):
                    if denied is None:
                        sent = await bridge.send('send', payload, **kwargs)
                        resolver._bridge(active)
                        resolver.ledger.admit(registered, route, {'thread_id': '77', 'new_anchor': '57'}, '59')
                        repeated = await bridge.send('send', payload, **kwargs)
                        with self.assertRaisesRegex(ValueError, 'OUTBOX_ID_CONFLICT'):
                            await bridge.send('send', {**payload, 'content': 'Другой ответ'}, **kwargs)
                        self.assertEqual(sent, {'success': True, 'message_id': '56'})
                        self.assertEqual(repeated, sent)
                        resolver.adapter.send.assert_awaited_once()
                        self.assertTrue(resolver.ledger.owns(registered, route, '55', outgoing=False))
                    else:
                        with self.assertRaises(PermissionError):
                            await bridge.send('send', payload, **kwargs)
                        resolver.adapter.send.assert_not_awaited()
                        self.assertIsNone(resolver.reply_outbox.result(ident))
                        self.assertIsNone(resolver.ledger.metadata(registered, route))
                self.assertFalse(resolver.ledger.owns(registered, route, '57'))
                self.assertFalse(resolver.ledger.owns(registered, route, '58'))

    async def test_durable_reply_checks_input_even_with_existing_canonical_route(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        primary = {**profile(), 'profileId': 'profile', 'role': 'user', 'generation': 2}
        route = ('456', '77')
        source_id = delivery_id('active-input')
        source = {'chat': '456', 'actor_id': '456', 'chat_generation': 0,
                  'state': 'handing_off', 'auth_author': '123', 'auth_role': 'user', 'auth_generation': 2,
                  'payload': json.dumps({'message': {'message_thread_id': 77, 'is_topic_message': True, 'message_id': 55}})}
        resolver.ledger.admit(primary, route, {'thread_id': '77'}, '55')
        resolver.mirror = NS(restartable=True, accepted=AsyncMock(),
                             inbox=NS(delivery_source=lambda *args: source))
        deliver = AsyncMock(return_value={'success': True, 'message_id': '56'})
        resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, deliver)
        bridge = resolver._bridge(primary)
        resolver.turns[primary['uid']] = {'id': 'active-turn', 'route': route,
                                         'delivery': {'delivery_id': source_id}}
        payload = {'chat_id': '456', 'content': 'Ответ', 'metadata': {'thread_id': '77'}}
        options = {'delivery_id': delivery_id('outbound'), 'input_delivery_id': source_id}
        pending = await bridge.send('send', payload, scope_id='stale-turn', **options)
        self.assertEqual(pending, {'success': False, 'retryable': True, 'error': 'Waiting for input acceptance'})
        deliver.assert_not_awaited()
        self.assertIsNone(resolver.reply_outbox.result(options['delivery_id']))
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'suppressFinal': False})):
            result = await bridge.send('send', payload, scope_id='active-turn', **options)
        self.assertEqual(result, {'success': True, 'message_id': '56'})
        for state, generation in (('handled', 2), ('accepted', 1)):
            with self.subTest(state=state, generation=generation):
                source.update(state=state, auth_generation=generation)
                options['delivery_id'] = delivery_id([state, generation])
                with self.assertRaises(PermissionError):
                    await bridge.send('send', payload, scope_id='active-turn', **options)
                self.assertIsNone(resolver.reply_outbox.result(options['delivery_id']))
        deliver.assert_awaited_once()

    async def test_saved_reply_rejects_changed_owner_role_and_generation(self):
        restored = {**profile(), 'profileId': 'profile', 'role': 'user', 'generation': 0}
        for change in ({'uid': 202}, {'userId': 'foreign'}, {'profileId': 'foreign'},
                       {'authorTelegramId': '456'}, {'role': 'guest'}, {'generation': 1}):
            with self.subTest(change=change):
                resolver = runtime.Resolver(NS())
                self.addCleanup(resolver.ledger.close)
                resolver._deliver_route = AsyncMock()
                body = {'profile': restored, 'action': 'send', 'generation': 0,
                        'payload': {'chat_id': '123', 'metadata': {}}}
                active = {**restored, 'authorTelegramId': '123', **change}
                with patch.object(runtime, 'broker_call', AsyncMock(return_value=active)):
                    with self.assertRaises(PermissionError):
                        await resolver._deliver_saved_reply(body)
                resolver._deliver_route.assert_not_awaited()

    async def test_saved_group_reply_uses_bound_actor_and_original_message_after_restart(self):
        actor = {**profile(), 'profileId': 'profile', 'role': 'user', 'generation': 1,
                 'telegramId': '456', 'authorTelegramId': '123'}
        adapter = NS(send=AsyncMock(return_value={'success': True, 'message_id': '81'}))
        resolver = runtime.Resolver(adapter)
        self.addCleanup(resolver.ledger.close)
        resolver.mirror = NS(inbox=NS(delivery_source=lambda *args: {
            'chat': '-10012', 'actor_id': '456', 'chat_generation': 0, 'state': 'accepted',
            'auth_author': '123', 'auth_role': 'user', 'auth_generation': 1,
            'payload': json.dumps({'message': {'message_id': 70, 'message_thread_id': 77,
                'chat': {'id': -10012, 'type': 'supergroup', 'is_forum': True}}})}))
        # Native debounce started with a newer update before replay merged the retained input.
        resolver.ledger.admit(actor, ('-10012', '77'), {'thread_id': '77'}, '71')
        resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply)
        broker = AsyncMock(return_value=actor)
        with patch.object(runtime, 'broker_call', broker):
            result = await resolver.durable_reply({**actor, 'telegramId': '123'}, 'owner', 'send',
                {'chat_id': '-10012', 'content': 'Готово', 'metadata': {'thread_id': '77'}},
                delivery_id('group-reply'), delivery_id('group-input'))
        self.assertTrue(result['success'])
        broker.assert_awaited_once_with('identity.resolve', {'telegramId': '456'})
        adapter.send.assert_awaited_once_with(chat_id='-10012', content='Готово', reply_to='70',
                                              metadata={'thread_id': '77'})
        downgraded = {**actor, 'generation': 2}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value=downgraded)):
            result = await resolver.durable_reply(downgraded, 'owner', 'send',
                {'chat_id': '-10012', 'content': 'Несвоевременный ответ', 'metadata': {'thread_id': '77'}},
                delivery_id('changed-group-reply'), delivery_id('group-input'))
        self.assertFalse(result['success'])
        self.assertEqual(adapter.send.await_count, 1)

    async def test_legacy_group_outbox_keeps_anchor_and_receipt_after_route_metadata_changes(self):
        actor = {**profile(), 'profileId': 'profile', 'role': 'user', 'generation': 1,
                 'telegramId': '456', 'authorTelegramId': '123'}
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        route = ('-10012', '77')
        resolver.ledger.admit(actor, route, {'thread_id': '77', 'route_version': 2}, '71')
        resolver.ledger.record(actor, route, '70', outgoing=False)
        resolver.mirror = NS(inbox=NS(delivery_source=lambda *args: {
            'chat': route[0], 'actor_id': '456', 'chat_generation': 0, 'state': 'accepted',
            'auth_author': '123', 'auth_role': 'user', 'auth_generation': 1,
            'batch_first_message_id': 70,
            'payload': json.dumps({'message': {'message_id': 71, 'message_thread_id': 77,
                'chat': {'id': -10012, 'type': 'supergroup', 'is_forum': True}}})}))
        receipt = {'success': True, 'message_id': '81'}
        resolver._deliver_route = AsyncMock(return_value=receipt)
        resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply)
        ident = delivery_id('legacy-group-reply')
        source = delivery_id('group-input')
        payload = {'chat_id': route[0], 'content': 'Готово', 'reply_to': '71',
                   'metadata': {'thread_id': '77'}}
        saved_payload = {**payload, 'reply_to': '70',
                         'metadata': {'thread_id': '77', 'route_version': 1}}
        saved = {'profile': actor, 'action': 'send', 'payload': saved_payload, 'generation': 0}
        resolver.reply_outbox.enqueue(ident, resolver.ledger.owner(actor), saved)
        with patch.object(runtime, 'broker_call', AsyncMock(return_value=actor)):
            self.assertEqual(await resolver.durable_reply(actor, 'owner', 'send', payload, ident, source), receipt)
            self.assertEqual(await resolver.durable_reply(actor, 'owner', 'send', payload, ident, source), receipt)
            with self.assertRaisesRegex(ValueError, 'OUTBOX_ID_CONFLICT'):
                await resolver.durable_reply(actor, 'owner', 'send',
                    {**payload, 'content': 'Другой текст'}, ident, source)
        resolver._deliver_route.assert_awaited_once()
        self.assertEqual(resolver._deliver_route.await_args.args[2], saved_payload)

    async def test_supervisor_bridge_saves_explicit_author_before_first_send(self):
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        restored = {**profile(), 'profileId': 'profile', 'role': 'user', 'generation': 0}
        active = {**restored, 'authorTelegramId': '123'}
        resolver.mirror = NS(restartable=True, accepted=AsyncMock(), inbox=NS(
            delivery_source=lambda *args: {'chat': '123', 'actor_id': '123', 'chat_generation': 0,
                'state': 'accepted', 'auth_author': '123', 'auth_role': 'user', 'auth_generation': 0,
                'payload': json.dumps({'message': {'message_thread_id': 77, 'is_topic_message': True}})}))
        resolver.ledger.admit(restored, ('123', '77'), {'thread_id': '77'}, '55')
        resolver._deliver_route = AsyncMock(return_value={'success': True, 'message_id': '56'})
        resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply)
        bridge = resolver._bridge(restored)
        ident = delivery_id('supervisor-reply')
        with patch.object(runtime, 'broker_call', AsyncMock(return_value=active)):
            result = await bridge.durable_delivery('owner', 'send', {
                'chat_id': '123', 'content': 'Ответ', 'metadata': {'thread_id': '77'}}, ident, delivery_id('input'))
        self.assertEqual(result, {'success': True, 'message_id': '56'})
        body = json.loads(resolver.ledger.db.execute('SELECT body FROM reply_outbox WHERE id=?', (ident,)).fetchone()[0])
        self.assertEqual(body['profile']['authorTelegramId'], '123')
        self.assertNotIn('authorTelegramId', restored)

        progress_id = delivery_id('supervisor-progress')
        with patch.object(runtime, 'broker_call', AsyncMock(return_value=active)):
            await bridge.durable_delivery('owner', 'send', {
                'chat_id': '123', 'content': 'Проверяю документы',
                'metadata': {'thread_id': '77', '_interim_send': True, '_brai_progress': True}},
                progress_id, delivery_id('input'))
        body = json.loads(resolver.ledger.db.execute(
            'SELECT body FROM reply_outbox WHERE id=?', (progress_id,)).fetchone()[0])
        self.assertEqual(body['payload']['metadata'],
                         {'thread_id': '77', '_interim_send': True, '_brai_progress': True})




    async def test_saved_reply_pause_blocks_transport(self):
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        restored = {**profile(), 'profileId': 'profile', 'role': 'user', 'generation': 0}
        resolver.journal = NS(chat_state=lambda *args: {'paused': True, 'generation': 0})
        resolver._deliver_route = AsyncMock()
        body = {'profile': restored, 'action': 'send', 'generation': 0,
                'payload': {'chat_id': '123', 'metadata': {}}}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={**restored, 'authorTelegramId': '123'})):
            with self.assertRaises(PermissionError):
                await resolver._deliver_saved_reply(body)
        resolver._deliver_route.assert_not_awaited()

    async def test_operator_retry_preserves_bytes_checks_receipt_and_never_reopens_sent(self):
        resolver = runtime.Resolver(NS())
        self.addCleanup(resolver.ledger.close)
        deliver = AsyncMock(return_value={'success': True, 'message_id': '56'})
        outbox = ReplyOutbox(resolver.ledger.db, deliver)
        ident, owner = delivery_id('operator-retry'), RouteLedger.owner(profile())
        body = {'action': 'send', 'payload': {'content': 'Сохранённый ответ'}}
        outbox.enqueue(ident, owner, body)
        receipt = {'success': False, 'retryable': False, 'error': 'Delivery forbidden'}
        resolver.ledger.db.execute("UPDATE reply_outbox SET state='blocked',receipt=?", (json.dumps(receipt),))
        for wrong_owner, wrong_body, wrong_receipt in [
                ('foreign', body, receipt), (owner, {'changed': True}, receipt), (owner, body, {})]:
            with self.assertRaises(ValueError):
                outbox.retry_blocked(ident, wrong_owner, wrong_body, wrong_receipt)
        self.assertTrue(outbox.retry_blocked(ident, owner, body, receipt))
        self.assertFalse(outbox.retry_blocked(ident, owner, body, receipt))
        await outbox.flush()
        self.assertFalse(outbox.retry_blocked(ident, owner, body, receipt))
        self.assertEqual(outbox.result(ident), {'success': True, 'message_id': '56'})
        deliver.assert_awaited_once_with(body)

    async def test_delayed_batch_cannot_cross_auth_generation_change(self):
        resolver=runtime.Resolver.__new__(runtime.Resolver)
        resolver.mirror=NS(block_event=AsyncMock())
        binding=(101,'profile','owner','123','123','user',1)
        incoming=NS(_brai_release_binding=binding)
        changed={'uid':101,'profileId':'profile','userId':'owner','telegramId':'123',
                 'authorTelegramId':'123','role':'user','generation':2}
        with patch.object(runtime,'broker_call',AsyncMock(return_value={'state':'known','profile':changed})):
            with self.assertRaises(PermissionError):
                await resolver.validate_event_binding(incoming)
        resolver.mirror.block_event.assert_awaited_once_with(incoming)

    async def test_registered_private_user_is_admitted(self):
        update = NS(effective_message=NS(sender_chat=None, business_connection_id=None),
                    effective_user=NS(id=123, is_bot=False), effective_chat=NS(id=123, type='private'))
        with patch.object(runtime, 'broker_call', AsyncMock(return_value=known_sender())) as broker:
            self.assertTrue(await runtime.admit_update(update, NS()))
        broker.assert_awaited_once_with('ingress.resolve-known', {'telegramId': '123'})

    async def test_unknown_sender_status_never_starts_registration(self):
        for result in (ConnectionError('offline'), PermissionError('Profile unavailable'), TimeoutError(),
                       None, {}, {'state': 'known', 'profile': {}}, {'state': 'unregistered', 'profile': {}},
                       {'state': 'unregistered', 'welcomePending': 1}, {'state': 'unavailable'}):
            for text in ('hello', '/start invite_abcdefghijklmnop'):
                with self.subTest(result=result, text=text):
                    update = NS(effective_user=NS(id=123), effective_chat=NS(id=123, type='private'),
                                effective_message=NS(text=text, message_thread_id=73))
                    adapter = NS(send=AsyncMock(return_value={'success': True}))
                    with patch.dict(runtime._notices, {}, clear=True), \
                            patch.object(runtime, 'broker_call', AsyncMock(side_effect=[result])) as broker, \
                            patch.object(runtime, 'dispatch_welcome', AsyncMock()) as welcome:
                        self.assertFalse(await runtime.admit_update(update, adapter))
                    broker.assert_awaited_once_with('ingress.resolve-known', {'telegramId': '123'})
                    welcome.assert_not_awaited()
                    adapter.send.assert_awaited_once_with('123', 'Не удалось проверить доступ. Попробуйте позже.',
                                                         metadata={'message_thread_id': 73})

    async def test_forbidden_or_unconfirmed_group_does_not_announce_membership(self):
        for chat, result in [(NS(type='private', id=123), {'state': 'forbidden'}),
                             (NS(type='group', id=-10), ConnectionError()),
                             (NS(type='group', id=-10), {'state': 'unregistered'})]:
            with self.subTest(chat=chat, result=result):
                update = NS(effective_user=NS(id=123), effective_chat=chat, effective_message=NS(text='hello'))
                adapter = NS(send=AsyncMock())
                with patch.object(runtime, 'broker_call', AsyncMock(side_effect=[result])) as broker, \
                        patch.object(runtime, 'dispatch_welcome', AsyncMock()) as welcome:
                    self.assertFalse(await runtime.admit_update(update, adapter))
                broker.assert_awaited_once()
                welcome.assert_not_awaited()
                adapter.send.assert_not_awaited()

    async def test_pending_guest_without_snapshot_cannot_activate_invitation(self):
        update = NS(effective_user=NS(id=123), effective_chat=NS(id=123, type='private'),
                    effective_message=NS(text='/start invite_abcdefghijklmnop'))
        adapter = NS(send=AsyncMock(return_value={'success': True}))
        pending = {'state': 'unregistered', 'welcomePending': True}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value=pending)) as broker, \
                patch.object(runtime, 'welcome_enabled', return_value=True), \
                patch.object(runtime, 'dispatch_welcome', AsyncMock(side_effect=ConnectionError())) as welcome:
            self.assertFalse(await runtime.admit_update(update, adapter))
        broker.assert_awaited_once()
        welcome.assert_awaited_once_with(update, adapter, runtime._control_reply, pending_guest=True)
        adapter.send.assert_awaited_once()

    async def test_preack_binding_change_is_blocked_before_any_command(self):
        from unittest.mock import Mock
        before=known_sender()['profile']
        after={**before,'uid':202,'profileId':'p2'}
        snapshot={'state':'known','profile':before}
        blocked=Mock()
        mirror=NS(snapshot=lambda key:snapshot,inbox=NS(markblocked=blocked))
        adapter=NS(_bot=NS(id=123))
        resolver=NS(mirror=mirror)
        update=NS(update_id=7,effective_message=NS(sender_chat=None,business_connection_id=None,text='/start link_' + 'a' * 43),
                  effective_user=NS(id=123,is_bot=False),effective_chat=NS(id=123,type='private'))
        with patch.dict(runtime._resolvers,{id(adapter):resolver}), \
                patch.object(runtime,'broker_call',AsyncMock(return_value={'state':'known','profile':after})) as broker, \
                patch.object(runtime,'_notice',AsyncMock()):
            self.assertFalse(await runtime.admit_update(update,adapter))
        broker.assert_awaited_once_with('ingress.resolve-known',{'telegramId':'123'},timeout=None)
        blocked.assert_called_once_with(before,123,7)
        self.assertEqual(snapshot['state'],'binding_changed')

    async def test_unregistered_snapshot_cannot_turn_into_registered_dispatch(self):
        snapshot={'state':'unregistered'}
        mirror=NS(snapshot=lambda key:snapshot)
        adapter=NS(_bot=NS(id=123));resolver=NS(mirror=mirror)
        update=NS(update_id=8,effective_message=NS(sender_chat=None,business_connection_id=None,text='hello'),
                  effective_user=NS(id=123,is_bot=False),effective_chat=NS(id=123,type='private'))
        with patch.dict(runtime._resolvers,{id(adapter):resolver}), \
                patch.object(runtime,'broker_call',AsyncMock(return_value=known_sender())) as broker, \
                patch.object(runtime,'_notice',AsyncMock()):
            self.assertFalse(await runtime.admit_update(update,adapter))
        broker.assert_awaited_once_with('ingress.resolve-known',{'telegramId':'123'},timeout=None)
        self.assertEqual(snapshot['state'],'binding_changed')

    async def test_invalid_routes_and_group_commands_are_ignored_before_broker_or_notice(self):
        for chat_type, chat_id in [('group', -10), ('supergroup', -100), ('channel', -100),
                                   ('private', 456), (None, 123)]:
            for text in ['hello', '/start invite_abcdefghijklmnop', '/link', '/unlink', '/start link_' + 'a' * 43]:
                if chat_type in ('group', 'supergroup') and text == 'hello':
                    continue
                with self.subTest(chat_type=chat_type, text=text):
                    update = NS(effective_message=NS(sender_chat=None, business_connection_id=None, text=text),
                                effective_user=NS(id=123, is_bot=False),
                                effective_chat=NS(id=chat_id, type=chat_type))
                    adapter = NS(send=AsyncMock(return_value={'success': True}))
                    with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
                        self.assertFalse(await runtime.admit_update(update, adapter))
                    broker.assert_not_awaited()
                    adapter.send.assert_not_awaited()

    async def test_only_standalone_waits_make_the_reply_optional(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        sequence = (
            ('Внеси два протокола в таблицу', None, True),
            ('Таблица', 'xlsx', True),
            ('Это таблица жди', None, False),
            ('Сейчас будет два протокола', None, False),
            ('Сейчас будут ещё два протокола.', None, False),
            ('Я пришлю ещё файл', None, False),
            ('Подожди, пожалуйста.\nСейчас отправлю еще один файл.', None, False),
            ('Жди, но сначала проверь сумму', None, True),
            ('Сейчас будет два протокола?', None, True),
            ('Жди\nПроверь итог', None, True),
            ('Жди', 'docx', True),
            ('Второй протокол', 'docx', True),
        )

        async def broker(method, payload, **_):
            return {'paths': ['/isolated/' + Path(path).name for path in payload['paths']]} if method == 'ingress.prepare' else {}

        with patch.object(runtime, 'broker_call', side_effect=broker):
            for index, (body, filetype, expected) in enumerate(sequence, 100):
                with self.subTest(body=body, filetype=filetype):
                    path = f'/ingress/{index}.{filetype}' if filetype else None
                    incoming = NS(source=NS(chat_id='123', thread_id='77', chat_type='dm'),
                                  text=body, message_id=str(index), message_type='document' if filetype else 'text',
                                  reply_expected=True, media_urls=[path] if path else [],
                                  _brai_identity_inputs=[{'path': path, 'itemId': str(index)}] if path else [])
                    data = await resolver.prepare(profile(), incoming)
                    self.assertEqual(data['reply_expected'], expected)
                    self.assertEqual(data['text'], body)
                    if filetype:
                        self.assertEqual(data['media_urls'], [f'/isolated/{index}.{filetype}'])
                    self.assertTrue(resolver.ledger.owns(profile(), ('123', '77'), str(index), outgoing=False))

    async def test_invalid_source_cannot_register_turn_or_prepare_media(self):
        for chat_type, chat_id in [('group', '-10'), ('supergroup', '-100'), ('channel', '-100'),
                                   ('dm', '456'), ('', '123')]:
            with self.subTest(chat_type=chat_type, chat_id=chat_id):
                incoming = event()
                incoming.source.chat_type, incoming.source.chat_id = chat_type, chat_id
                resolver = runtime.Resolver(NS())
                with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
                    with self.assertRaisesRegex(PermissionError, 'Invalid Telegram conversation'):
                        await resolver.prepare(profile(), incoming)
                broker.assert_not_awaited()
                self.assertEqual(resolver.turns, {})

    async def test_two_group_senders_get_isolated_workers_and_replies_in_the_same_topic(self):
        first = {**profile(), 'profileId': 'p1', 'authorTelegramId': '123', 'role': 'user', 'generation': 1}
        second = {**first, 'uid': 102, 'profileId': 'p2', 'userId': 'second', 'telegramId': '456',
                  'authorTelegramId': '456', 'workerSocket': '/tmp/worker-2'}
        profiles = {'123': first, '456': second}
        send = AsyncMock(side_effect=[{'success': True, 'message_id': '81'}, {'success': True, 'message_id': '82'}])
        clarify = AsyncMock(return_value={'message_id': 83})
        adapter = NS(send=send, _bot=NS(send_message=clarify))
        resolver = runtime.Resolver(adapter)
        self.addCleanup(resolver.ledger.close)
        async def root(method, params):
            if method == 'ingress.resolve-known':
                return {'state':'known','profile':profiles[params['telegramId']]} if params['telegramId'] in profiles else {'state':'unregistered'}
            if method == 'identity.resolve':
                return profiles[params['telegramId']]
            if method == 'ingress.admit':
                self.assertFalse(params['privateChat'])
                self.assertEqual(params['accountAnswer'], '')
                self.assertEqual((params['chatId'], params['threadId']), ('-10012', 77))
                return profiles[params['telegramId']]
            self.assertEqual(method, 'ingress.status')
            return {}
        chat = NS(id=-10012, type='supergroup', is_forum=True)
        with patch.object(runtime, 'broker_call', root):
            for sender in (123, 456, 789):
                incoming = NS(effective_user=NS(id=sender), effective_chat=chat,
                              effective_message=NS(text='Вопрос'))
                self.assertEqual(await runtime.admit_update(incoming, adapter), sender != 789)
            bridges = []
            for sender, message_id in (('123', '70'), ('456', '71')):
                source = NS(chat_id='-10012', chat_type='group', user_id=sender, thread_id='77',
                            platform=NS(value='telegram'), is_bot=False)
                source.to_dict = lambda source=source: {'chat_id': source.chat_id, 'chat_type': source.chat_type,
                                                         'user_id': source.user_id, 'thread_id': source.thread_id}
                bridge = await resolver(source)
                bridges.append(bridge)
                async def accept(method, params, sender=sender):
                    self.assertEqual(method, 'dispatch')
                    self.assertEqual(params['owner'], profiles[sender]['userId'])
                    self.assertEqual(params['event']['text'], 'Вопрос от ' + sender)
                    self.assertNotIn('reply_to_text', params['event'])
                    self.assertNotIn('reply_to_message_id', params['event'])
                    return {'accepted': True, 'turn_id': 'turn-' + sender}
                bridge.connect = AsyncMock(return_value=NS(call=accept))
                incoming = NS(source=source, message_type='text', text='Вопрос от ' + sender,
                              message_id=message_id, reply_to_message_id='65', reply_to_text='Чужое')
                self.assertTrue((await bridge.dispatch(incoming))['accepted'])
            for sender, bridge, other_message in (('123', bridges[0], '71'), ('456', bridges[1], '70')):
                current = resolver.turns[profiles[sender]['uid']]
                payload = {'chat_id': '-10012', 'content': sender, 'metadata': {'thread_id': '77'}}
                with self.assertRaises(PermissionError):
                    await bridge.send('send', {**payload, 'reply_to': other_message}, current['id'])
                await bridge.send('send', payload, current['id'])
            await bridges[0].call_telegram_api('send_message', {
                'chat_id': '-10012', 'text': 'Уточните вопрос', 'message_thread_id': 77,
                'allow_sending_without_reply': True}, resolver.turns[101]['id'])
        self.assertEqual(clarify.await_args.kwargs['reply_to_message_id'], 70)
        self.assertEqual(clarify.await_args.kwargs['message_thread_id'], 77)
        self.assertNotIn('allow_sending_without_reply', clarify.await_args.kwargs)
        self.assertEqual([(call.kwargs['chat_id'], call.kwargs['reply_to'], call.kwargs['metadata'])
                          for call in send.await_args_list],
                         [('-10012', '70', {'thread_id': '77'}), ('-10012', '71', {'thread_id': '77'})])

    async def test_link_commands_are_private_transport_operations_without_agent_dispatch(self):
        for text, method, result in [('/start link_' + 'a' * 43, 'identity.link-redeem', {'user': {'id': 'owner'}})]:
            with self.subTest(command=method):
                update = NS(effective_message=NS(sender_chat=None, business_connection_id=None, text=text),
                            effective_user=NS(id=456, is_bot=False), effective_chat=NS(id=456, type='private'))
                adapter = NS(send=AsyncMock(return_value={'success': True}))
                with patch.object(runtime, 'broker_call', AsyncMock(return_value=result)) as broker:
                    self.assertFalse(await runtime.admit_update(update, adapter))
                self.assertEqual(broker.await_count, 1)
                self.assertEqual(broker.await_args.args[0], method)
                self.assertEqual(broker.await_args.args[1]['telegramId'], '456')
                adapter.send.assert_awaited_once()

    async def test_control_replies_keep_the_source_private_topic(self):
        cases = [('/start link_' + 'a' * 43, {'user': {'id': 'owner'}}),
                 ('/start link_' + 'a' * 43, {}),
                 ('/start link_short', {})]
        for text, response in cases:
            with self.subTest(command=text[:12], accepted=bool(response)):
                update = NS(effective_message=NS(sender_chat=None, business_connection_id=None,
                            text=text, message_thread_id=73), effective_user=NS(id=456, is_bot=False),
                            effective_chat=NS(id=456, type='private'))
                adapter = NS(send=AsyncMock(return_value={'success': True}))
                with patch.object(runtime, 'broker_call', AsyncMock(return_value=response)):
                    self.assertFalse(await runtime.admit_update(update, adapter))
                self.assertEqual(adapter.send.await_args.args[0], '456')
                self.assertEqual(adapter.send.await_args.kwargs, {'metadata': {'message_thread_id': 73}})

    async def test_link_reply_without_topic_does_not_invent_one(self):
        update = NS(effective_message=NS(sender_chat=None, business_connection_id=None,
                    text='/start link_' + 'a' * 43), effective_user=NS(id=456, is_bot=False),
                    effective_chat=NS(id=456, type='private'))
        adapter = NS(send=AsyncMock(return_value={'success': True}))
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'user': {'id': 'owner'}})):
            self.assertFalse(await runtime.admit_update(update, adapter))
        self.assertEqual(adapter.send.await_args.kwargs, {})

    async def test_failed_link_reply_is_observed_without_redeeming_or_sending_again(self):
        secret = 'a' * 43
        update = NS(effective_message=NS(sender_chat=None, business_connection_id=None,
                    text='/start link_' + secret, message_thread_id=73),
                    effective_user=NS(id=456, is_bot=False), effective_chat=NS(id=456, type='private'))
        adapter = NS(send=AsyncMock(return_value={'success': False, 'error': secret, 'retryable': True}))
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'user': {'id': 'owner'}})) as broker:
            with self.assertLogs(runtime.__name__, level='WARNING') as logs:
                self.assertFalse(await runtime.admit_update(update, adapter))
        broker.assert_awaited_once()
        adapter.send.assert_awaited_once()
        self.assertIn('status=unconfirmed', logs.output[0])
        self.assertNotIn(secret, ''.join(logs.output))

    async def test_exception_in_link_reply_logs_only_type_and_never_retries(self):
        secret = 'b' * 43
        update = NS(effective_message=NS(sender_chat=None, business_connection_id=None,
                    text='/start link_' + secret, message_thread_id=73),
                    effective_user=NS(id=456, is_bot=False), effective_chat=NS(id=456, type='private'))
        adapter = NS(send=AsyncMock(side_effect=RuntimeError('secret ' + secret)))
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'user': {'id': 'owner'}})) as broker:
            with self.assertLogs(runtime.__name__, level='WARNING') as logs:
                self.assertFalse(await runtime.admit_update(update, adapter))
        broker.assert_awaited_once()
        adapter.send.assert_awaited_once()
        self.assertIn('error=RuntimeError', logs.output[0])
        self.assertNotIn(secret, ''.join(logs.output))

    async def test_notices_are_scoped_to_topic_and_failed_delivery_does_not_throttle(self):
        runtime._notices.clear()
        adapter = NS(send=AsyncMock(side_effect=[{'success': False}, {'success': True}, {'success': True}]))
        first, second = NS(message_thread_id=73), NS(message_thread_id=74)
        with self.assertLogs(runtime.__name__, level='WARNING'):
            await runtime._notice(adapter, '456', first, 'notice')
        await runtime._notice(adapter, '456', first, 'notice')
        await runtime._notice(adapter, '456', first, 'notice')
        await runtime._notice(adapter, '456', second, 'notice')
        self.assertEqual(adapter.send.await_count, 3)
        self.assertEqual([call.kwargs['metadata']['message_thread_id'] for call in adapter.send.await_args_list], [73, 73, 74])
        runtime._notices.clear()

    async def test_raw_unlink_is_ignored_without_revoking(self):
        update = NS(effective_message=NS(sender_chat=None, business_connection_id=None, text='/unlink'),
                    effective_user=NS(id=123, is_bot=False), effective_chat=NS(id=123, type='private'))
        adapter = NS(send=AsyncMock(return_value={'success': True}))
        with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
            self.assertFalse(await runtime.admit_update(update, adapter))
        broker.assert_not_awaited()
        adapter.send.assert_not_awaited()

    async def test_full_human_answer_is_forwarded_without_parsing_or_normalization(self):
        for text in ["Подтверждаю отвязку Telegram-аккаунта 123",
                     " Да, это мой второй личный аккаунт. Все риски понимаю.\n",
                     "Да", "Отвяжи аккаунт 123", "В архиве: подтверждаю", "Подтверждаю, если…",
                     "Не подтверждаю", ""]:
            with self.subTest(text=text):
                incoming = event()
                incoming.text = text
                broker = AsyncMock(side_effect=[{}, {"paths": ["/user/a"]}])
                with patch.object(runtime, "broker_call", broker):
                    await runtime.Resolver(NS()).prepare(profile(), incoming)
                admission = broker.await_args_list[0].args[1]
                self.assertEqual(admission["accountAnswer"], text)
                self.assertNotIn("linkConsent", admission)
                self.assertNotIn("unlinkConsent", admission)

    async def test_malformed_link_secrets_never_reach_broker_or_agent(self):
        for secret in ['short', 'a' * 44, 'a' * 43 + '\nextra']:
            update = NS(effective_message=NS(sender_chat=None, business_connection_id=None, text='/start link_' + secret),
                        effective_user=NS(id=456, is_bot=False), effective_chat=NS(id=456, type='private'))
            adapter = NS(send=AsyncMock(return_value={'success': True}))
            with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
                self.assertFalse(await runtime.admit_update(update, adapter))
            broker.assert_not_awaited()
            self.assertNotIn(secret, adapter.send.await_args.args[1])

    async def test_linked_accounts_share_one_bridge_and_worker(self):
        resolver = runtime.Resolver(NS())
        primary = {**profile(), 'authorTelegramId': '123'}
        alias = {**primary, 'telegramId': '456'}
        with patch.object(runtime, 'broker_call', AsyncMock(side_effect=[primary, alias])):
            first = await resolver(NS(user_id='123'))
            second = await resolver(NS(user_id='456'))
        self.assertEqual(first.worker_uid, second.worker_uid)
        self.assertEqual(first.owner, second.owner)
        self.assertEqual(second.worker_telegram_id, '123')
        self.assertIs(first, second)
        self.assertEqual(first.telegram_ids, {'123', '456'})
        self.assertEqual(len(resolver.bridges), 1)

    async def test_dm_admission_registers_private_context(self):
        resolver = runtime.Resolver(NS())
        calls = []
        async def broker(method, params, **kwargs):
            calls.append((method, params))
            if method == 'ingress.prepare':
                return {'paths':['/user/a']}
            return {}
        with patch.object(runtime, 'broker_call', broker):
            await resolver.prepare(profile(), event())
        admission = next(params for method, params in calls if method == 'ingress.admit')
        self.assertIs(admission['privateChat'], True)
        self.assertEqual(admission['telegramId'], '123')

    async def test_answer_limit_keeps_full_text_or_empty_and_never_truncates(self):
        for text, expected in [("x" * 8192, "x" * 8192), ("x" * 8193, ""), (None, "")]:
            with self.subTest(size=len(text) if isinstance(text, str) else None):
                incoming = event()
                incoming.text = text
                broker = AsyncMock(side_effect=[{}, {"paths": ["/user/a"]}])
                with patch.object(runtime, "broker_call", broker):
                    await runtime.Resolver(NS()).prepare(profile(), incoming)
                admission = broker.await_args_list[0].args[1]
                self.assertEqual(admission["accountAnswer"], expected)
                self.assertNotIn("linkConsent", admission)
                self.assertNotIn("unlinkConsent", admission)

    async def test_explicit_account_refusal_is_taken_from_current_text_only(self):
        for text in ["Нет", "Нет!", "Не подтверждаю", "Отмена"]:
            with self.subTest(text=text):
                incoming = event()
                incoming.text = text
                broker = AsyncMock(side_effect=[{}, {"paths": ["/user/a"]}])
                with patch.object(runtime, "broker_call", broker):
                    await runtime.Resolver(NS()).prepare(profile(), incoming)
                self.assertIs(broker.await_args_list[0].args[1]["accountRefused"], True)

    async def test_dm_topic_is_passed_only_from_trusted_source(self):
        incoming = event()
        incoming.source.thread_id = '73'
        resolver = runtime.Resolver(NS())
        broker = AsyncMock(side_effect=[{}, {'paths': ['/user/a']}])
        with patch.object(runtime, 'broker_call', broker):
            await resolver.prepare(profile(), incoming)
        self.assertEqual(broker.await_args_list[0].args[1]['threadId'], 73)

    async def test_media_paths_rewritten_and_original_ids_preserved(self):
        resolver = runtime.Resolver(NS())
        async def broker(method, params, **kwargs):
            if method == 'ingress.prepare':
                self.assertEqual(params['paths'], ['/ingress/a'])
                return {'paths':['/user/a']}
            return {}
        with patch.object(runtime, 'broker_call', broker):
            result = await resolver.prepare(profile(), event())
        self.assertEqual(result['media_urls'], ['/user/a'])
        self.assertEqual(result['identity_inputs'], [{'path':'/user/a','itemId':'55:0','caption':'hello','groupId':'album'}])

    async def test_named_media_uses_the_additive_preparation_method(self):
        incoming = event()
        incoming._brai_identity_inputs[0]['filename'] = 'Исходное фото.png'
        async def broker(method, params, **_):
            if method == 'ingress.admit':
                return {}
            self.assertEqual(method, 'ingress.prepare-named')
            self.assertEqual(params['paths'], ['/ingress/a'])
            self.assertEqual(params['filenames'], ['Исходное фото.png'])
            return {'paths': ['/user/Исходное фото.png']}
        with patch.object(runtime, 'broker_call', broker):
            result = await runtime.Resolver(NS()).prepare(profile(), incoming)
        self.assertEqual(result['media_urls'], ['/user/Исходное фото.png'])

    async def test_response_cannot_cross_to_another_account_of_same_owner(self):
        adapter = NS(send=AsyncMock(return_value={'success': True}))
        resolver = runtime.Resolver(adapter)
        resolver.turns[101] = {'id': 'current', 'route': ('456', '')}
        with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
            with self.assertRaisesRegex(PermissionError, 'outside current conversation'):
                await resolver.deliver(profile(), 'owner', 'send', {'chat_id': '123', 'content': 'wrong chat'})
        broker.assert_not_awaited()
        adapter.send.assert_not_awaited()

    async def test_wrong_owner_is_rejected(self):
        resolver = runtime.Resolver(NS())
        resolver.turns[101] = {'id':'t', 'route':('123','')}
        with self.assertRaises(PermissionError):
            await resolver.deliver(profile(), 'someone-else', 'send', {'chat_id':'123'})

    async def test_login_suppression_sends_nothing(self):
        adapter = NS(send=AsyncMock(return_value={'success': True}))
        resolver = runtime.Resolver(adapter)
        resolver.turns[101] = {'id':'t', 'route':('123','')}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'suppressFinal':True})):
            result = await resolver.deliver(profile(), 'owner', 'send', {'chat_id':'123', 'content':'answer'})
        self.assertTrue(result['success'])
        adapter.send.assert_not_awaited()

    async def test_confirmed_account_command_does_not_queue_warning_for_retry(self):
        adapter = NS(send=AsyncMock(return_value={'success': True, 'message_id': '58'}))
        resolver = runtime.Resolver(adapter)
        self.addAsyncCleanup(resolver.close)
        account = {**profile(), 'profileId': 'profile', 'role': 'user', 'generation': 0}
        route = ('123', '')
        source_id, other_id = delivery_id('confirmation'), delivery_id('other input')
        source = {'chat': '123', 'actor_id': '123', 'chat_generation': 0,
                  'state': 'accepted', 'auth_author': '123', 'auth_role': 'user', 'auth_generation': 0,
                  'payload': json.dumps({'message': {'message_id': 55}})}
        resolver.mirror = NS(restartable=True, accepted=AsyncMock(),
                             inbox=NS(delivery_source=lambda *args: source))
        resolver.ledger.admit(account, route, {}, '55')
        resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply, retry_unknown=False)
        bridge = resolver._bridge(account)
        resolver.turns[account['uid']] = {'id': 'turn', 'route': route, 'inputId': 'input',
                                          'delivery': {'delivery_id': source_id}}
        payload = {'chat_id': '123', 'reply_to': '55',
                   'content': '⚠️ Не удалось получить ответ. Попробуйте ещё раз или переформулируйте сообщение.'}
        issued = True
        available = True

        async def broker(method, params):
            if method == 'ingress.status':
                self.assertEqual(params, {'uid': 101, 'turnId': 'turn', 'inputId': 'input'})
                if not available:
                    raise TimeoutError
                return {'suppressFinal': issued}
            if method == 'ingress.login-receipt':
                if not available:
                    raise TimeoutError
                self.assertEqual(params['telegramId'], '123')
                return {'sent': issued and params['deliveryId'] == source_id, 'unknown': False}
            self.assertEqual(method, 'identity.resolve')
            return account

        async def send(input_id, reply_id, *, scope='turn'):
            return await bridge.send('send', payload, scope_id=scope,
                                     delivery_id=delivery_id(reply_id), input_delivery_id=input_id)

        with patch.object(runtime, 'broker_call', side_effect=broker):
            completed = await send(source_id, 'warning')
            self.assertEqual(completed['error_kind'], 'login_reply_suppressed')
            adapter.send.assert_not_awaited()
            available = False
            pending = await send(source_id, 'interrupted warning')
            self.assertEqual(pending['error_kind'], 'login_receipt_unavailable')
            self.assertTrue(pending['retryable'])

            turn = resolver.turns.pop(account['uid'])
            resolver.reply_outbox = ReplyOutbox(resolver.ledger.db, resolver._deliver_saved_reply, retry_unknown=False)
            await resolver.reply_outbox.flush()
            adapter.send.assert_not_awaited()
            self.assertEqual(await send(source_id, 'warning', scope=None), completed)
            available = True
            self.assertEqual(await send(source_id, 'interrupted warning'), completed)
            adapter.send.assert_not_awaited()

            resolver.turns[account['uid']] = turn
            self.assertEqual((await send(other_id, 'other answer'))['message_id'], '58')
            issued = False
            self.assertEqual((await send(source_id, 'real warning'))['message_id'], '58')
            self.assertEqual(adapter.send.await_count, 2)

    async def test_outbox_flush_cannot_reopen_a_cancelled_reply_from_its_snapshot(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        owner = RouteLedger.owner(profile())
        earlier_id, warning_id = delivery_id('earlier reply'), delivery_id('warning')
        earlier, warning = {'action': 'send', 'payload': {'content': 'earlier reply'}}, {
            'action': 'send', 'payload': {'content': 'Не удалось получить ответ'}}
        started, release = asyncio.Event(), asyncio.Event()

        async def send(body):
            self.assertEqual(body, earlier)
            started.set()
            await release.wait()
            return {'success': True, 'message_id': '56'}

        deliver = AsyncMock(side_effect=send)
        outbox = ReplyOutbox(resolver.ledger.db, deliver, retry_unknown=False)
        outbox.enqueue(earlier_id, owner, earlier)
        outbox.enqueue(warning_id, owner, warning)
        task = asyncio.create_task(outbox.flush_owner(owner))
        try:
            await started.wait()
            self.assertTrue(outbox.cancel_pending(warning_id, owner))
        finally:
            release.set()
            await task

        deliver.assert_awaited_once_with(earlier)
        self.assertEqual(outbox.result(warning_id)['error_kind'], 'cancelled')

    async def test_outbox_closes_legacy_suppression_without_retrying_it(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        owner = RouteLedger.owner(profile())
        ordinary_id = delivery_id('ordinary reply')
        body = {'action': 'send', 'payload': {'content': 'Ответ'}}
        deliver = AsyncMock(return_value={'success': True, 'message_id': '56'})
        outbox = ReplyOutbox(resolver.ledger.db, deliver, retry_unknown=True)
        warning_ids = []
        for state in ('pending', 'sending'):
            warning_id = delivery_id('legacy suppression ' + state)
            warning_ids.append(warning_id)
            outbox.enqueue(warning_id, owner, body)
            resolver.ledger.db.execute('UPDATE reply_outbox SET state=?,receipt=? WHERE id=?',
                                       (state, '{"success":true}', warning_id))
        outbox.enqueue(ordinary_id, owner, body)

        await outbox.flush()

        deliver.assert_awaited_once_with(body)
        for warning_id in warning_ids:
            self.assertEqual(outbox.result(warning_id), {'success': True, 'retryable': False})
        self.assertEqual(outbox.result(ordinary_id), {'success': True, 'message_id': '56'})

    async def test_untrusted_url_never_reaches_native_adapter(self):
        adapter = NS(send_image=AsyncMock())
        resolver = runtime.Resolver(adapter)
        resolver.turns[101] = {'id':'t', 'route':('123','')}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'suppressFinal':False})):
            with self.assertRaises(PermissionError):
                await resolver.deliver(profile(), 'owner', 'send_image', {'chat_id':'123', 'image_url':'http://127.0.0.1:8000/'})
        adapter.send_image.assert_not_awaited()

    async def test_bot_or_anonymous_sender_never_reaches_broker(self):
        adapter = NS()
        for user, sender in [(NS(id=123,is_bot=True), None), (NS(id=123,is_bot=False), NS(id=9))]:
            update = NS(effective_message=NS(sender_chat=sender, business_connection_id=None),
                        effective_user=user, effective_chat=NS(id=123, type='private'))
            with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
                self.assertFalse(await runtime.admit_update(update, adapter))
                broker.assert_not_awaited()

    async def test_invalid_invite_cannot_be_redeemed(self):
        adapter = NS(send=AsyncMock(return_value={'success': True}))
        update = NS(effective_message=NS(sender_chat=None,business_connection_id=None,text='/start bad'),
                    effective_user=NS(id=123,is_bot=False,full_name='User'), effective_chat=NS(id=123,type='private'))
        broker = AsyncMock(return_value={'state':'unregistered'})
        with patch.object(runtime, 'broker_call', broker), patch.object(runtime, '_notice', AsyncMock()):
            self.assertFalse(await runtime.admit_update(update, adapter))
        self.assertEqual([call.args[0] for call in broker.await_args_list], ['ingress.resolve-known'])

    async def test_new_user_start_and_invite_do_not_require_worker(self):
        token = 'ref_' + 'a' * 39
        for text, code in [('/start', None), ('/start invite_abcdefghijklmnop', 'abcdefghijklmnop'),
                           ('/start invite_' + token, token), ('/start ' + token, token),
                           ('/start ref_' + 'a' * 24, None)]:
            with self.subTest(text=text):
                adapter = NS()
                update = NS(effective_message=NS(sender_chat=None, business_connection_id=None, text=text),
                    effective_user=NS(id=123, is_bot=False, full_name='Fixture'),
                    effective_chat=NS(id=123, type='private'))
                async def broker(method, params, **kwargs):
                    if method == 'ingress.resolve-known':
                        return {'state':'unregistered'}
                    self.assertEqual(method, 'identity.invite-redeem')
                    self.assertEqual(params['code'], code)
                    return {}
                with patch.object(runtime, 'broker_call', AsyncMock(side_effect=broker)) as call, \
                        patch.object(runtime, '_control_reply', AsyncMock()) as notice:
                    self.assertFalse(await runtime.admit_update(update, adapter))
                    expected_calls = ['ingress.resolve-known'] + (['identity.invite-redeem'] if code else [])
                    self.assertEqual([c.args[0] for c in call.await_args_list], expected_calls)
                    notice.assert_awaited_once()

    async def test_invite_welcome_offers_web_login_only_to_creator(self):
        for role in ('guest', 'user', 'admin', 'creator'):
            with self.subTest(role=role):
                adapter = NS(_bot=NS(id=11))
                update = NS(update_id=42, effective_user=NS(id=123, is_bot=False, full_name='Fixture'),
                            effective_chat=NS(id=123, type='private'), effective_message=NS(
                                sender_chat=None, business_connection_id=None, text='/start invite_abcdefghijklmnop'))
                snapshot = {'state': 'unregistered'}
                resolver = NS(mirror=NS(snapshot=Mock(return_value=snapshot)), schedule_welcome=Mock())
                invited_profile = {**profile(), 'role': role}
                broker = AsyncMock(side_effect=[snapshot, invited_profile])
                with patch.dict(runtime._resolvers, {id(adapter): resolver}), \
                        patch.object(runtime, 'broker_call', broker), \
                        patch.object(runtime, '_control_reply', AsyncMock(return_value=True)) as notice:
                    self.assertFalse(await runtime.admit_update(update, adapter))
                self.assertEqual([c.args[0] for c in broker.await_args_list],
                                 ['ingress.resolve-known', 'identity.invite-redeem'])
                text = notice.await_args.args[3]
                self.assertIn('Профиль готов.', text)
                self.assertEqual('Для входа на сайт' in text, role == 'creator')
                resolver.schedule_welcome.assert_called_once_with(invited_profile, update.effective_message)

    async def test_disabled_commands_do_not_resolve_profile_or_dispatch(self):
        for text in ['/help', '/commands', '/cancel', '/unlink', '/startnot', '/start_any', '/HELP args', '/help@brai_bot',
                     '/new@bot/anything', '/new@', '/start@bot/anything', '@file:/tmp/x\n/new']:
            with self.subTest(text=text):
                adapter = NS(send=AsyncMock())
                update = NS(effective_message=NS(sender_chat=None, business_connection_id=None, text=text),
                    effective_user=NS(id=123, is_bot=False), effective_chat=NS(id=123, type='private'))
                with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
                    self.assertFalse(await runtime.admit_update(update, adapter))
                    broker.assert_not_awaited()
                    adapter.send.assert_not_awaited()

    async def test_two_new_start_messages_each_reply_in_original_topic_without_worker(self):
        adapter = NS(send=AsyncMock(return_value={'success': True, 'message_id': '700'}))
        with patch.dict(runtime._resolvers, {}, clear=True), \
                patch.dict(runtime._notices, {('123', '9'): time.monotonic()}), \
                patch.object(runtime, 'broker_call', AsyncMock(return_value=known_sender())) as broker:
            for ident in [10, 11]:
                update = NS(effective_message=NS(sender_chat=None, business_connection_id=None,
                    text='/start', message_id=ident, message_thread_id=9),
                    effective_user=NS(id=123, is_bot=False), effective_chat=NS(id=123, type='private'))
                self.assertFalse(await runtime.admit_update(update, adapter))
        self.assertEqual(adapter.send.await_count, 2)
        for call in adapter.send.await_args_list:
            self.assertEqual(call.kwargs['metadata']['message_thread_id'], 9)
            self.assertTrue(call.args[1])
        self.assertTrue(all(c.args[0] == 'ingress.resolve-known' for c in broker.await_args_list))

    async def test_normal_text_and_absolute_paths_remain_admitted(self):
        with patch.dict(runtime._resolvers, {}, clear=True), \
                patch.object(runtime, 'broker_call', AsyncMock(return_value=known_sender())):
            for text in ['Помоги с файлом', '/home/user/document.txt', '/tmp/a.pdf']:
                update = NS(effective_message=NS(sender_chat=None, business_connection_id=None, text=text),
                    effective_user=NS(id=123, is_bot=False), effective_chat=NS(id=123, type='private'))
                self.assertTrue(await runtime.admit_update(update, NS()))

    async def test_command_menus_are_deleted_in_all_native_scopes_and_not_recreated(self):
        scopes = NS(BotCommandScopeDefault=lambda: NS(type='default'),
            BotCommandScopeAllPrivateChats=lambda: NS(type='all_private_chats'),
            BotCommandScopeAllGroupChats=lambda: NS(type='all_group_chats'),
            BotCommandScopeChat=lambda chat: NS(type='chat', chat_id=chat))
        bot = NS(delete_my_commands=AsyncMock(return_value=True),
                 get_my_commands=AsyncMock(return_value=()), set_my_commands=AsyncMock())
        resolver = runtime.Resolver(NS(_bot=bot))
        self.addCleanup(resolver.ledger.close)
        resolver._known_forum_chats = lambda: {123, -100456}
        with patch.dict(sys.modules, {'telegram': scopes}):
            await resolver.hide_command_menu()
            self.assertEqual(bot.delete_my_commands.await_count, 5)
            self.assertEqual(bot.get_my_commands.await_count, 5)
            await resolver.hide_forum_command_menu(NS(chat=NS(id=123, is_forum=True)))
            self.assertEqual(bot.delete_my_commands.await_count, 5)
            await resolver.hide_forum_command_menu(NS(chat=NS(id=789, is_forum=False)))
            self.assertEqual(bot.delete_my_commands.await_count, 5)
            await resolver.hide_forum_command_menu(NS(chat=NS(id=-100789, is_forum=True)))
            self.assertEqual(bot.delete_my_commands.await_count, 6)
            await resolver.hide_command_menu()
            self.assertEqual(bot.delete_my_commands.await_count, 6)
        bot.set_my_commands.assert_not_awaited()
        self.assertTrue(all(c.kwargs['language_code'] == '' for c in bot.delete_my_commands.await_args_list))

    async def test_forum_menu_failure_does_not_drop_regular_message(self):
        scopes = NS(BotCommandScopeChat=lambda chat: NS(type='chat', chat_id=chat))
        bot = NS(delete_my_commands=AsyncMock(side_effect=TimeoutError), get_my_commands=AsyncMock())
        resolver = runtime.Resolver(NS(_bot=bot))
        self.addCleanup(resolver.ledger.close)
        with patch.dict(sys.modules, {'telegram': scopes}), self.assertLogs(runtime.__name__, level='WARNING'):
            await resolver.hide_forum_command_menu(NS(chat=NS(id=-100789, is_forum=True)))
        self.assertFalse(resolver.cleared_command_menus)
        bot.get_my_commands.assert_not_awaited()

    async def test_uid_rebinding_to_other_owner_fails_closed(self):
        resolver = runtime.Resolver(NS())
        first = profile()
        changed = {**first, 'userId':'other'}
        source = NS(user_id='123')
        with patch.object(runtime, 'broker_call', AsyncMock(side_effect=[first, changed])):
            await resolver(source)
            with self.assertRaises(PermissionError):
                await resolver(source)

    async def test_machine_link_ack_uses_real_labels_and_unlink_hint_without_profile_ids_or_agent_dispatch(self):
        labels = [{"name": "Анна Тест", "username": "anna"}, {"name": "Борис", "username": "boris"}]
        update = NS(effective_message=NS(sender_chat=None, business_connection_id=None,
                    text="/start link_" + "a" * 43, message_thread_id=73),
                    effective_user=NS(id=456, is_bot=False), effective_chat=NS(id=456, type="private"))
        adapter = NS(send=AsyncMock(return_value={"success": True, "message_id": "700"}))
        result = {"user": {"id": "private-owner", "profileId": "private-profile"}, "accounts": labels}
        with patch.object(runtime, "broker_call", AsyncMock(return_value=result)) as broker:
            self.assertFalse(await runtime.admit_update(update, adapter))
        broker.assert_awaited_once()
        adapter.send.assert_awaited_once()
        text = adapter.send.await_args.args[1]
        for label in ["Анна Тест", "@anna", "Борис", "@boris"]:
            self.assertIn(label, text)
        self.assertIn("отвяз", text.casefold())
        for hidden in ["private-owner", "private-profile", "бесед", "a" * 43]:
            self.assertNotIn(hidden, text.casefold())
        self.assertEqual(adapter.send.await_args.kwargs, {"metadata": {"message_thread_id": 73}})

    async def test_missing_telegram_labels_do_not_undo_or_repeat_successful_redemption(self):
        update = NS(effective_message=NS(sender_chat=None, business_connection_id=None,
                    text="/start link_" + "b" * 43), effective_user=NS(id=456, is_bot=False),
                    effective_chat=NS(id=456, type="private"))
        adapter = NS(send=AsyncMock(return_value={"success": True}))
        with patch.object(runtime, "broker_call", AsyncMock(return_value={
                "user": {"id": "private-owner", "profileId": "private-profile"},
                "accounts": [{"name": None, "username": None}, {"name": None, "username": None}]})) as broker:
            self.assertFalse(await runtime.admit_update(update, adapter))
        broker.assert_awaited_once()
        adapter.send.assert_awaited_once()
        text = adapter.send.await_args.args[1]
        self.assertIn("подключ", text.casefold())
        for hidden in ["private-owner", "private-profile", "None", "бесед", "b" * 43]:
            self.assertNotIn(hidden, text)

    async def test_only_confirmed_final_question_delivery_is_reported_to_broker_on_end(self):
        cases = [
            ("send", {}, {}, NS(success=True, message_id="200"), True, "200"),
            ("send", {}, {}, {"success": True, "message_id": "200", "continuation_message_ids": ["201", "202"]}, True, "202"),
            ("send", {}, {}, NS(success=True, message_id="200", raw_response={"message_ids": ["200", "201", "202"]}), True, "202"),
            ("edit_message", {"message_id": "190", "finalize": True}, {}, {"success": True, "message_id": "190"}, True, "190"),
            ("send", {}, {"_interim_send": True}, {"success": True, "message_id": "200"}, True, None),
            ("edit_message", {"message_id": "190", "finalize": False}, {}, {"success": True, "message_id": "190"}, True, None),
            ("send", {}, {}, {"success": False, "message_id": "200"}, True, None),
            ("send", {}, {}, {"success": True}, True, None),
            ("send", {}, {}, {"success": True, "message_id": "200"}, False, None),
            ("send_typing", {}, {}, None, True, None),
            ("send", {}, {}, {"success": True, "message_id": "200"}, "legacy-status-without-offer", None),
        ]
        for action, extra, metadata, receipt, needed, expected in cases:
            with self.subTest(action=action, extra=extra, metadata=metadata, needed=needed, expected=expected):
                adapter = NS(**{action: AsyncMock(return_value=receipt)})
                resolver = runtime.Resolver(adapter)
                resolver.turns[101] = {"id": "offer", "route": ("123", ""), "workerTurnId": "worker", "inputId": "a" * 64}
                async def broker(method, params, **kwargs):
                    if method == "ingress.status":
                        return {"suppressFinal": False, "needsAccountConsent": bool(needed),
                                **({"accountOfferId": "b" * 32} if needed is True else {})}
                    self.assertEqual(method, "ingress.close")
                    return {"closed": True}
                with patch.object(runtime, "broker_call", AsyncMock(side_effect=broker)) as calls:
                    await resolver.deliver(profile(), "owner", action,
                        {"chat_id": "123", "content": "Предупреждение и вопрос", "metadata": metadata, **extra})
                    await resolver.end(profile(), "worker")
                close = [call.args[1] for call in calls.await_args_list if call.args[0] == "ingress.close"]
                self.assertEqual(len(close), 1)
                if expected is None:
                    self.assertNotIn("questionMessageId", close[0])
                else:
                    self.assertEqual(close[0]["questionMessageId"], expected)
                    self.assertEqual(close[0]["inputId"], "a" * 64)
                    self.assertEqual(close[0]["accountOfferId"], "b" * 32)

    async def test_failed_final_question_send_cannot_leave_a_delivery_confirmation(self):
        adapter = NS(send=AsyncMock(side_effect=RuntimeError("synthetic send refusal")))
        resolver = runtime.Resolver(adapter)
        resolver.turns[101] = {"id": "offer", "route": ("123", ""), "workerTurnId": "worker", "inputId": "a" * 64}
        calls = []
        async def broker(method, params, **kwargs):
            calls.append((method, params))
            return {"suppressFinal": False, "needsAccountConsent": True, "accountOfferId": "b" * 32} if method == "ingress.status" else {"closed": True}
        with patch.object(runtime, "broker_call", broker):
            with self.assertRaises(RuntimeError):
                await resolver.deliver(profile(), "owner", "send", {"chat_id": "123", "content": "Вопрос"})
            await resolver.end(profile(), "worker")
        self.assertNotIn("questionMessageId", calls[-1][1])

    async def test_old_question_success_then_new_input_failed_final_cannot_confirm_new_offer(self):
        adapter = NS(send=AsyncMock(side_effect=[{"success": True, "message_id": "200"},
                                                 {"success": False, "message_id": "201"}]))
        resolver = runtime.Resolver(adapter)
        offer_id, calls = "a" * 32, []
        async def broker(method, params, **kwargs):
            calls.append((method, params))
            if method == "ingress.status":
                return {"suppressFinal": False, "needsAccountConsent": True, "accountOfferId": offer_id}
            return {"closed": True}
        incoming = event()
        incoming.media_urls, incoming._brai_identity_inputs = [], []
        with patch.object(runtime, "broker_call", broker):
            await resolver.prepare(profile(), incoming)
            await resolver.deliver(profile(), "owner", "send", {"chat_id": "123", "text": "Вопрос A"})
            self.assertIn("questionReceipt", resolver.turns[101])
            incoming.text, incoming.message_id = "Другой запрос B", "56"
            offer_id = "b" * 32
            await resolver.prepare(profile(), incoming)
            self.assertNotIn("questionReceipt", resolver.turns[101])
            await resolver.deliver(profile(), "owner", "send", {"chat_id": "123", "text": "Вопрос B"})
            await resolver.end(profile(), None)
        close = [params for method, params in calls if method == "ingress.close"][-1]
        self.assertIn("inputId", close)
        self.assertNotIn("questionMessageId", close)
        self.assertNotIn("accountOfferId", close)

    async def test_delayed_old_send_cannot_confirm_replaced_offer_even_with_same_input(self):
        for change_input in [False, True]:
            with self.subTest(change_input=change_input):
                entered, release = asyncio.Event(), asyncio.Event()
                async def delayed_send(**kwargs):
                    entered.set()
                    await release.wait()
                    return {"success": True, "message_id": "200"}
                adapter = NS(send=delayed_send)
                resolver = runtime.Resolver(adapter)
                offer_id, calls = "a" * 32, []
                async def broker(method, params, **kwargs):
                    calls.append((method, params))
                    if method == "ingress.status":
                        return {"suppressFinal": False, "needsAccountConsent": True, "accountOfferId": offer_id}
                    return {"closed": True}
                incoming = event()
                incoming.media_urls, incoming._brai_identity_inputs = [], []
                with patch.object(runtime, "broker_call", broker):
                    await resolver.prepare(profile(), incoming)
                    task = asyncio.create_task(resolver.deliver(profile(), "owner", "send",
                        {"chat_id": "123", "text": "Вопрос A"}))
                    await asyncio.wait_for(entered.wait(), 1)
                    offer_id = "b" * 32
                    if change_input:
                        incoming.text, incoming.message_id = "Новый запрос B", "56"
                        await resolver.prepare(profile(), incoming)
                    release.set()
                    await task
                    await resolver.end(profile(), None)
                close = [params for method, params in calls if method == "ingress.close"][-1]
                self.assertNotIn("questionMessageId", close)
                self.assertNotIn("accountOfferId", close)

    async def test_native_multipart_receipt_exposes_only_valid_ids_not_raw_response_content(self):
        normalized = runtime._receipt(NS(success=True, message_id="200",
            raw_response={"message_ids": ["200", "201", True, "0", "not-an-id"],
                          "text": "synthetic-private-raw-content", "other": {"secret": "never-forward"}}))
        self.assertNotIn("raw_response", normalized)
        self.assertNotIn("synthetic-private-raw-content", repr(normalized))
        self.assertNotIn("never-forward", repr(normalized))
        ids = normalized.get("continuation_message_ids", [])
        self.assertIn("201", ids)
        self.assertTrue(all(isinstance(value, str) and value.isascii() and value.isdigit()
                            and 0 < int(value) and len(value) <= 20 for value in ids))

    async def test_historical_route_cannot_deliver_during_another_turn(self):
        adapter = NS(send=AsyncMock())
        resolver = runtime.Resolver(adapter)
        resolver.turns[101] = {'id': 'current', 'route': ('123', 'new')}
        async def deliver(owner, action, payload):
            return await resolver.deliver(profile(), owner, action, payload)
        bridge = Bridge('owner', '123', 101, '/unused', deliver, None)
        bridge.routes.update({('123', 'old'), ('123', 'new')})
        with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
            with self.assertRaisesRegex(PermissionError, 'conversation'):
                await bridge.send('send', {'chat_id': '123', 'content': 'stale',
                                         'metadata': {'thread_id': 'old'}})
        broker.assert_not_awaited()
        adapter.send.assert_not_awaited()

    async def test_worker_cannot_override_trusted_topic_metadata(self):
        adapter = NS(send=AsyncMock(return_value={'success': True, 'message_id': '1'}))
        runner = NS(_thread_metadata_for_source=lambda *args: {
            'thread_id': '77', 'direct_messages_topic_id': 42})
        resolver = runtime.Resolver(adapter, runner)
        incoming = event()
        incoming.source.thread_id = '77'
        incoming.media_urls, incoming._brai_identity_inputs = [], []
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            await resolver.prepare(profile(), incoming)
            await resolver.deliver(profile(), 'owner', 'send', {'chat_id': '123', 'content': 'answer',
                'metadata': {'thread_id': '77', 'direct_messages_topic_id': 999}})
        self.assertEqual(adapter.send.await_args.kwargs['metadata'],
                         {'thread_id': '77', 'direct_messages_topic_id': 42})

    async def test_failed_close_keeps_broker_turn_for_next_voice_input(self):
        """Повтор после неизвестного исхода close не создаёт чужой новый turn."""
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        registered = {**profile(), 'profileId': 'profile', 'status': 'active'}
        broker = Broker({'ingressUid': 995}, NS())
        from identity.broker import LoginDeliveryState
        broker.login_state = LoginDeliveryState(':memory:')
        self.addCleanup(broker.login_state.close)
        broker.resolve = AsyncMock(return_value=registered)
        close_failed = False
        async def broker_rpc(method, params, **kwargs):
            nonlocal close_failed
            if method == 'ingress.close' and not close_failed:
                close_failed = True
                raise ConnectionError('synthetic interrupted close')
            return await broker.call(995, method, params)
        incoming = event()
        incoming.media_urls, incoming._brai_identity_inputs = [], []
        incoming.source.thread_id = '77'
        with patch.object(runtime, 'broker_call', side_effect=broker_rpc):
            await resolver.prepare(registered, incoming)
            original = resolver.turns[101]['id']
            with self.assertRaises(ConnectionError):
                await resolver.end(registered, None)
            self.assertEqual(resolver.turns[101]['id'], original)
            incoming.message_id, incoming.text = '56', ''
            incoming.message_type = NS(value='voice')
            prepared = await resolver.prepare(registered, incoming)
            self.assertEqual(prepared['message_type'], 'voice')
            self.assertNotEqual(broker.turns[101]['turnId'], original)
            self.assertEqual(broker.turns[101]['turnId'], resolver.turns[101]['id'])
            await resolver.end(registered, None)
        self.assertNotIn(101, broker.turns)
        self.assertNotIn(101, resolver.turns)

    async def test_unconfirmed_close_retains_the_turn(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        turn = {'id': 'current', 'route': ('123', ''), 'inputId': 'a' * 64}
        resolver.turns[101] = turn
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            with self.assertRaisesRegex(ConnectionError, 'close receipt'):
                await resolver.end(profile(), None)
        self.assertIs(resolver.turns[101], turn)

    async def test_lost_close_receipt_is_retried_without_new_user_message(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        registered = {**profile(), 'profileId': 'profile', 'status': 'active'}
        broker = Broker({'ingressUid': 995}, NS())
        from identity.broker import LoginDeliveryState
        broker.login_state = LoginDeliveryState(':memory:')
        self.addCleanup(broker.login_state.close)
        broker.resolve = AsyncMock(return_value=registered)
        lost = False
        async def broker_rpc(method, params, **kwargs):
            nonlocal lost
            result = await broker.call(995, method, params)
            if method == 'ingress.close' and not lost:
                lost = True
                raise ConnectionError('synthetic lost response')
            return result
        incoming = event()
        incoming.media_urls, incoming._brai_identity_inputs = [], []
        bridge = NS(dispatch_inflight=0, known_turns=set())
        with patch.object(runtime, 'broker_call', side_effect=broker_rpc):
            await resolver.prepare(registered, incoming)
            with self.assertRaises(ConnectionError):
                await resolver.end(registered, None)
            self.assertNotIn(101, broker.turns)
            self.assertIn(101, resolver.turns)
            bridge.dispatch_inflight = 1
            await resolver.retry_pending_close(registered, bridge)
            self.assertIn(101, resolver.turns)
            bridge.dispatch_inflight = 0
            await resolver.retry_pending_close(registered, bridge)
            self.assertNotIn(101, resolver.turns)
            incoming.source.thread_id = '77'
            await resolver.prepare(registered, incoming)
            self.assertEqual(resolver.turns[101]['route'], ('123', '77'))

    async def test_cancelled_close_is_pending_and_retryable(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        resolver.turns[101] = {'id': 'current', 'route': ('123', ''), 'inputId': 'a' * 64}
        entered = asyncio.Event()
        async def broker_rpc(method, params, **kwargs):
            entered.set()
            await asyncio.Future()
        with patch.object(runtime, 'broker_call', side_effect=broker_rpc):
            closing = asyncio.create_task(resolver.end(profile(), None))
            await entered.wait()
            closing.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await closing
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'closed': True})):
            await resolver.retry_pending_close(profile(), NS(dispatch_inflight=0, known_turns=set()))
        self.assertNotIn(101, resolver.turns)

    async def test_unresolved_close_blocks_new_admission_without_losing_old_input(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        turn = {'id': 'current', 'route': ('123', ''), 'inputId': 'a' * 64,
                'closePending': ('a' * 64, None)}
        resolver.turns[101] = turn
        with patch.object(runtime, 'broker_call', AsyncMock(side_effect=ConnectionError('offline'))) as calls:
            with self.assertRaises(ConnectionError):
                await resolver.prepare(profile(), event())
        self.assertEqual(calls.await_count, 1)
        self.assertEqual(calls.await_args.args[0], 'ingress.close')
        self.assertEqual(turn['closePending'], ('a' * 64, None))
        self.assertEqual(turn['inputId'], 'a' * 64)

    async def test_supervisor_retries_close_without_user_input(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        resolver.turns[101] = {'id': 'current', 'route': ('123', ''), 'inputId': 'a' * 64,
                               'closePending': ('a' * 64, None)}
        closed = asyncio.Event()
        async def broker_rpc(method, params, **kwargs):
            if method == 'ingress.profiles':
                return {'profiles': [profile()]}
            self.assertEqual(method, 'ingress.close')
            closed.set()
            return {'closed': True}
        bridge = NS(connect=AsyncMock(return_value=NS(call=AsyncMock())),
                    dispatch_inflight=0, known_turns=set())
        with patch.object(runtime, 'broker_call', side_effect=broker_rpc), patch.object(resolver, '_bridge', return_value=bridge):
            supervisor = asyncio.create_task(resolver._supervise())
            await asyncio.wait_for(closed.wait(), 2)
            supervisor.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await supervisor
        self.assertNotIn(101, resolver.turns)

    async def test_delayed_close_receipt_does_not_discard_new_input(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        entered, release = asyncio.Event(), asyncio.Event()
        async def broker_rpc(method, params, **kwargs):
            if method == 'ingress.close':
                entered.set()
                await release.wait()
                return {'closed': True}
            return {}
        incoming = event()
        incoming.media_urls, incoming._brai_identity_inputs = [], []
        with patch.object(runtime, 'broker_call', side_effect=broker_rpc):
            await resolver.prepare(profile(), incoming)
            closing = asyncio.create_task(resolver.end(profile(), None))
            await entered.wait()
            incoming.message_id, incoming.text = '56', 'new input'
            preparing = asyncio.create_task(resolver.prepare(profile(), incoming))
            release.set()
            await closing
            prepared = await preparing
            self.assertEqual(prepared['text'], 'new input')
            self.assertEqual(prepared['delivery_scope'], resolver.turns[101]['id'])

    async def test_cleanup_error_does_not_hide_original_admission_error(self):
        async def bad_prepare(_):
            raise PermissionError('synthetic admission error')
        async def bad_end(_):
            raise PermissionError('synthetic cleanup error')
        bridge = Bridge('owner', '123', 101, '/unused', AsyncMock(), bad_prepare, on_turn_end=bad_end)
        bridge.connect = AsyncMock(return_value=NS())
        incoming = event()
        incoming.source.platform = NS(value='telegram')
        incoming.source.user_id, incoming.source.is_bot = '123', False
        with self.assertLogs('identity.ingress', 'WARNING') as records:
            with self.assertRaisesRegex(PermissionError, 'synthetic admission error'):
                await bridge.dispatch(incoming)
        self.assertIn('identity_ingress_cleanup_failed', '\n'.join(records.output))
        self.assertNotIn('synthetic cleanup error', '\n'.join(records.output))

    async def test_old_completion_during_new_dispatch_cannot_close_new_turn(self):
        resolver = runtime.Resolver(NS())
        async def broker(method, params, **kwargs):
            return profile() if method == 'identity.resolve' else {'closed': True} if method == 'ingress.close' else {}
        incoming = event()
        incoming.media_urls, incoming._brai_identity_inputs = [], []
        incoming.source.user_id, incoming.source.is_bot = '123', False
        incoming.source.platform = NS(value='telegram')
        incoming.source.to_dict = lambda: {'platform': 'telegram', 'user_id': '123', 'chat_id': '123'}
        with patch.object(runtime, 'broker_call', AsyncMock(side_effect=broker)) as calls:
            bridge = await resolver(incoming.source)
            count = 0
            async def dispatch(method, params):
                nonlocal count
                count += 1
                if count == 2:
                    await bridge.turn_ended('owner', 'first')
                return {'accepted': True, 'turn_id': 'first' if count == 1 else 'second'}
            bridge.connect = AsyncMock(return_value=NS(call=dispatch))
            await bridge.dispatch(incoming)
            incoming.message_id = '56'
            await bridge.dispatch(incoming)
            self.assertEqual(resolver.turns[101]['workerTurnId'], 'second')
            self.assertEqual(bridge.known_turns, {'second'})
            self.assertFalse(any(call.args[0] == 'ingress.close' for call in calls.await_args_list))
            await bridge.turn_ended('owner', 'second')
            self.assertEqual(resolver.turns, {})
            self.assertEqual(sum(call.args[0] == 'ingress.close' for call in calls.await_args_list), 1)

    async def test_old_completion_during_prepare_keeps_new_admission(self):
        resolver = runtime.Resolver(NS())
        bridge = None
        preparing_second = False
        async def broker(method, params, **kwargs):
            if method == 'identity.resolve':
                return profile()
            if method == 'ingress.admit' and preparing_second:
                await bridge.turn_ended('owner', 'first')
            return {'closed': True} if method == 'ingress.close' else {}
        incoming = event()
        incoming.media_urls, incoming._brai_identity_inputs = [], []
        incoming.source.user_id, incoming.source.is_bot = '123', False
        incoming.source.platform = NS(value='telegram')
        incoming.source.to_dict = lambda: {'platform': 'telegram', 'user_id': '123', 'chat_id': '123'}
        with patch.object(runtime, 'broker_call', AsyncMock(side_effect=broker)) as calls:
            bridge = await resolver(incoming.source)
            count = 0
            async def dispatch(method, params):
                nonlocal count
                count += 1
                return {'accepted': True, 'turn_id': 'first' if count == 1 else 'second'}
            bridge.connect = AsyncMock(return_value=NS(call=dispatch))
            await bridge.dispatch(incoming)
            preparing_second = True
            incoming.message_id = '56'
            await bridge.dispatch(incoming)
            self.assertEqual(resolver.turns[101]['workerTurnId'], 'second')
            self.assertEqual(bridge.known_turns, {'second'})
            self.assertFalse(any(call.args[0] == 'ingress.close' for call in calls.await_args_list))
            await bridge.turn_ended('owner', 'second')
            self.assertEqual(resolver.turns, {})

    async def test_rejected_sender_cannot_close_current_owner_admission(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        current = {'id': 'current', 'route': ('123', '')}
        resolver.turns[101] = current
        prepare = AsyncMock()
        bridge = Bridge('owner', '123', 101, '/unused', AsyncMock(), prepare,
                        on_turn_end=lambda turn: resolver.end(profile(), turn))
        bridge.connect = AsyncMock()
        incoming = event()
        incoming.source.platform = NS(value='telegram')
        incoming.source.user_id, incoming.source.is_bot = '456', False
        with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
            with self.assertRaisesRegex(PermissionError, 'owner mismatch'):
                await bridge.dispatch(incoming)
        self.assertIs(resolver.turns[101], current)
        bridge.connect.assert_not_awaited()
        prepare.assert_not_awaited()
        broker.assert_not_awaited()

    async def test_connect_failure_cannot_close_existing_owner_admission(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        current = {'id': 'current', 'route': ('123', '')}
        resolver.turns[101] = current
        prepare = AsyncMock()
        bridge = Bridge('owner', '123', 101, '/unused', AsyncMock(), prepare,
                        on_turn_end=lambda turn: resolver.end(profile(), turn))
        bridge.connect = AsyncMock(side_effect=ConnectionError('Worker unavailable'))
        incoming = event()
        incoming.source.platform = NS(value='telegram')
        incoming.source.user_id, incoming.source.is_bot = '123', False
        with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
            with self.assertRaisesRegex(ConnectionError, 'Worker unavailable'):
                await bridge.dispatch(incoming)
        self.assertIs(resolver.turns[101], current)
        prepare.assert_not_awaited()
        broker.assert_not_awaited()

    async def test_prepare_failure_closes_new_admission_after_dispatch_started(self):
        resolver = runtime.Resolver(NS())
        self.addAsyncCleanup(resolver.close)
        async def prepare(incoming):
            resolver.turns[101] = {'id': 'prepared', 'route': ('123', '')}
            raise ValueError('Media rejected')
        bridge = Bridge('owner', '123', 101, '/unused', AsyncMock(), prepare,
                        on_turn_end=lambda turn: resolver.end(profile(), turn))
        bridge.connect = AsyncMock(return_value=NS(call=AsyncMock()))
        incoming = event()
        incoming.source.platform = NS(value='telegram')
        incoming.source.user_id, incoming.source.is_bot = '123', False
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'closed': True})) as broker:
            with self.assertRaisesRegex(ValueError, 'Media rejected'):
                await bridge.dispatch(incoming)
        self.assertEqual(resolver.turns, {})
        broker.assert_awaited_once_with('ingress.close', {'uid': 101, 'turnId': 'prepared'})

    async def test_delivery_ports_cannot_change_after_connection(self):
        original = AsyncMock()
        bridge = Bridge('owner', '123', 101, '/unused', AsyncMock(), None).configure_delivery(
            authorize_delivery=original, require_scope=True)
        bridge.peer = NS(closed=False)
        with self.assertRaisesRegex(RuntimeError, 'already connected'):
            bridge.configure_delivery(authorize_delivery=AsyncMock(), require_scope=False)
        self.assertIs(bridge.authorize_delivery, original)
        self.assertTrue(bridge.require_scope)


    async def test_one_or_unknown_account_result_never_claims_two_accounts_or_repeats_redemption(self):
        for accounts in [[{"name": "Анна Тест", "username": "anna"}], []]:
            with self.subTest(account_count=len(accounts)):
                update = NS(effective_message=NS(sender_chat=None, business_connection_id=None,
                            text="/start link_" + "c" * 43, message_thread_id=73),
                            effective_user=NS(id=456, is_bot=False),
                            effective_chat=NS(id=456, type="private"))
                adapter = NS(send=AsyncMock(return_value={"success": True, "message_id": "700"}))
                with patch.object(runtime, "broker_call", AsyncMock(return_value={
                        "user": {"id": "private-owner", "profileId": "private-profile"},
                        "accounts": accounts})) as broker:
                    self.assertFalse(await runtime.admit_update(update, adapter))
                broker.assert_awaited_once()
                adapter.send.assert_awaited_once()
                self.assertEqual(adapter.send.await_args.args[0], "456")
                self.assertEqual(adapter.send.await_args.kwargs,
                                 {"metadata": {"message_thread_id": 73}})
                text = adapter.send.await_args.args[1]
                for hidden in ["Оба аккаунта", "Аккаунт привязан", "private-owner",
                               "private-profile", "бесед", "c" * 43]:
                    self.assertNotIn(hidden, text)
                if accounts:
                    self.assertIn("Второй аккаунт не добавлен", text)
                    self.assertIn("Анна Тест", text)
                    self.assertIn("@anna", text)
                    self.assertIn("новую команду", text)
                    self.assertIn("со второго личного аккаунта", text)
                else:
                    self.assertIn("проверить список", text)
                    self.assertIn("Повторять команду не нужно", text)


class DraftDeliveryTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.native = NS(send_draft=AsyncMock(return_value={'success': True, 'message_id': None}),
                         supports_draft_streaming=lambda *args: True)
        self.resolver = runtime.Resolver(self.native)
        self.owner = {**profile(), 'profileId': 'profile'}
        self.route = ('123', '73')
        self.metadata = {'thread_id': '73', 'telegram_reply_to_message_id': 55,
                         'telegram_dm_topic_reply_fallback': True}
        self.resolver.ledger.admit(self.owner, self.route, self.metadata, '55')
        self.resolver.turns[101] = {'id': 'turn', 'route': self.route, 'metadata': self.metadata}
        self.bridge = Bridge('owner', '123', 101, '/unused',
            lambda owner, action, payload: self.resolver.deliver(self.owner, owner, action, payload), None).configure_delivery(
            authorize_delivery=lambda action, payload: self.resolver.authorize_delivery(self.owner, action, payload),
            require_scope=True)
        self.addAsyncCleanup(self.resolver.close)

    def draft(self, **fields):
        return {'chat_id': '123', 'draft_id': 17, 'content': 'Partial answer',
                'metadata': {'thread_id': '73', 'direct_messages_topic_id': 999}, **fields}

    async def test_native_draft_keeps_trusted_topic_and_has_no_delivered_message_id(self):
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={'suppressFinal': False})):
            receipt = await self.bridge.send('send_draft', self.draft(), scope_id='turn')
        self.assertTrue(receipt['success'])
        self.assertIsNone(receipt['message_id'])
        self.native.send_draft.assert_awaited_once_with(chat_id='123', draft_id=17,
            content='Partial answer', metadata=self.metadata)
        self.assertEqual(self.bridge.sent, set())
        self.assertEqual(self.resolver.ledger.db.execute('SELECT COUNT(*) FROM messages WHERE outgoing=1').fetchone()[0], 0)

    async def test_late_draft_cannot_become_proactive_or_switch_conversation(self):
        with patch.object(runtime, 'broker_call', AsyncMock()) as broker:
            with self.assertRaises(PermissionError):
                await self.bridge.send('send_draft', self.draft(), scope_id='expired')
            with self.assertRaises(PermissionError):
                await self.bridge.send('send_draft', self.draft(chat_id='999'), scope_id='turn')
        self.native.send_draft.assert_not_awaited()
        broker.assert_not_awaited()

    async def test_group_drafts_stay_disabled_even_for_known_owner_route(self):
        route = ('-55', '73')
        self.resolver.ledger.admit(self.owner, route, {'thread_id': '73'}, '56')
        self.resolver.turns[101] = {'id': 'turn', 'route': route}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            with self.assertRaisesRegex(PermissionError, 'owner private chat'):
                await self.bridge.send('send_draft', self.draft(chat_id='-55'), scope_id='turn')
        self.native.send_draft.assert_not_awaited()

    async def test_invalid_draft_or_raw_api_fields_never_reach_native(self):
        for fields in ({'draft_id': 0}, {'draft_id': True}, {'draft_id': '17'},
                       {'content': None}, {'content': 'x' * 65537}, {'api_kwargs': {}}, {'reply_markup': {}}):
            with self.subTest(fields=tuple(fields)):
                with self.assertRaises(RpcError):
                    await self.bridge.send('send_draft', self.draft(**fields), scope_id='turn')
        self.native.send_draft.assert_not_awaited()

    async def test_unavailable_native_api_returns_failure_for_stream_consumer_fallback(self):
        self.native.supports_draft_streaming = lambda *args: False
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={})):
            receipt = await self.bridge.send('send_draft', self.draft(), scope_id='turn')
        self.assertFalse(receipt['success'])
        self.native.send_draft.assert_not_awaited()

    async def test_proactive_draft_rechecks_auth_and_preserves_unknown_outcome(self):
        self.resolver.turns.clear()
        self.native.send_draft.return_value = {'success': False, 'error': 'Outcome unknown'}
        with patch.object(runtime, 'broker_call', AsyncMock(return_value=self.owner)) as broker:
            receipt = await self.bridge.send('send_draft', self.draft(), scope_id=None)
        self.assertFalse(receipt['success'])
        broker.assert_awaited_once_with('identity.resolve', {'telegramId': '123'})
        self.assertEqual(self.bridge.sent, set())
        self.native.send_draft.reset_mock()
        with patch.object(runtime, 'broker_call', AsyncMock(return_value={**self.owner, 'userId': 'other'})):
            with self.assertRaises(PermissionError):
                await self.bridge.send('send_draft', self.draft(), scope_id=None)
        self.native.send_draft.assert_not_awaited()
