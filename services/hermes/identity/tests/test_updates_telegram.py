# ABOUTME: Проверяет личные команды и отправку уведомлений без обращений к настоящим чатам.
# ABOUTME: Подтверждения связаны с аккаунтом, ботом, темой, поколением профиля и квитанцией отправки.
import os
from datetime import timedelta
from pathlib import Path
import sys
from types import SimpleNamespace as NS
import unittest
from unittest.mock import AsyncMock, Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from identity import telegram_runtime, updates_telegram as updates
from identity.broker import Broker

_TICKET = 'b'*32
_PROFILE = dict(uid=1200, userId='person', profileId='p', generation=3, role='admin',
                telegramId='33', authorTelegramId='33')
_QUESTION = 'Перейти на новую основную версию?\n\nОтветьте «Подтверждаю» на это сообщение.\n\nРешение Brai ' + _TICKET


def incoming(text, **changes):
    """Построить входящее сообщение в заданной личной теме."""
    message = NS(**{'message_id':10, 'chat':NS(type='private', id=33), 'from_user':NS(id=33, is_bot=False),
                    'text':text, 'message_thread_id':7, 'is_topic_message':True, **changes})
    return NS(message=message, effective_message=message, effective_chat=message.chat,
              effective_user=message.from_user, update_id=91)


