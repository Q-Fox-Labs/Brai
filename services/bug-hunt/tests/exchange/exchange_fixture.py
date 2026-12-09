"""Две синтетические установки, SQLite-журнал узла и добровольный обмен по loopback."""
import contextlib
import hashlib
import http.client
import json
import sqlite3
from http.server import BaseHTTPRequestHandler, HTTPServer
from threading import Thread

# Значения принадлежат тестовому каталогу. Свободный текст карточки в него не входит.
PEERS = {'fixture-a': 'synthetic-ticket-a', 'fixture-b': 'synthetic-ticket-b'}
PRODUCT = {'web': {'export_missing_line'}, 'timer': {'elapsed_label_incorrect'}}
VERSIONS = {'fixture-1', 'fixture-2'}
STATES = {'confirmed', 'fixed'}


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(',', ':'))


def validate(record):
    if not isinstance(record, dict) or set(record) != {'component', 'defect', 'version', 'state', 'revision'}:
        raise ValueError('unexpected record fields')
    if (record['component'] not in PRODUCT or record['defect'] not in PRODUCT[record['component']]
            or record['version'] not in VERSIONS or record['state'] not in STATES
            or type(record['revision']) is not int or record['revision'] < 1):
        raise ValueError('unknown catalog value')


def key(record):
    return hashlib.sha256(encode([record['component'], record['defect'], record['version']]).encode()).hexdigest()


@contextlib.contextmanager
def hub(database):
    with sqlite3.connect(database) as db:
        db.execute('CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, origin TEXT, product TEXT, rev INTEGER, body TEXT, UNIQUE(origin,product,rev))')

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def reply(self, status, value):
            body = encode(value).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            origin = self.headers.get('X-Fixture-Peer')
            if origin not in PEERS or self.headers.get('Authorization') != 'Bearer ' + PEERS[origin]:
                return self.reply(403, {})
            try:
                data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                with sqlite3.connect(database) as db:
                    if self.path == '/v1/publish':
                        validate(data)
                        identity = (origin, key(data), data['revision'])
                        prior = db.execute('SELECT body FROM events WHERE origin=? AND product=? AND rev=?', identity).fetchone()
                        if prior and prior[0] != encode(data):
                            return self.reply(409, {})
                        db.execute('INSERT OR IGNORE INTO events(origin,product,rev,body) VALUES(?,?,?,?)', (*identity, encode(data)))
                        db.commit()
                        return self.reply(200, {'accepted': True})
                    if self.path == '/v1/pull' and type(data) is int and data >= 0:
                        rows = db.execute('SELECT seq,origin,body FROM events WHERE seq>? ORDER BY seq', (data,))
                        return self.reply(200, [[n, peer, json.loads(body)] for n, peer, body in rows])
            except (ValueError, TypeError, KeyError):
                pass
            self.reply(400, {})

    server = HTTPServer(('127.0.0.1', 0), Handler)
    thread = Thread(target=server.serve_forever)
    thread.start()
    try:
        yield server.server_port
    finally:
        server.shutdown()
        thread.join()
        server.server_close()


