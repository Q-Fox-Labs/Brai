# ABOUTME: Проверяет границы тестовой привязки входа к ходу и маршруту.
# ABOUTME: Не запускает worker и не использует рабочие профили или Telegram.
import unittest

from identity.tests.delivery_faults import FixtureAdmissions


class TestFixtureAdmissions(unittest.TestCase):
    def setUp(self):
        self.fixture = FixtureAdmissions(42, '123')
        self.admission = {'expectedUid': 42, 'turnId': 'turn', 'inputId': 'input',
                          'telegramId': '123', 'chatId': '123', 'privateChat': True, 'threadId': 11}
        self.binding = {'uid': 42, 'turnId': 'turn', 'inputId': 'input', 'deliveryId': 'delivery'}

    def test_rejects_changed_route_even_for_duplicate_input(self):
        self.fixture.admit(self.admission)
        for field, value in (('telegramId', '456'), ('chatId', '456'),
                             ('privateChat', False), ('threadId', 12), ('turnId', 'other')):
            with self.subTest(field=field), self.assertRaises(PermissionError):
                self.fixture.admit({**self.admission, field: value})

    def test_first_admission_rejects_unknown_account_or_uid(self):
        for field, value in (('telegramId', '456'), ('expectedUid', 43)):
            with self.subTest(field=field), self.assertRaises(PermissionError):
                self.fixture.admit({**self.admission, field: value})
        self.fixture.admit(self.admission)

    def test_binding_stays_on_original_input_until_close(self):
        self.fixture.admit(self.admission)
        self.assertEqual(self.fixture.bind(self.binding), {'bound': True})
        self.fixture.admit(self.admission)
        for field, value in (('uid', 43), ('turnId', 'other'), ('inputId', 'other'), ('deliveryId', 'other')):
            with self.subTest(field=field), self.assertRaises(PermissionError):
                self.fixture.bind({**self.binding, field: value})
        self.fixture.close({'uid': 42, 'turnId': 'turn', 'inputId': 'input'})
        with self.assertRaises(PermissionError):
            self.fixture.bind(self.binding)
        self.assertEqual(self.fixture.close({'uid': 42, 'turnId': 'turn'}), {'closed': True})

    def test_new_input_same_turn_invalidates_old_binding(self):
        self.fixture.admit(self.admission)
        self.fixture.bind(self.binding)
        self.fixture.admit({**self.admission, 'inputId': 'next'})
        with self.assertRaises(PermissionError):
            self.fixture.bind(self.binding)
        self.assertEqual(self.fixture.bind({**self.binding, 'inputId': 'next', 'deliveryId': 'next'}), {'bound': True})


if __name__ == '__main__':
    unittest.main()