class Updates(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        class Rejected(Exception):
            pass
        class RetryAfter(Exception):
            retry_after = timedelta(seconds=3)
        self.rejected = Rejected
        self.temporary = RetryAfter
        self.enterContext(patch.dict(sys.modules, {
            'telegram.constants':NS(MessageLimit=NS(MAX_TEXT_LENGTH=4096)),
            'telegram.error':NS(BadRequest=Rejected, Forbidden=Rejected, RetryAfter=RetryAfter),
        }))
        self.enterContext(patch.dict(os.environ, {'BRAI_UPDATES_ENABLED':'1'}))
        self.bot = NS(id=5, send_message=AsyncMock(side_effect=lambda **options:NS(
            message_id=22, chat_id=options['chat_id'], message_thread_id=options.get('message_thread_id'))))
        self.adapter = NS(_bot=self.bot)
        self.resolver = NS(adapter=self.adapter, closed=False, release_gate=None, mirror=None,
            journal=NS(chat_state=Mock(return_value={'paused':False}), incoming=Mock(), chat_admission=Mock(return_value=True)))
        self.actions = []
        self.broker = AsyncMock(side_effect=self.request)

    async def request(self, method, params, **kwargs):
        if method == 'ingress.resolve-known':
            self.assertEqual(params, {'telegramId':'33'})
            return {'state':'known', 'profile':_PROFILE}
        if method == 'identity.resolve':
            return {**_PROFILE, 'telegramId':params['telegramId']}
        self.assertEqual(method, 'ingress.updates')
        self.assertEqual(params['generation'], 3)
        action = params['input']
        self.actions.append(action)
        return {'pull':{'id':'notice', 'telegramId':'34'}, 'claim':{'text':'Новость','attempt':1},
                'propose':{'text':_QUESTION}, 'news':{'text':'Новости'}}.get(action['op'], {'ok':True})

    def test_full_number_and_window(self):
        for text, result in [
                ('Установить 3.4.176h5', {'action':'install','version':'3.4.176h5'}),
                ('Перейти на 4.0.185', {'action':'upgrade','version':'4.0.185'}),
                ('Отложить 3.4.176', {'action':'defer','version':'3.4.176'}),
                ('Окно обновлений 22:40–03:01 UTC', {'action':'window','window':[1360,181]}),
                ('Включить автообновление', {'action':'enable'})]:
            self.assertEqual(updates.command(incoming(text), self.bot)['choice'],result)
        for text in ('Установить 3.4', 'Установить 3.4h5', 'Установить 3.4.176h0',
                     'Включить автообновление при возможности', 'Окно обновлений 25:40–03:01 UTC'):
            self.assertIsNone(updates.command(incoming(text), self.bot))

    def test_first_party_same_topic_only(self):
        parent = incoming(_QUESTION, from_user=NS(is_bot=True, id=5), message_id=22).message
        action = updates.command(incoming('Подтверждаю', reply_to_message=parent), self.bot)
        self.assertEqual(action, {'op':'confirm','requestId':'5:7:10','ticket':_TICKET,'promptId':'5:7:22'})
        for changes in ({'message_thread_id':9}, {'forward_origin':object()}, {'edit_date':object()},
                        {'entities':[NS(type='blockquote')]}, {'chat':NS(type='group',id=33)},
                        {'sender_chat':object()}, {'business_connection_id':'business'}, {'via_bot':object()},
                        {'from_user':NS(id=42,is_bot=False)}):
            self.assertIsNone(updates.command(incoming('Подтверждаю',reply_to_message=parent,**changes),self.bot))
        parent.from_user.id=9
        self.assertIsNone(updates.command(incoming('Подтверждаю', reply_to_message=parent),self.bot))

    async def test_admission_swallows_command_and_binds_real_receipt(self):
        with patch.dict(telegram_runtime._resolvers, {id(self.adapter):self.resolver}), \
                patch.object(telegram_runtime, 'broker_call', self.broker):
            self.assertFalse(await telegram_runtime.admit_update(incoming('Перейти на 4.0.185'), self.adapter))
        self.assertEqual([item['op'] for item in self.actions], ['propose','bind'])
        self.assertEqual(self.actions[-1]['promptId'],'5:7:22')
        self.assertEqual(self.bot.send_message.call_args.kwargs['message_thread_id'],7)
        self.assertIsNone(self.bot.send_message.call_args.kwargs['parse_mode'])
        self.assertTrue(updates._chunks('я🌎'*6000+_QUESTION)[-1].endswith(_TICKET))

    async def test_forbidden_sender_cannot_request_an_update(self):
        broker = AsyncMock(return_value={'state':'forbidden'})
        with patch.dict(telegram_runtime._resolvers, {id(self.adapter):self.resolver}), \
                patch.object(telegram_runtime, 'broker_call', broker):
            self.assertFalse(await telegram_runtime.admit_update(incoming('Установить 3.5.181'), self.adapter))
        broker.assert_awaited_once_with('ingress.resolve-known', {'telegramId':'33'})
        self.resolver.journal.incoming.assert_not_called()
        self.bot.send_message.assert_not_awaited()

    async def test_disabled_client_leaves_news_question_to_ordinary_dialogue(self):
        with patch.dict(telegram_runtime._resolvers, {id(self.adapter):self.resolver}), \
                patch.object(telegram_runtime, 'broker_call', self.broker), \
                patch.dict(os.environ, {'BRAI_UPDATES_ENABLED':'0'}):
            self.assertTrue(await telegram_runtime.admit_update(incoming('Что нового?'), self.adapter))
        self.broker.assert_awaited_once_with('ingress.resolve-known', {'telegramId':'33'})
        self.bot.send_message.assert_not_awaited()

    async def test_sends_to_active_account_after_pause(self):
        self.resolver.journal.chat_state.return_value = {'paused':True}
        await updates.deliver(self.resolver, self.broker, [_PROFILE])
        self.assertEqual(self.actions,[{'op':'pull'}])
        self.resolver.journal.chat_state.return_value = {'paused':False}
        await updates.deliver(self.resolver, self.broker, [_PROFILE])
        self.assertEqual(self.bot.send_message.call_args.kwargs['chat_id'],34)
        self.assertEqual(self.actions[-1],{'op':'ack','id':'notice','attempt':1,'outcome':'sent','messageId':'22'})
        self.resolver.release_gate=NS(operation='install')
        await updates.deliver(self.resolver, self.broker, [_PROFILE])
        self.bot.send_message.assert_awaited_once()

    async def test_retry_only_before_first_part(self):
        self.bot.send_message.side_effect = self.temporary()
        await updates.deliver(self.resolver, self.broker, [_PROFILE])
        self.assertEqual(self.actions[-1],{'op':'ack','id':'notice','attempt':1,'outcome':'retry','retryAfterMs':3000})
        self.actions.clear()
        self.bot.send_message.side_effect = [NS(message_id=23,chat_id=34,message_thread_id=None),self.temporary()]
        with patch.object(updates, '_chunks', return_value=['первая','вторая']):
            await updates.deliver(self.resolver, self.broker, [_PROFILE])
        self.assertEqual(self.bot.send_message.await_count,3)
        self.assertEqual([item['op'] for item in self.actions],['pull','claim'])

    async def test_unknown_receipt_is_not_reported_as_sent_or_rejected(self):
        self.bot.send_message.side_effect = TimeoutError('test')
        await updates.deliver(self.resolver, self.broker, [_PROFILE])
        self.assertEqual([item['op'] for item in self.actions], ['pull','claim'])
        self.bot.send_message.side_effect = self.rejected()
        await updates.deliver(self.resolver, self.broker, [_PROFILE])
        self.assertEqual(self.actions[-1]['outcome'],'rejected')

    async def test_caller_uid_and_generation(self):
        control = NS(call=AsyncMock(return_value={'id':None}))
        broker = Broker({'registryPath':'unused','ingressUid':991,'stagingRoot':'unused'},control)
        broker.authorize = AsyncMock(return_value=_PROFILE)
        params = {k:_PROFILE[k] for k in ('uid','userId','profileId','generation')}
        params['input'] = {'op':'pull'}
        for uid in (0, 1200):
            with self.assertRaises(PermissionError):
                await broker.call(uid, 'ingress.updates', params)
        with self.assertRaises(PermissionError):
            await broker.call(991, 'ingress.updates', {**params,'generation':4})
        control.call.assert_not_awaited()
        self.assertEqual(await broker.call(991,'ingress.updates',params), {'id':None})
        control.call.assert_awaited_once_with('updates.profile',params)
