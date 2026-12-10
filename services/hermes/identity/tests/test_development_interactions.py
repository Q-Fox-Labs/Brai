# ABOUTME: Проверяет показ и подтверждение ожидающих решений Codex на синтетических данных BB.
# ABOUTME: Подменяет транспорт SDK и не отправляет запросов живым тредам.
from copy import deepcopy
import json
from pathlib import Path
import unittest
from unittest.mock import AsyncMock, patch

from services.hermes.identity.development_interactions import DevelopmentInteractions


THREAD = 'thr_synthetic1'
PROJECT = 'proj_synthetic3'
INTERACTION = 'pint_synthetic2'
TOKEN = 'c' * 64
CLAIM = '/usr/local/bin/brai-dev-development-claim'
EXPECTED = {'expected_project_id': PROJECT, 'expected_prompt': f'Начальное поручение\n{CLAIM} {TOKEN}'}


def interaction(payload, *, index=INTERACTION, status='pending'):
    return {'id': index, 'threadId': THREAD, 'turnId': 'turn_fixture', 'providerId': 'codex',
            'providerThreadId': 'provider_fixture', 'providerRequestId': 'request_fixture',
            'origin': {'kind': 'provider', 'providerId': 'codex', 'providerThreadId': 'provider_fixture',
                       'providerRequestId': 'request_fixture'}, 'createdAt': 1234, 'expiresAt': None,
            'statusReason': None, 'resolvedAt': None, 'status': status, 'payload': payload, 'resolution': None}


def approval(subject, *, decisions=None, reason='Основание операции'):
    return {'kind': 'approval', 'subject': subject, 'reason': reason,
            'availableDecisions': ['allow_once', 'allow_for_session', 'deny'] if decisions is None else decisions}


def command(text='git status --short\n git diff -- name.py'):
    return {'kind': 'command', 'itemId': 'item_fixture', 'command': text, 'cwd': '/workspace/fixture',
            'actions': [{'type': 'read', 'command': 'cat name.py', 'path': 'name.py', 'name': 'name.py'}],
            'sessionGrant': {'network': {'enabled': True}, 'fileSystem': None}}


def plan(text='1. Первое\n2. Второе'):
    return {'kind': 'plan', 'itemId': 'plan_fixture', 'plan': text, 'planFilePath': '/plans/plan.md'}


def builtin_question():
    return {'id': INTERACTION, 'threadId': THREAD, 'turnId': None,
            'origin': {'kind': 'plugin', 'pluginId': 'ask-user-question', 'rendererId': 'ask-user-question'},
            'createdAt': 1234, 'expiresAt': None, 'statusReason': None, 'resolvedAt': None,
            'status': 'pending', 'resolution': None,
            'payload': {'kind': 'plugin', 'title': 'Документы', 'data': {'questions': [
                {'id': 'q0', 'prompt': 'Какой раздел документации прочитать?', 'shortLabel': 'Документы',
                 'multiSelect': False, 'allowFreeText': True, 'options': [
                    {'value': 'q0o0', 'label': 'Введение', 'description': 'Общий обзор'},
                    {'value': 'q0o1', 'label': 'Проверки', 'description': 'Порядок проверки'},
                 ]},
            ]}}}


QUESTIONS = {'kind': 'user_question', 'questions': [
    {'id': 'choice', 'prompt': 'Какой путь выбрать?', 'shortLabel': 'Путь', 'required': True,
     'multiSelect': False, 'allowFreeText': False,
     'options': [{'value': 'old', 'label': 'Старый путь'},
                 {'value': 'new', 'label': 'Новый путь', 'description': 'С отдельной проверкой.'}]},
    {'id': 'note', 'prompt': 'Есть комментарий?', 'required': False, 'multiSelect': False, 'allowFreeText': True},
]}


