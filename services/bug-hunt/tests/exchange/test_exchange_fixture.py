"""Сквозная приёмка добровольного обмена двух синтетических установок."""
import http.client
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

from exchange_fixture import Installation, hub


class ExchangeTest(unittest.TestCase):
    def test_replay_restart_privacy_and_local_decision(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            a = Installation(root/'a.db', 'fixture-a')
            b = Installation(root/'b.db', 'fixture-b')
            self.addCleanup(a.db.close)
            self.addCleanup(b.db.close)
            record = dict(component='web', defect='export_missing_line', version='fixture-1', state='confirmed', revision=1)
            canary = 'private-fixture-user-and-attachment'
            a.register('private-card-a', canary)
            b.register('private-card-b', 'Контрольная выгрузка B')
            with self.assertRaisesRegex(ValueError, 'opt-in'):
                a.share('private-card-a', record)
            a.consent(True)
            with self.assertRaisesRegex(ValueError, 'verification'):
                a.share('private-card-a', record)
            a.verify('private-card-a', 'Проверено на A. ' + canary)
            a.share('private-card-a', record)
            with hub(root/'hub.db') as port:
                stranger = http.client.HTTPConnection('127.0.0.1', port)
                try:
                    stranger.request('POST','/v1/pull','0',{'X-Fixture-Peer':'fixture-a','Authorization':'Bearer unknown'})
                    self.assertEqual(stranger.getresponse().status,403)
                finally:
                    stranger.close()
                with self.assertRaisesRegex(ValueError, '400'):
                    a.request(port, '/v1/publish', {**record, 'private_text': canary})
                with self.assertRaisesRegex(ValueError, '400'):
                    a.request(port, '/v1/publish', {**record, 'origin': 'fixture-b'})
                with self.assertRaisesRegex(ValueError, '400'):
                    a.request(port, '/v1/publish', {**record, 'defect': canary})
                with patch.object(b,'request', side_effect=AssertionError('disabled peer used network')):
                    b.sync(port)
                def lost_ack():
                    raise ConnectionError('lost acknowledgement')
                with self.assertRaises(ConnectionError):
                    a.sync(port, after_publish=lost_ack)
                self.assertEqual(a.db.execute('SELECT count(*) FROM outgoing').fetchone()[0], 1)
            # Оба сервиса остаются пригодны локально при недоступном узле.
            with self.assertRaises(OSError):
                a.sync(port)
            a.register('offline-card', 'Локальное обращение во время разрыва')
            a.db.close()
            a = Installation(root/'a.db', 'fixture-a')
            self.addCleanup(a.db.close)
            with hub(root/'hub.db') as port:
                a.sync(port)
                with self.assertRaisesRegex(ValueError,'revision conflict'):
                    a.share('private-card-a',{**record,'state':'fixed'})
                b.consent(True)
                b.sync(port)
                b.sync(port)
                self.assertEqual(b.db.execute('SELECT count(*) FROM received').fetchone()[0], 1)
                self.assertIsNone(b.db.execute('SELECT verification FROM local_cases').fetchone()[0])
                with self.assertRaisesRegex(ValueError, '409'):
                    a.request(port, '/v1/publish', {**record, 'state': 'fixed'})
                b.verify('private-card-b','Проверено независимо на B')
                b.share('private-card-b',record)
                b.sync(port)
                a.sync(port)
                self.assertEqual(a.db.execute('SELECT origin FROM received').fetchone()[0], 'fixture-b')
                for rev in (3,2):
                    a.share('private-card-a',{**record,'revision':rev,'state':'fixed' if rev==3 else 'confirmed'})
                    a.sync(port)
                b.sync(port)
                origin, revision, body = b.db.execute('SELECT origin,revision,body FROM received').fetchone()
                self.assertEqual((origin,revision,json.loads(body)['state']),('fixture-a',3,'fixed'))
                self.assertEqual(b.db.execute('SELECT verification FROM local_cases').fetchone()[0],'Проверено независимо на B')
                a.share('private-card-a',{**record,'revision':4})
                a.share('private-card-a',{**record,'revision':5})
                control=Installation(root/'a.db','fixture-a')
                try:
                    transmit=a.request
                    def revoke_during_request(port, path, data):
                        control.register('concurrent-local-card', 'Частные данные при неполадке узла')
                        control.consent(False)
                        return transmit(port,path,data)
                    with patch.object(a,'request',side_effect=revoke_during_request):
                        a.sync(port)
                finally:
                    control.db.close()
                self.assertEqual(a.db.execute('SELECT count(*) FROM outgoing').fetchone()[0],0)
            with sqlite3.connect(root/'hub.db') as db:
                self.assertEqual(db.execute('SELECT count(*) FROM events').fetchone()[0],5)
                self.assertEqual(db.execute('SELECT count(DISTINCT product) FROM events').fetchone()[0],1)
                exported = '\n'.join(db.iterdump())
                self.assertNotIn(canary,exported)
                self.assertNotIn('private-card',exported)
