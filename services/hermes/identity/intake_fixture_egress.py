# ABOUTME: Допускает подготовленный синтетический запрос внутри действующего подписочного egress DEV.
# ABOUTME: Зафиксированный run, настоящий peer UID и проверка текущего Auth ограничивают отдельный socket.
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat

LISTENER = Path('/run/brai-intake-fixture/egress.sock')
SCOPE = LISTENER.parent / 'enrollment.json'
STANDS = Path('/var/lib/brai-tests/telegram')
UUID = re.compile(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}')
# Полные HTTP body: статичная двухцветная PNG и саммари известного предложения.
# Подпись/адрес/реальная пользовательская картинка/произвольный prompt меняют digest.
BODIES = {
    '8f6e3fe5d2dbb0f01f41324cbbe458051b83e5a371069686a921973ac8347648': 'image',
    '663006c872dc3bbd50d6ead42454e1371b45fe4b23164fec5c1d949d39727752': 'summary',
}


def require(value):
    if not value:
        raise ValueError('Fixture admission unavailable')


def ensure_directory(path):
    for directory in (path, *path.parents):
        info = directory.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == 0 and not info.st_mode & 0o022)


def enrollment():
    ensure_directory(SCOPE.parent)
    with os.fdopen(os.open(SCOPE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1 and info.st_mode & 0o777 == 0o600)
        try:
            fcntl.flock(stream.fileno(), fcntl.LOCK_SH | fcntl.LOCK_NB)
        except BlockingIOError:
            pass
        else:
            raise ValueError('No active operator lease')
        value = json.load(stream)
    require(isinstance(value, dict) and set(value) == {'version','runId','sourceSha','uid','userId','profileId','generation'}
            and type(value['version']) is int and value['version'] == 1
            and all(isinstance(value[k],str) and UUID.fullmatch(value[k]) for k in ('runId','userId','profileId'))
            and isinstance(value['sourceSha'],str) and re.fullmatch(r'[a-f0-9]{40}',value['sourceSha'])
            and type(value['uid']) is int and 62010 <= value['uid'] < 62999
            and type(value['generation']) is int and value['generation'] >= 0)
    return (info.st_dev,info.st_ino), value


class Fixture:
    def __init__(self, uid, read, live_registry, authorize_socket):
        self.identity, self.scope = enrollment()
        require(self.scope['uid'] == uid and self.scope['sourceSha'] == os.environ.get('BRAI_INTAKE_FIXTURE_SOURCE_SHA'))
        self.root = STANDS / self.scope['runId']
        self.workflow = self.root / 'workflow'
        self.read, self.live_registry, self.authorize_socket = read, live_registry, authorize_socket

    def registry(self):
        require(enrollment() == (self.identity,self.scope))
        ensure_directory(self.workflow)
        uid = str(self.scope['uid'])
        require(uid not in self.live_registry()['profiles'])
        started = self.read(self.root / 'workflow-started.json')
        require(started['runId'] == self.scope['runId'] and started['sourceSha'] == self.scope['sourceSha'])
        profiles = self.read(self.workflow / 'registry.json')['profiles']
        profile = profiles.get(uid)
        require(isinstance(profile,dict) and profile.get('status') == 'active'
                and profile.get('role') == 'user' and profile.get('telegramId') in ('20001','30001')
                and all(profile.get(k) == self.scope[k] for k in ('userId','profileId','generation'))
                and profile.get('home') == str(self.workflow / ('p-' + uid)))
        return {'version':1, 'profiles':{uid:profile}}

    async def authorize(self, uid):
        require(uid == self.scope['uid'])
        broker = self.workflow / 'broker.sock'
        info = broker.lstat()
        require(stat.S_ISSOCK(info.st_mode) and info.st_uid == 0)
        allowed = await self.authorize_socket(str(broker), uid, generation=self.scope['generation'])
        return allowed and enrollment() == (self.identity,self.scope)

    def claim(self, uid, method, target, body):
        kind = BODIES.get(sha256(body).hexdigest())
        if (uid != self.scope['uid'] or method != 'POST' or target != '/model/v1/responses'
                or kind is None or enrollment() != (self.identity,self.scope)):
            return False
        marker = SCOPE.parent / (self.scope['runId'] + '.' + kind + '.claim')
        try:
            fd = os.open(marker, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        except FileExistsError:
            return False
        os.close(fd)
        return True