class Installation:
    def __init__(self, path, origin):
        if origin not in PEERS:
            raise ValueError('fixture identity required')
        self.origin = origin
        self.db = sqlite3.connect(path)
        self.db.executescript("""
          CREATE TABLE IF NOT EXISTS settings(singleton INTEGER PRIMARY KEY CHECK(singleton=1), enabled INTEGER, cursor INTEGER, epoch INTEGER);
          INSERT OR IGNORE INTO settings VALUES(1,0,0,0);
          CREATE TABLE IF NOT EXISTS local_cases(id TEXT PRIMARY KEY, private_text TEXT, verification TEXT);
          CREATE TABLE IF NOT EXISTS versions(product TEXT, revision INTEGER, body TEXT, PRIMARY KEY(product,revision));
          CREATE TABLE IF NOT EXISTS outgoing(product TEXT, revision INTEGER, body TEXT, PRIMARY KEY(product,revision));
          CREATE TABLE IF NOT EXISTS received(origin TEXT, product TEXT, revision INTEGER, body TEXT, PRIMARY KEY(origin,product));
        """)

    def consent(self, enabled):
        with self.db:
            self.db.execute('UPDATE settings SET enabled=?,epoch=epoch+1 WHERE enabled<>?', (bool(enabled),bool(enabled)))
            if not enabled:
                self.db.execute('DELETE FROM outgoing')

    def register(self, card, private_text):
        with self.db:
            self.db.execute('INSERT INTO local_cases VALUES(?,?,NULL)', (card, private_text))

    def verify(self, card, observation):
        with self.db:
            self.db.execute('UPDATE local_cases SET verification=? WHERE id=?', (observation, card))

    def share(self, card, record):
        validate(record)
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            if not self.db.execute('SELECT enabled FROM settings').fetchone()[0]:
                raise ValueError('opt-in required')
            if not self.db.execute('SELECT 1 FROM local_cases WHERE id=? AND verification IS NOT NULL', (card,)).fetchone():
                raise ValueError('local verification required')
            old = self.db.execute('SELECT body FROM versions WHERE product=? AND revision=?', (key(record), record['revision'])).fetchone()
            if old and old[0] != encode(record):
                raise ValueError('revision conflict')
            fields = (key(record),record['revision'],encode(record))
            self.db.execute('INSERT OR IGNORE INTO versions VALUES(?,?,?)', fields)
            self.db.execute('INSERT OR IGNORE INTO outgoing VALUES(?,?,?)', fields)

    def request(self, port, path, value):
        conn = http.client.HTTPConnection('127.0.0.1', port)
        try:
            conn.request('POST', path, encode(value), {'X-Fixture-Peer': self.origin, 'Authorization': 'Bearer '+PEERS[self.origin]})
            response = conn.getresponse()
            if response.status != 200:
                raise ValueError('hub returned '+str(response.status))
            return json.load(response)
        finally:
            conn.close()

    def sync(self, port, after_publish=None):
        def still_enabled(epoch):
            return self.db.execute('SELECT 1 FROM settings WHERE enabled=1 AND epoch=?',(epoch,)).fetchone()

        epoch, = self.db.execute('SELECT epoch FROM settings').fetchone()
        while True:
            # Выбор следующей отправки и отзыв упорядочены. Сеть работает вне локальной транзакции.
            with self.db:
                self.db.execute('BEGIN IMMEDIATE')
                if not still_enabled(epoch):
                    return
                row = self.db.execute('SELECT product,revision,body FROM outgoing ORDER BY revision,product LIMIT 1').fetchone()
                if row is None:
                    break
                product, revision, body = row
            if self.request(port, '/v1/publish', json.loads(body)) != {'accepted': True}:
                raise ValueError('invalid receipt')
            if after_publish:
                after_publish()
            with self.db:
                self.db.execute('BEGIN IMMEDIATE')
                if not still_enabled(epoch):
                    return
                self.db.execute('DELETE FROM outgoing WHERE product=? AND revision=?', (product,revision))
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            if not still_enabled(epoch):
                return
            cursor, = self.db.execute('SELECT cursor FROM settings').fetchone()
        rows = self.request(port, '/v1/pull', cursor)
        with self.db:
            self.db.execute('BEGIN IMMEDIATE')
            if not still_enabled(epoch):
                return
            for seq, origin, record in rows:
                validate(record)
                if origin not in PEERS or type(seq) is not int or seq <= cursor:
                    raise ValueError('invalid receipt sequence')
                if origin != self.origin:
                    self.db.execute("""INSERT INTO received VALUES(?,?,?,?) ON CONFLICT(origin,product)
                      DO UPDATE SET revision=excluded.revision,body=excluded.body WHERE excluded.revision>received.revision""",
                      (origin,key(record),record['revision'],encode(record)))
                cursor = seq
            self.db.execute('UPDATE settings SET cursor=max(cursor,?)', (cursor,))