class DevelopmentInteractionsTest(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.client = DevelopmentInteractions(Path('/fixture/sdk.js'))
        self.row = interaction(approval(plan(), decisions=['allow_once', 'deny']))
        self.rows = [self.row]
        self.source = {'threadId': THREAD, 'providerId': 'codex',
                       'plugin': {'id': 'ask-user-question', 'enabled': True, 'status': 'running',
                                  'source': 'builtin:ask-user-question', 'provenance': 'builtin',
                                  'isOrphanedBuiltin': False}}
        first_turn = {'kind': 'turn', 'turnId': 'turn_fixture'}
        self.scope = {'threadId': THREAD, 'projectId': PROJECT, 'providerId': 'codex', 'closed': False,
                      'queued': False, 'events': [
                          {'threadId': THREAD, 'seq': 1, 'type': 'client/turn/requested', 'initial': True,
                           'requestId': 'creq_original'},
                          {'threadId': THREAD, 'seq': 2, 'type': 'turn/started', 'scope': first_turn},
                          {'threadId': THREAD, 'seq': 3, 'type': 'turn/input/accepted', 'scope': first_turn,
                           'requestId': 'creq_original'},
                      ]}
        self.authorize = AsyncMock(return_value=None)
        self.sdk = AsyncMock(side_effect=self.exchange)
        transport = patch.object(self.client, '_exchange', self.sdk)
        transport.start()
        self.addCleanup(transport.stop)

    async def exchange(self, method, args):
        if method == 'list':
            return deepcopy(self.rows)
        if method == 'get':
            return deepcopy(self.row)
        if method == 'questionSource':
            return deepcopy(self.source)
        if method == 'turnScope':
            self.assertEqual(args, {'threadId': THREAD, 'expectedPrompt': EXPECTED['expected_prompt']})
            return deepcopy(self.scope)
        if method == 'resolve':
            self.row['status'] = 'resolving'
            self.row['resolution'] = deepcopy(args['resolution'])
            return deepcopy(self.row)
        if method == 'respond':
            self.row['status'] = 'resolved'
            self.row['resolution'] = {'kind': 'plugin_submitted'}
            return deepcopy(self.row)
        raise AssertionError('Unexpected SDK method')

    async def show(self, *, token=None):
        views = await self.client.pending(THREAD, authorize=self.authorize, claim_token=token, **EXPECTED)
        self.assertEqual(len(views), 1)
        return views[0]

    async def resolve(self, view, decision, *, token=None):
        return await self.client.resolve(THREAD, view['interactionId'], view['requestHash'], decision,
                                         authorize=self.authorize, claim_token=token, **EXPECTED)

    def mutations(self):
        return [call.args[1] for call in self.sdk.await_args_list if call.args[0] in ('resolve', 'respond')]

    def use_builtin(self):
        self.row = builtin_question()
        self.rows = [self.row]

    async def test_list_exposes_full_pending_plan_and_context(self):
        self.rows.append(interaction(approval(command('old operation')), index='pint_previous', status='resolved'))
        view = await self.show()
        self.assertEqual((view['threadId'], view['interactionId'], view['turnId'], view['kind']),
                         (THREAD, INTERACTION, 'turn_fixture', 'plan'))
        self.assertEqual(view['choices'], ['allow_once', 'deny'])
        self.assertIn(self.row['payload']['subject']['plan'], view['text'])
        self.assertIn('/plans/plan.md', view['text'])
        self.assertIn('Основание операции', view['text'])
        self.assertRegex(view['requestHash'], r'^[0-9a-f]{64}$')
        self.authorize.assert_has_awaits([unittest.mock.call(), unittest.mock.call()])

    async def test_once_does_not_grant_permissions_and_cannot_repeat(self):
        view = await self.show()
        result = await self.resolve(view, {'decision': 'allow_once'})
        self.assertEqual(result, {'state': 'accepted', 'bbStatus': 'resolving'})
        expected = {'threadId': THREAD, 'interactionId': INTERACTION,
                    'resolution': {'decision': 'allow_once', 'grantedPermissions': None}}
        self.assertEqual(self.mutations(), [expected])
        with self.assertRaises(ValueError):
            await self.resolve(view, {'decision': 'allow_once'})
        self.assertEqual(self.mutations(), [expected])

    async def test_full_plan_can_be_denied(self):
        view = await self.show()
        self.assertIn('1. Первое\n2. Второе', view['text'])
        self.assertIn('/plans/plan.md', view['text'])
        result = await self.resolve(view, {'decision': 'deny'})
        self.assertEqual(result['state'], 'accepted')
        self.assertEqual(self.mutations()[0]['resolution'], {'decision': 'deny'})

    async def test_answers_are_bound_to_native_questions_and_choices(self):
        self.row['payload'] = deepcopy(QUESTIONS)
        view = await self.show()
        self.assertEqual(view['questions'], QUESTIONS['questions'])
        self.assertEqual(view['text'], '')
        invalid_decisions = [
            {'kind': 'user_answer', 'answers': {}},
            {'kind': 'user_answer', 'answers': {'choice': {'selected': ['absent']}}},
            {'kind': 'user_answer', 'answers': {'choice': {'selected': ['new', 'old']}}},
            {'kind': 'user_answer', 'answers': {'choice': {'freeText': 'Не вариант'}}},
        ]
        for decision in invalid_decisions:
            with self.assertRaises(ValueError):
                await self.resolve(view, decision)
        self.assertEqual(self.mutations(), [])
        answer = {'kind': 'user_answer', 'answers': {'choice': {'selected': ['new']},
                                                   'note': {'selected': [], 'freeText': 'Точный текст = значение'}}}
        self.assertEqual((await self.resolve(view, answer))['state'], 'accepted')
        self.assertEqual(self.mutations()[0]['resolution'], answer)

    async def test_builtin_question_uses_only_public_respond_with_the_exact_answer(self):
        self.use_builtin()
        view = await self.show()
        self.assertEqual(view['kind'], 'user_question')
        self.assertEqual(view['text'], '')
        self.assertTrue(view['questions'][0]['required'])
        decision = {'kind': 'user_answer', 'answers': {'q0': {'selected': ['q0o1']}}}
        for invalid in ({'decision': 'allow_once'}, {'kind': 'user_answer', 'answers': {}},
                        {'kind': 'user_answer', 'answers': {'q0': {'selected': ['q0o99']}}}):
            with self.assertRaises(ValueError):
                await self.resolve(view, invalid)
        self.assertEqual(await self.resolve(view, decision), {'state': 'accepted', 'bbStatus': 'resolved'})
        self.sdk.assert_awaited_with('respond', {'threadId': THREAD, 'interactionId': INTERACTION,
                                                 'value': {'answers': decision['answers']}})
        with self.assertRaises(ValueError):
            await self.resolve(view, decision)
        self.assertEqual(len(self.mutations()), 1)

    async def test_only_the_running_bundled_question_on_a_codex_thread_is_available(self):
        self.use_builtin()
        view = await self.show()
        decision = {'kind': 'user_answer', 'answers': {'q0': {'selected': [], 'freeText': 'Читать проверки'}}}
        original = deepcopy(self.source)
        for change in ({'threadId': 'thr_other'}, {'providerId': 'claude-code'},
                       {'plugin': {**original['plugin'], 'provenance': 'local'}},
                       {'plugin': {**original['plugin'], 'enabled': False}}):
            self.source = {**original, **change}
            self.assertEqual((await self.show())['choices'], [])
            with self.assertRaises(ValueError):
                await self.resolve(view, decision)
        self.source = original
        self.authorize.side_effect = [None, PermissionError('revoked fixture')]
        with self.assertRaises(PermissionError):
            await self.resolve(view, decision)
        self.assertEqual(self.mutations(), [])

    async def test_other_plugin_forms_and_questions_with_hidden_content_stay_in_bb(self):
        for origin in ({'kind': 'plugin', 'pluginId': 'provider-codex', 'rendererId': 'async-question'},
                       {'kind': 'plugin', 'pluginId': 'ask-user-question', 'rendererId': 'unverified-form'},
                       {'kind': 'plugin', 'pluginId': 'unverified-plugin', 'rendererId': 'ask-user-question'}):
            self.use_builtin()
            self.row['origin'] = origin
            self.assertEqual((await self.show())['choices'], [])
        self.assertNotIn('questionSource', [call.args[0] for call in self.sdk.await_args_list])
        self.use_builtin()
        self.row['payload']['data']['questions'][0]['options'][0]['preview'] = 'Контекст нативной формы'
        self.assertEqual((await self.show())['choices'], [])
        self.use_builtin()
        self.row['payload']['data']['questions'][0]['options'][0]['description'] = TOKEN
        view = await self.show(token=TOKEN)
        self.assertEqual(view['choices'], [])
        self.assertNotIn(TOKEN, json.dumps(view))

    async def test_builtin_question_refuses_changed_form_and_ambiguous_response_is_not_retried(self):
        self.use_builtin()
        old = await self.show()
        self.row['payload']['data']['questions'][0]['options'][1]['description'] = 'Другой контекст'
        new = await self.show()
        self.assertNotEqual(new['requestHash'], old['requestHash'])
        decision = {'kind': 'user_answer', 'answers': {'q0': {'selected': ['q0o1']}}}
        with self.assertRaises(ValueError):
            await self.resolve(old, decision)

        async def lose_response(method, args):
            response = await self.exchange(method, args)
            if method == 'respond':
                raise ConnectionError('lost acknowledgement')
            return response

        self.sdk.side_effect = lose_response
        self.assertEqual(await self.resolve(new, decision), {'state': 'outcome_unknown'})
        with self.assertRaises(ValueError):
            await self.resolve(new, decision)
        self.assertEqual(len(self.mutations()), 1)

    async def test_permission_plugin_and_file_change_without_patch_stay_in_bb(self):
        self.rows.clear()
        payloads = [approval({'kind': 'file_change', 'itemId': 'item', 'writeScope': '/repo'}),
                    approval({'kind': 'permission_grant', 'itemId': 'item', 'permissions': {'network': None}}),
                    approval({'kind': 'tool_use', 'itemId': 'item', 'tool': 'other'}),
                    {'kind': 'plugin/form', 'title': 'Форма', 'data': {'value': 'Содержимое плагина'}}]
        self.rows.extend(interaction(payload, index=f'pint_fixture{number}') for number, payload in enumerate(payloads))
        views = await self.client.pending(THREAD, authorize=self.authorize, **EXPECTED)
        self.assertEqual([view['kind'] for view in views], ['file_change', 'permission_grant', 'tool_use', 'unsupported'])
        for view in views:
            self.assertEqual(view['choices'], [])
            self.assertIsNone(view['requestHash'])
            self.assertIn('BB', view['text'])
        self.assertEqual(self.mutations(), [])

    async def test_changed_payload_or_revoked_owner_stops_submission(self):
        old = await self.show()
        self.row['payload']['subject']['plan'] = 'Другой план'
        with self.assertRaises(ValueError):
            await self.resolve(old, {'decision': 'allow_once'})
        view = await self.show()
        self.assertNotEqual(old['requestHash'], view['requestHash'])
        self.authorize.side_effect = [None, PermissionError('revoked fixture')]
        with self.assertRaises(PermissionError):
            await self.resolve(view, {'decision': 'allow_once'})
        self.assertEqual(self.mutations(), [])

    async def test_session_only_offer_cannot_turn_into_a_grant(self):
        self.row['payload']['availableDecisions'] = ['allow_for_session', 'deny']
        view = await self.show()
        self.assertEqual(view['choices'], ['deny'])
        for decision in ({'decision': 'allow_once'}, {'decision': 'allow_for_session'},
                         {'decision': 'deny', 'grantedPermissions': {'network': True}}):
            with self.assertRaises(ValueError):
                await self.resolve(view, decision)
        self.assertEqual(self.mutations(), [])

    async def test_host_command_and_claim_are_only_for_bb_operator(self):
        old = await self.show()
        for text in ('git status --short', f"/bin/bash -lc '{CLAIM} {TOKEN}'"):
            self.row['payload'] = approval(command(text), reason=f'Причина {TOKEN}')
            view = await self.show(token=TOKEN)
            self.assertEqual(view['choices'], [])
            self.assertIsNone(view['requestHash'])
            self.assertEqual(view['kind'], 'command')
            self.assertIn('оператор BB', view['text'])
            for hidden in (text, TOKEN, CLAIM, '/workspace/fixture', 'cat name.py', 'Причина'):
                self.assertNotIn(hidden, json.dumps(view, ensure_ascii=False))
            for decision in ('allow_once', 'deny'):
                with self.assertRaises(ValueError):
                    await self.resolve(old, {'decision': decision}, token=TOKEN)
        self.assertEqual(self.mutations(), [])

    async def test_secret_or_invisible_plan_cannot_be_partially_displayed(self):
        for text in (f'Детали {TOKEN}', 'echo API_KEY=fixture-secret', 'echo \'{"password": "fixture-secret"}\'',
                     'План \u202e name.py'):
            self.row['payload']['subject'] = plan(text)
            view = await self.show(token=TOKEN)
            self.assertEqual(view['choices'], [])
            self.assertIsNone(view['requestHash'])
            self.assertNotIn(text, view['text'])
        self.assertEqual(self.mutations(), [])

    async def test_unrecognized_plan_permission_fields_require_bb_operator(self):
        view = await self.show()
        self.row['payload']['subject']['sessionGrant'] = {'network': {'enabled': True}}
        self.assertEqual((await self.show())['choices'], [])
        with self.assertRaises(ValueError):
            await self.resolve(view, {'decision': 'allow_once'})
        self.assertEqual(self.mutations(), [])

    async def test_review_refusal_cannot_be_overridden_from_chat(self):
        view = await self.show()
        self.row['statusReason'] = 'refused by approval review'
        with self.assertRaises(ValueError):
            await self.resolve(view, {'decision': 'allow_once'})
        self.assertEqual((await self.show())['choices'], [])
        self.assertEqual(self.mutations(), [])

    async def test_failed_submit_returns_unknown_without_resending(self):
        view = await self.show()

        async def lost(method, args):
            response = await self.exchange(method, args)
            if method == 'resolve':
                raise ConnectionError('lost acknowledgement')
            return response

        self.sdk.side_effect = lost
        self.assertEqual(await self.resolve(view, {'decision': 'allow_once'}), {'state': 'outcome_unknown'})
        with self.assertRaises(ValueError):
            await self.resolve(view, {'decision': 'allow_once'})
        self.assertEqual(len(self.mutations()), 1)

    async def test_refuses_wrong_thread_and_malformed_operation_ids(self):
        view = await self.show()
        self.row['threadId'] = 'thr_different'
        with self.assertRaises(ValueError):
            await self.resolve(view, {'decision': 'allow_once'})
        with self.assertRaises(ValueError):
            await self.client.resolve(THREAD, '--help', 'c' * 64, {'decision': 'deny'}, authorize=self.authorize)
        self.assertEqual(self.mutations(), [])

    async def test_other_operator_inputs_and_the_next_turn_end_the_watch(self):
        view = await self.show()
        self.row['turnId'] = 'turn_operator'
        self.row['payload']['subject']['plan'] = 'Чужой текст оператора'
        self.assertEqual(await self.client.pending(THREAD, authorize=self.authorize, **EXPECTED), [])
        for event_type in ('client/turn/requested', 'turn/started', 'turn/completed', 'system/manager/user_message'):
            self.scope['events'].append({'threadId': THREAD, 'seq': 4, 'type': event_type})
            snapshot = await self.client.watch(THREAD, authorize=self.authorize, **EXPECTED)
            self.assertEqual(snapshot, {'state': 'finished'})
            self.assertNotIn('Чужой текст', json.dumps(snapshot, ensure_ascii=False))
            with self.assertRaises(ValueError):
                await self.resolve(view, {'decision': 'allow_once'})
            self.scope['events'].pop()
        self.assertEqual(self.mutations(), [])

    async def test_queued_operator_message_invalidates_a_builtin_question(self):
        self.use_builtin()
        view = await self.show()
        decision = {'kind': 'user_answer', 'answers': {'q0': {'selected': ['q0o1']}}}
        self.scope['queued'] = True
        self.assertEqual(await self.client.watch(THREAD, authorize=self.authorize, **EXPECTED), {'state': 'finished'})
        with self.assertRaises(ValueError):
            await self.resolve(view, decision)
        self.assertEqual(self.mutations(), [])

    async def test_launch_must_link_accepted_input_to_the_original_request(self):
        for change in ({'projectId': 'proj_other'}, {'closed': True}, {'providerId': 'claude-code'}):
            original = self.scope.copy()
            self.scope.update(change)
            self.assertEqual(await self.client.watch(THREAD, authorize=self.authorize, **EXPECTED),
                             {'state': 'finished'})
            self.scope = original
        self.scope['events'][-1]['requestId'] = 'creq_operator'
        self.assertEqual(await self.client.watch(THREAD, authorize=self.authorize, **EXPECTED), {'state': 'finished'})
        self.scope['events'] = []
        self.assertEqual(await self.client.watch(THREAD, authorize=self.authorize, **EXPECTED),
                         {'state': 'pending', 'interactions': []})


if __name__ == '__main__':
    unittest.main()
