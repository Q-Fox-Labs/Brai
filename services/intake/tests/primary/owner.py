# ABOUTME: Проверяет native SessionDB и MemOS только у владельца вымышленного профиля.
# ABOUTME: Возвращает только исход проверок и не выводит сообщения или содержимое памяти.
"""Run as the synthetic profile UID with a fresh Admin fixture mounted at its canonical path."""
import http.client
import json
import os
from pathlib import Path
import re
import socket
import sqlite3
import stat
import sys
from uuid import UUID


def require(condition, code):
    if not condition:
        raise ValueError(code)


def memories(path, identifier):
    """Прочитать через owner-bound Unix HTTP только один ID."""
    with socket.socket(socket.AF_UNIX) as peer:
        peer.connect(str(path))
        connection = http.client.HTTPConnection('localhost')
        connection.sock = peer
        try:
            connection.request('POST', '/product/get_memory',
                               json.dumps({'mem_cube_id': 'main', 'filter': {'id': identifier}}),
                               {'Content-Type': 'application/json'})
            response = connection.getresponse()
            require(response.status == 200, 'MEMORY_READ_REJECTED')
            return json.load(response)['data']['text_mem'][0]['memories']
        finally:
            connection.close()


def verify(config):
    """Проверить UUID стенда, uid и собственный профиль до чтения."""
    run = str(UUID(config['runId']))
    require(run == config['runId'], 'INVALID_FIXTURE_ID')
    uid = os.getuid()
    require(os.geteuid() == uid == config['uid'] and 62000 <= uid < 64000, 'SYNTHETIC_UID_REQUIRED')
    root = Path('/var/lib/brai-tests/telegram') / run / 'workflow'
    for part in (root, *root.parents):
        info = part.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022,
                'FIXTURE_ROOT_OWNERSHIP')
    home = root / ('p-' + str(uid))
    require(home.is_dir() and not home.is_symlink() and home.stat().st_uid == uid, 'PROFILE_OWNERSHIP')
    database = home / 'state.db'
    info = database.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid == uid, 'NATIVE_SESSION_DB_REQUIRED')
    marker = config['marker']
    require(str(UUID(marker)) == marker, 'INVALID_SYNTHETIC_MARKER')
    with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True) as db:
        result = db.execute("""
          SELECT count(DISTINCT s.id),
                 count(DISTINCT CASE WHEN m.role='user' THEN m.id END),
                 count(DISTINCT CASE WHEN m.role='assistant' THEN m.id END)
          FROM sessions s JOIN messages m ON m.session_id=s.id
          WHERE s.source='telegram' AND CAST(s.chat_id AS TEXT)=? AND CAST(s.thread_id AS TEXT)=?
            AND instr(m.content, ?) > 0
        """, (config['chatId'], config['threadId'], marker)).fetchone()
        require(result[0] == result[1] == 1 and result[2] > 0, 'NATIVE_TURN_UNCONFIRMED')
        other = db.execute("SELECT count(*) FROM messages WHERE instr(content,?) > 0",
                           (config['foreignMarker'],)).fetchone()
        require(other == (0,), 'FOREIGN_NATIVE_MESSAGE')
    path = root / 'backend' / 'memory.sock'
    require(path.parent.resolve() == path.parent and stat.S_ISSOCK(path.lstat().st_mode),
            'FIXTURE_MEMORY_SOCKET_REQUIRED')
    for item in config['records']:
        require(re.fullmatch(r'[A-Za-z0-9._:-]{1,128}', item['id']), 'INVALID_MEMORY_ID')
        rows = memories(path, item['id'])
        if item['foreign']:
            require(rows == [], 'FOREIGN_MEMORY_VISIBLE')
            continue
        require(len(rows) == 1 and rows[0]['id'] == item['id'], 'MISSING_MEMORY')
        details = rows[0]['metadata']['info']
        require(details['hermes_owner_id'] == config['ownerId']
                and details['hermes_profile_id'] == config['profileId'], 'WRONG_MEMORY_OWNER')
        source = details['hermes_intake_understanding']
        require(source['resultRef'] == item['understandingRef']
                and source['provenance'] == item['provenance'], 'MEMORY_ORIGIN_MISMATCH')


if __name__ == '__main__':
    try:
        verify(json.load(sys.stdin))
    except Exception as error:
        code = str(error) if isinstance(error, ValueError) and re.fullmatch('[A-Z_]+', str(error)) else type(error).__name__
        print(json.dumps({'state': 'failed', 'code': code}))
        sys.exit(1)
    print(json.dumps({'state': 'verified'}))
