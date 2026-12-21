# ABOUTME: Проверяет границы передачи контекста памяти в Hermes 1.
# ABOUTME: Вызывает настоящий MemoryManager только в изолированном тестовом движке.
import os
from pathlib import Path
import unittest
from unittest.mock import Mock, patch


@unittest.skipUnless(os.environ.get('BRAI_NATIVE_ENGINE') and
                     (Path(os.environ.get('BRAI_NATIVE_ENGINE', '')) / 'agent/memory_caller_scope.py').is_file(),
                     'Нужна тестовая сборка Hermes 1')
class MemoryScopeTests(unittest.TestCase):
    def setUp(self):
        from agent.memory_manager import MemoryManager
        self.manager = MemoryManager()
        self.provider = Mock()
        self.provider.name = 'memos-rest'
        self.provider.get_tool_schemas.return_value = []
        self.manager.add_provider(self.provider)

    def test_no_other_profile_or_child_access(self):
        for mode in ('other', 'subagent'):
            with self.subTest(mode=mode):
                self.manager._bound_scope = {'hermes_home': '/other'} if mode == 'other' else None
                self.manager._agent_context = mode
                self.manager.on_turn_start(1, 'test', memory_dialogue=[{'role': 'user', 'content': 'test'}])
                self.assertEqual(self.manager.prefetch_all('test'), '')
                self.assertEqual(self.manager.describe_recall(), '')
                self.provider.on_turn_start.assert_not_called()
                self.provider.prefetch.assert_not_called()
                self.provider.recall_status.assert_not_called()

    def test_transcript_is_scrubbed_without_modifying_input(self):
        history = [{'role': 'user', 'content': 'synthetic private value'}]
        with patch('agent.memory_manager._scrub', side_effect=lambda value, **kw: value.replace('private', 'masked')):
            self.manager.on_turn_start(1, 'current', previous_message='private', memory_dialogue=history)
        kwargs = self.provider.on_turn_start.call_args.kwargs
        self.assertEqual(kwargs['previous_message'], 'masked')
        self.assertEqual(kwargs['memory_dialogue'][0]['content'], 'synthetic masked value')
        self.assertEqual(history[0]['content'], 'synthetic private value')

    def test_failed_skill_setting_does_not_claim_success(self):
        from hermes_cli import cli_commands_mixin as cli
        from hermes_cli.write_approval_commands import _set_approval

        def save(enabled):
            return cli.CLICommandsMixin._save_write_approval(None, 'skills', enabled)

        with patch.object(cli, '_save', return_value=False) as writer:
            result = _set_approval('skills', ['on'], save)
        writer.assert_called_once_with('skills.write_approval', True)
        self.assertIn('was not changed', result)
