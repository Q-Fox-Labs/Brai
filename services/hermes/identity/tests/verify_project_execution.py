# ABOUTME: Приёмка DEV через настоящий MCP-порт двух выделенных тестовых профилей.
# ABOUTME: Создаёт небольшой тестовый проект, повторно читает сборку отдельным процессом.
"""Run as each disposable worker before and after restarting its runtime.

Run prepare for A and B with the same run UUID, restart both test runtimes,
then run verify for A and B. Supply the two operator-provisioned UID values.
The fixture never removes files or prints other profiles' inventory.
"""
import argparse
import json
import os
from pathlib import Path
import sys
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from tool_client import handle


def call(name, **arguments):
    row = handle('tools/call', {'name':name, 'arguments':arguments})
    if row.get('isError'):
        raise RuntimeError('MCP operation failed')
    return row['structuredContent']


def run(project, argv, request_id):
    args = {'action':'run','project':project,'argv':argv,'requestId':str(request_id)}
    result = call('personal_project', **args)
    if result.get('state') != 'finished' or result.get('exitCode') != 0 or result.get('truncated'):
        raise RuntimeError('Synthetic fixture program failed: ' + str(result.get('stderr', ''))[:2048])
    prior = call('personal_project', **args)
    if prior != {'state':'already_finished','requestId':str(request_id),'exitCode':0}:
        raise RuntimeError('A replay did not return the same receipt')
    return result['stdout'].strip()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase', choices=('prepare','verify'))
    parser.add_argument('owner', choices=('a','b'))
    parser.add_argument('run_id', type=uuid.UUID)
    parser.add_argument('--node', action='store_true', help='also build and reopen a local JavaScript asset with installed Node/npm')
    parser.add_argument('--worker-uid', required=True, type=int)
    parser.add_argument('--project-uid', required=True, type=int)
    args = parser.parse_args()
    if os.getuid() != args.worker_uid or min(args.worker_uid, args.project_uid) <= 0 or args.worker_uid == args.project_uid:
        raise ValueError('Run only as the registered DEV fixture worker with a distinct project UID')
    tools = handle('tools/list', {})['tools']
    if 'personal_project' not in {row['name'] for row in tools}:
        raise RuntimeError('Project tool absent on this worker')
    project = 'verify-' + args.run_id.hex + '-' + args.owner
    other = project[:-1] + ('b' if args.owner == 'a' else 'a')
    projects = call('personal_project', action='list')['projects']
    if other in projects:
        raise RuntimeError('Owner inventories are not separate')
    if args.phase == 'prepare':
        if projects:
            raise ValueError('Prepare requires a fresh synthetic profile')
        if call('personal_project', action='create', project=project) != {'project':project}:
            raise RuntimeError('Project was not created')
        tool = ['/usr/bin/python3', '-IB', '/opt/brai-profile/skills/research/grounded-citations/scripts/sources.py',
                '--ledger', 'references.json']
        url = 'https://example.com/' + args.owner
        run(project, [*tool, 'add', url], uuid.uuid5(args.run_id, args.owner + ':source'))
        rendered = run(project, [*tool, 'render'], uuid.uuid5(args.run_id, args.owner + ':render'))
        if url not in rendered or 'https://example.com/' + other[-1] in rendered:
            raise RuntimeError('Citation ledger not isolated')
        source = """from pathlib import Path
import json, os, sys
from subprocess import run
assert {line.split(':', 1)[0].strip() for line in Path('/proc/self/net/dev').read_text().splitlines() if ':' in line} == {'lo'}
assert os.getuid() == int(sys.argv[1])
# Host initial user namespace has a single full-range row. Our UID remains mapped to itself.
for mapping, identity in [('uid_map',os.getuid()),('gid_map',os.getgid())]:
    rows = [list(map(int,line.split())) for line in (Path('/proc/self')/mapping).read_text().splitlines()]
    assert rows != [[0,0,4294967295]]
    assert any(start <= identity < start + length and start == outside for start,outside,length in rows)
assert not any(k.startswith(('BRAI_IDENTITY_', 'HERMES_')) for k in os.environ)
assert Path.home().is_relative_to(Path.cwd()) and Path(os.environ['TMPDIR']).is_relative_to(Path.cwd())
Path('hello.c').write_text('int main(void) { return 0; }')
run(['/usr/bin/cc', 'hello.c', '-o', 'hello'], check=True)
Path('skill.py').write_text('from pathlib import Path\\nimport sys, subprocess\\nsubprocess.run(["./hello"], check=True)\\nprint(Path("owner.txt").read_text())')
Path('owner.txt').write_text(sys.argv[2])
if sys.argv[3] == 'node':
    assert Path(os.environ['NPM_CONFIG_CACHE']).is_relative_to(Path.cwd())
    assert run(['node', '--version'], check=True, capture_output=True).stdout.startswith(b'v')
    Path('package.json').write_text(json.dumps({'scripts': {'build':'node build.js'}}))
    Path('build.js').write_text('const fs=require("node:fs"); fs.writeFileSync("site.js", "console.log("+JSON.stringify(fs.readFileSync("owner.txt","utf8"))+")")')
    run(['npm', '--offline', '--silent', 'run', 'build'], check=True, capture_output=True)
print('built')
"""
        result = run(project, ['/usr/bin/python3', '-c', source, str(args.project_uid), args.owner, 'node' if args.node else 'python'],
                     uuid.uuid5(args.run_id, args.owner + ':prepare'))
        if result != 'built':
            raise RuntimeError('Build result could not be verified')
    else:
        if project not in projects:
            raise RuntimeError('Project did not survive restart')
        if run(project, ['/usr/bin/python3','skill.py'], uuid.uuid4()) != args.owner:
            raise RuntimeError('Persisted skill returned a different result')
        if args.node and run(project, ['node','site.js'], uuid.uuid4()) != args.owner:
            raise RuntimeError('Persisted JavaScript bundle returned a different result')
    print(json.dumps({'phase':args.phase, 'owner':args.owner, 'verified':True}))


if __name__ == '__main__':
    main()
