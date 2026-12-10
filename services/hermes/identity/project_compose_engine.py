# ABOUTME: Read size counters from the owner's rootless Engine as that unprivileged Unix account.
# ABOUTME: Checks the actual Unix peer UID on every connection before sending an HTTP request.
from bisect import insort
from codecs import getincrementaldecoder
from http.client import HTTPConnection, HTTPException
import hashlib
import json
import os
import re
import socket
import struct
import sys


class OwnerEngine(HTTPConnection):
    def __init__(self, path):
        super().__init__('localhost')
        self.path = path

    def connect(self):
        connection = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            connection.connect(self.path)
            _, uid, _ = struct.unpack('3i', connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if not os.getuid() or uid != os.getuid() or os.getuid() != os.geteuid():
                raise PermissionError('Invalid rootless Engine peer')
            self.sock = connection
        except BaseException:
            connection.close()
            raise


def read(engine, route, frame, *, allow_missing=False):
    try:
        engine.request('GET', route)
        response = engine.getresponse()
        if allow_missing and response.status == 404:
            return None
        if response.status != 200:
            raise ValueError('Engine metadata unavailable')
        raw = response.read(frame + 1)
        if len(raw) > frame:
            raise ValueError('Engine metadata exceeds the transport frame')
        result = json.loads(raw)
        if not isinstance(result, dict):
            raise ValueError('Invalid Engine metadata')
        return result
    finally:
        engine.close()


def verified(path, data_root, frame):
    engine = OwnerEngine(path)
    info = read(engine, '/v1.52/info', frame)
    if info.get('DockerRootDir') != data_root or 'name=rootless' not in info.get('SecurityOptions', ()):
        raise PermissionError('Engine is not the owner instance')
    return engine


def measure(path, data_root, frame):
    engine = verified(path, data_root, frame)
    usage = read(engine, '/v1.52/system/df?verbose=false', frame)
    total = 0
    for category in ('ImageUsage','ContainerUsage','VolumeUsage','BuildCacheUsage'):
        value = usage[category].get('TotalSize', 0)
        if type(value) != int or value < 0:
            raise ValueError('Incomplete Engine accounting')
        total += value
    return total


IMAGE_ID = re.compile(r'sha256:[a-f0-9]{64}')


def array_rows(response, frame, initial=b''):
    """Consume the potentially large Engine array one record at a time."""
    decoder = json.JSONDecoder()
    utf8 = getincrementaldecoder('utf-8')()
    buf = utf8.decode(initial)
    eof = False
    token = '['
    while True:
        buf = buf.lstrip()
        if buf:
            if token == ',' and buf.startswith(']') or token == 'item' and buf.startswith(']'):
                return
            if token != 'item':
                if buf[0] != token:
                    raise ValueError('Invalid Engine array')
                buf, token = buf[1:], 'item'
                continue
            try:
                row, end = decoder.raw_decode(buf)
            except json.JSONDecodeError:
                pass
            else:
                yield row
                buf, token = buf[end:], ','
                continue
        if eof or len(buf) > frame:
            raise ValueError('Invalid Engine image metadata')
        part = response.read(65536)
        eof = not part
        buf += utf8.decode(part, final=eof)


def page_rows(rows, cursor, frame):
    # Engine metadata is not ordered. Keep just the lowest IDs that fit the next transport page.
    page, used, more = [], 0, False
    for item in rows:
        if not item or item['id'] <= cursor:
            continue
        length = len(json.dumps(item, ensure_ascii=True).encode()) + 2
        if length > frame // 2:
            raise ValueError('Object metadata exceeds the transport frame')
        insort(page, (item['id'], length, item), key=lambda entry:entry[0])
        used += length
        while used > frame // 2:
            used -= page.pop()[1]
            more = True
    return {'items':[item for _,_,item in page], 'nextCursor':page[-1][0] if more else None}


def image_record(row):
    key, tags, size = row['Id'], row.get('RepoTags') or [], row['Size']
    if not IMAGE_ID.fullmatch(key) or type(size) is not int or size < 0 or not isinstance(tags, list):
        raise ValueError('Invalid image identity')
    if not all(isinstance(tag, str) for tag in tags):
        raise ValueError('Invalid reference')
    return {'id':key, 'tags':sorted(t for t in tags if t != '<none>:<none>'), 'sizeBytes':size}


def images(path, data_root, frame, cursor):
    if cursor and not IMAGE_ID.fullmatch(cursor):
        raise ValueError('Invalid image cursor')
    engine = verified(path, data_root, frame)
    try:
        engine.request('GET', '/v1.52/images/json?all=true')
        response = engine.getresponse()
        if response.status != 200:
            raise ValueError('Engine inventory unavailable')
        return page_rows((image_record(row) for row in array_rows(response,frame)),cursor,frame)
    finally:
        engine.close()


VOLUME_NAME = re.compile(r'(brai-[a-f0-9]{64})_([a-z0-9][a-z0-9_-]*)')


def volume_record(row):
    name = row.get('Name','')
    scoped = VOLUME_NAME.fullmatch(name)
    labels = row.get('Labels') or {}
    created = row.get('CreatedAt')
    if (not scoped or labels.get('com.docker.compose.project') != scoped[1]
            or labels.get('com.docker.compose.volume') != scoped[2]
            or not re.fullmatch('[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}',
                                labels.get('com.brai.volume-instance', ''))
            or row.get('Driver') != 'local' or row.get('Scope') != 'local' or row.get('Options')
            or not isinstance(created, str) or not created):
        return None
    version = hashlib.sha256(json.dumps([name, created, labels], sort_keys=True).encode()).hexdigest()
    project = labels.get('com.brai.project-name', '')
    if not isinstance(project, str) or not re.fullmatch('[a-z0-9][a-z0-9_-]*',project):
        return None
    record = {'id':'volume:' + name, 'name':scoped[2], 'namespace':scoped[1], 'project':project, 'version':version}
    size = (row.get('UsageData') or {}).get('Size')
    if type(size) is int and size >= 0:
        record['sizeBytes'] = size
    return record


def volumes(path, data_root, frame, cursor):
    engine = verified(path, data_root, frame)
    try:
        engine.request('GET', '/v1.52/system/df?type=volume&verbose=true')
        response = engine.getresponse()
        if response.status != 200:
            raise ValueError('Engine volume inventory unavailable')
        # The type filter returns only VolumeUsage: the remaining fields are numeric totals.
        # Items is omitted entirely for an empty Engine.
        prefix = b''
        while part := response.read(65536):
            prefix += part
            match = re.search(rb'"Items"\s*:\s*(?=\[)', prefix)
            if match:
                rows = array_rows(response,frame,prefix[match.end():])
                return page_rows((volume_record(row) for row in rows),cursor,frame)
            if len(prefix) > frame:
                raise ValueError('Invalid Engine volume metadata')
        summary = json.loads(prefix)['VolumeUsage']
        if type(summary) is not dict or summary.get('TotalCount', 0) != 0:
            raise ValueError('Incomplete Engine volume inventory')
        return {'items':[], 'nextCursor':None}
    finally:
        engine.close()


def remove_volume(path, data_root, frame, name, version):
    if not VOLUME_NAME.fullmatch(name) or not re.fullmatch('[a-f0-9]{64}', version):
        raise ValueError('Full volume identity required')
    engine = verified(path, data_root, frame)
    route = '/v1.52/volumes/' + name
    row = read(engine, route, frame, allow_missing=True)
    if row is None:
        return {'status':'absent'}
    if (volume_record(row) or {}).get('version') != version:
        return {'status':'changed'}
    try:
        engine.request('DELETE', route + '?force=false')
        reply = engine.getresponse()
        return {'status':{204:'removed',404:'absent',409:'busy'}.get(reply.status, 'unconfirmed')}
    finally:
        engine.close()


def remove_image(path, data_root, frame, image):
    if not IMAGE_ID.fullmatch(image):
        raise ValueError('Full image identity required')
    engine = verified(path, data_root, frame)
    try:
        engine.request('DELETE', '/v1.52/images/' + image + '?force=false&noprune=true')
        reply = engine.getresponse()
        status = {200:'removed',404:'absent',409:'busy'}.get(reply.status, 'unconfirmed')
        return {'status':status}
    finally:
        engine.close()


if __name__ == '__main__':
    try:
        if len(sys.argv) < 4 or not os.getuid() or os.getuid() != os.geteuid():
            raise ValueError('Unprivileged owner required')
        args = (sys.argv[1], sys.argv[2], int(sys.argv[3]))
        if len(sys.argv) == 4:
            result = measure(*args)
        elif len(sys.argv) == 6 and sys.argv[4] == 'images':
            result = images(*args, sys.argv[5])
        elif len(sys.argv) == 6 and sys.argv[4] == 'volumes':
            result = volumes(*args, sys.argv[5])
        elif len(sys.argv) == 7 and sys.argv[4] == 'remove-volume':
            result = remove_volume(*args, sys.argv[5], sys.argv[6])
        elif len(sys.argv) == 6 and sys.argv[4] == 'remove-image':
            result = remove_image(*args, sys.argv[5])
        else:
            raise ValueError('Unsupported Engine action')
        print(json.dumps(result))
    except (OSError, HTTPException, ValueError, KeyError, TypeError):
        raise SystemExit(1) from None
