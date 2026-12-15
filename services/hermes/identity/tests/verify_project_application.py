# ABOUTME: Verify an actual owner HTTP app using the normal Hermes MCP entry on a disposable DEV worker.
# ABOUTME: The TLS fixture verifies the returned body digest separately through the assigned public route.
"""Use prepare, verify, stop, restart and verify with the same UUID on the disposable smoke worker.
A broker/worker or owner service restart may be inserted between prepare and verify.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import time
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parent))
from verify_project_execution import call


BODY = b'brai-dev-dynamic-smoke\n'
PROJECT = 'smoke'
SOURCE = '''import asyncio
import os
import sys


async def serve(reader, writer):
    try:
        request = await reader.readuntil(b'\\r\\n\\r\\n')
        if request.startswith(b'GET / HTTP/'):
            body = b'brai-dev-dynamic-smoke\\n'
            writer.write(b'HTTP/1.1 200 OK\\r\\nContent-Type: text/plain\\r\\nContent-Length: ' +
                         str(len(body)).encode() + b'\\r\\nConnection: close\\r\\n\\r\\n' + body)
            await writer.drain()
    except (ConnectionError, asyncio.IncompleteReadError):
        pass
    finally:
        writer.close()
        await writer.wait_closed()


async def main():
    server = await asyncio.start_unix_server(serve, path=os.environ['BRAI_APP_SOCKET'])
    print('smoke-ready ' + sys.argv[1], flush=True)
    async with server:
        await server.serve_forever()


asyncio.run(main())
'''


def application(action, **fields):
    return call('project_application', action='app.' + action, project=PROJECT, **fields)


def verify(run_id, deadline):
    marker = 'smoke-ready ' + str(run_id)
    cursor = None
    while time.monotonic() < deadline:
        status = application('status')
        page = application('logs', **({'cursor':cursor} if cursor else {}))
        if status.get('state') == 'active' and any(item.get('message') == marker for item in page['entries']):
            return
        if page.get('hasMore'):
            cursor = page['nextCursor']
        else:
            time.sleep(0.2)
    raise RuntimeError('The owner app did not report an active listener in the journal')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=('prepare','verify','stop','restart'))
    parser.add_argument('run_id', type=uuid.UUID)
    parser.add_argument('--worker-uid', type=int, required=True)
    parser.add_argument('--wait', type=float, default=30, help='Seconds to wait for this synthetic readiness check')
    args = parser.parse_args()
    if os.getuid() != args.worker_uid or os.getuid() <= 0 or args.wait <= 0:
        raise ValueError('The disposable fixture must run as its registered worker UID')
    ids = {phase:str(uuid.uuid5(args.run_id, 'http:' + phase)) for phase in ('prepare','restart')}
    status = application('status')
    if status.get('state') != 'absent' and status.get('requestId') not in ids.values():
        raise RuntimeError('The selected project is already running another application')
    if args.phase == 'prepare':
        projects = call('personal_project', action='list')['projects']
        if PROJECT not in projects:
            call('personal_project', action='create', project=PROJECT)
        filename = 'smoke-http-' + args.run_id.hex + '.py'
        setup = """from pathlib import Path
import sys
f = Path(sys.argv[1])
if f.exists():
    assert f.is_file() and not f.is_symlink() and f.read_text() == sys.argv[2]
else:
    with f.open('x') as stream:
        stream.write(sys.argv[2])
"""
        built = call('personal_project', action='run', project=PROJECT, requestId=str(uuid.uuid4()),
                     argv=['/usr/bin/python3','-c',setup,filename,SOURCE])
        if built.get('exitCode') != 0:
            raise RuntimeError('Unable to prepare the synthetic project')
    if args.phase == 'stop':
        if status.get('state') == 'absent' or application('stop').get('state') != 'stopped':
            raise RuntimeError('The owner application did not stop')
    else:
        if args.phase in ids:
            if args.phase == 'restart' and status.get('state') == 'absent':
                raise RuntimeError('Prepare this synthetic fixture first')
            command = ['/usr/bin/python3','-I','-B','smoke-http-' + args.run_id.hex + '.py',str(args.run_id)]
            if application('start',command=command,requestId=ids[args.phase]).get('state') != 'running':
                raise RuntimeError('The owner application did not accept this revision')
        verify(args.run_id, time.monotonic() + args.wait)
    print(json.dumps({'phase':args.phase,'project':PROJECT,'sha256':hashlib.sha256(BODY).hexdigest()}))


if __name__ == '__main__':
    main()
