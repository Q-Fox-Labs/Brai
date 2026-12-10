# ABOUTME: Проверяет публикацию двух известных версий через настоящий MCP-порт синтетического владельца DEV.
# ABOUTME: Выводит только контрольную сумму принятой тестовой страницы и неизменяемый ID её версии.
import argparse
import hashlib
import json
import os
from pathlib import Path
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tool_client import handle


def call(tool, **arguments):
    result = handle('tools/call', {'name':tool,'arguments':arguments})
    if result.get('isError'):
        raise RuntimeError('Fixture publication request failed')
    return result['structuredContent']


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('phase', choices=('first','second','rollback','recovered','withdraw','app','status','refused'))
    parser.add_argument('run',type=uuid.UUID)
    parser.add_argument('--worker-uid',type=int,required=True)
    parser.add_argument('--revision')
    args = parser.parse_args()
    if os.getuid() != args.worker_uid or not 62010 <= args.worker_uid < 62999:
        raise ValueError('A synthetic workflow worker is required')
    def site(action, **extra):
        return call('project_publication',action=action,project='smoke',**extra)
    versions = {name:f'{args.run}: {name}\n' for name in ('first','second')}
    expected = None
    if args.phase == 'first':
        if 'smoke' in call('personal_project',action='list')['projects']:
            raise ValueError('Fixture project already exists')
        call('personal_project',action='create',project='smoke')
    if args.phase in ('first','second'):
        expected = versions[args.phase]
        task = call('personal_project',action='run',project='smoke',requestId=str(uuid.uuid4()),
                    argv=['/usr/bin/python3','-I','-B','-c',
                          "from pathlib import Path; import sys; p=Path('public'); p.mkdir(exist_ok=True); (p/'index.html').write_text(sys.argv[1])", expected])
        if task.get('state') != 'finished' or task['exitCode'] != 0:
            raise RuntimeError('Synthetic project build did not finish')
        state = site('publish_static',source='public')
    elif args.phase == 'rollback':
        state = site('rollback',revision=args.revision)
        expected = versions['first']
    elif args.phase == 'recovered':
        state = site('status')
        expected = versions['first']
    elif args.phase == 'app':
        state = site('publish_app')
    elif args.phase == 'withdraw':
        state = site('unpublish')
    elif args.phase == 'refused':
        try:
            site('publish_static', source='public')
        except (PermissionError, ConnectionError, RuntimeError):
            print(json.dumps({'denied':True}))
            return
        raise ValueError('The unassigned owner published a website')
    else:
        state = site('status')
    if state.get('host') != 'smoke.projects-check.brai.one':
        raise RuntimeError('Unexpected hostname')
    if args.phase in ('rollback','recovered') and state['active'] != args.revision:
        raise RuntimeError('Historical version was not selected')
    if args.phase == 'withdraw' and state['active'] is not None:
        raise RuntimeError('Selection remains active')
    print(json.dumps({'active':state['active'], 'body':hashlib.sha256(expected.encode()).hexdigest() if expected else None}))


if __name__ == '__main__':
    main()
