# ABOUTME: Verify a disposable PostgreSQL database on a synthetic administrator's private rootless Compose.
# ABOUTME: SQL and reads run from a second service over the stack's internal network; no host Docker access.
import argparse
import json
import os
from pathlib import Path
import sys
import time
import uuid

sys.path.insert(0,str(Path(__file__).resolve().parent))
from verify_project_execution import call


PROJECT = 'smoke-db'
IMAGE = 'postgres:17.6-alpine3.22'
ARCHIVE = 'postgres-17.6-alpine3.22.tar'


def compose(action,**fields):
    return call('project_application',action='compose.'+action, project=PROJECT,**fields)


def revision(run_id, purpose):
    return str(uuid.uuid5(run_id,'private-postgres:'+purpose))


def manifest(run_id, phase):
    # The generated UUID and two fixed phase strings cannot introduce SQL or shell syntax.
    token = str(run_id)
    query = f"SELECT value FROM brai_smoke WHERE value='{token}'"
    initialize = (f"CREATE TABLE IF NOT EXISTS brai_smoke (value TEXT PRIMARY KEY); INSERT INTO brai_smoke VALUES ('{token}') ON CONFLICT DO NOTHING"
                  if phase == 'prepare' else None)
    script = "until pg_isready -h db -d postgres -U postgres >/dev/null; do sleep 1; done\n"
    if initialize:
        script += 'psql -h db -U postgres -v ON_ERROR_STOP=1 -c "' + initialize + '"\n'
    script += ('test "$(psql -h db -U postgres -v ON_ERROR_STOP=1 -Atc "'+query+'")" = "'+ token+'"\n'
               'echo database-'+phase+'-'+token+'\nwhile :; do sleep 3600; done\n')
    password = revision(run_id,'test-only-password')
    return {'services':{
        'db':{'image':IMAGE,'volumes':['pgdata:/var/lib/postgresql/data'],
              'environment':{'POSTGRES_PASSWORD':password}},
        'check':{'image':IMAGE,'depends_on':['db'],'volumes':['client:/var/lib/postgresql/data'],
                 'entrypoint':['/bin/sh','-ec'], 'command':[script], 'environment':{'PGPASSWORD':password}}},
        'volumes':{'pgdata':{},'client':{}}}


def verify_sql(run_id, phase, wait):
    token='database-'+phase+'-'+str(run_id)
    if compose('start',manifest=manifest(run_id,phase),requestId=revision(run_id,phase)).get('state') != 'running':
        raise RuntimeError('The owner stack did not accept the requested release')
    until,cursor = time.monotonic()+wait,None
    while time.monotonic()<until:
        logs=compose('logs',**({'cursor':cursor} if cursor else {}))
        if (any(row.get('message')==token for row in logs['entries'])
                and compose('status').get('state')=='running'):
            return
        cursor=logs.get('nextCursor')
        if not logs.get('hasMore'):
            time.sleep(0.2)
    raise RuntimeError('The isolated SQL client did not confirm its query through the private network')


def verify_inventory(wait):
    """The owner sees the PostgreSQL image, its persistent volume, and the Engine total."""
    cursor = None
    records = []
    until = time.monotonic() + wait
    while time.monotonic() < until:
        page = call('storage_files', area='docker', limit=1, **({'cursor':cursor} if cursor else {}))
        if page['status'] == 'ready':
            if 'docker' in page['missing']:
                raise RuntimeError('The storage catalog could not read the owner Docker')
            records.extend(page['items'])
            if not page.get('nextCursor'):
                break
        elif page['status'] != 'building' or not page.get('nextCursor'):
            raise RuntimeError('Unexpected Docker catalog response')
        cursor = page['nextCursor']
        if page['status'] == 'building':
            time.sleep(.1)
    else:
        raise RuntimeError('The owner Docker storage catalog did not finish')
    def has_size(row):
        return type(row.get('sizeBytes')) is int and row['sizeBytes'] > 0
    if not any(r['id'] == 'engine' and has_size(r) for r in records):
        raise RuntimeError('The owner Docker usage is missing')
    if not any(r['id'].startswith('sha256:') and IMAGE in r['name'].split(', ') and has_size(r) for r in records):
        raise RuntimeError('The catalog does not contain the loaded PostgreSQL image')
    if not any(r['id'].startswith('volume:') and r.get('project') == PROJECT and r['name'] == 'pgdata'
               and has_size(r) for r in records):
        raise RuntimeError('The catalog does not contain the populated PostgreSQL volume')


def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('phase',choices=('create','prepare','verify','inventory','stop','remove'))
    parser.add_argument('run_id',type=uuid.UUID)
    parser.add_argument('--worker-uid',type=int,required=True)
    parser.add_argument('--wait',type=float,default=45)
    args=parser.parse_args()
    if os.getuid()<=0 or os.getuid()!=args.worker_uid or args.wait<=0:
        raise ValueError('Run only as the registered disposable worker')
    phase, run_id = args.phase,args.run_id
    app = compose('status')
    ids = {key:revision(run_id,key) for key in ('prepare','armed','verify')}
    if app.get('state') != 'absent' and app.get('requestId') not in ids.values():
        raise RuntimeError('A different application already owns the chosen synthetic project')
    if phase == 'create':
        projects = call('personal_project',action='list')['projects']
        if PROJECT in projects:
            raise RuntimeError('The PostgreSQL smoke requires an unused disposable project')
        call('personal_project',action='create',project=PROJECT)
    elif phase == 'inventory':
        if app.get('state') != 'running' or app.get('requestId') not in ids.values():
            raise RuntimeError('Prepare the disposable PostgreSQL stack before inspecting its storage')
        verify_inventory(args.wait)
    elif phase in ids:
        if phase == 'prepare':
            fields = {'archive':ARCHIVE,'requestId':revision(run_id,'import')}
            if any(compose('load_image',**fields).get('state')!='loaded' for _ in range(2)):
                raise RuntimeError('The private image did not return a durable import receipt')
            cursor, present = '', False
            while True:
                page = compose('images',**({'cursor':cursor} if cursor else {}))
                present |= any(IMAGE in item['tags'] and item['id'].startswith('sha256:') for item in page['items'])
                cursor = page.get('nextCursor')
                if not cursor:
                    break
            if not present:
                raise RuntimeError('The approved image was not present in the owner Engine')
        elif app.get('state') == 'absent':
            raise RuntimeError('Prepare the private database before verifying retained data')
        verify_sql(run_id,phase,args.wait)
        if phase == 'prepare':
            # Leave only a read-only probe as the durable restart intent. It cannot
            # repopulate a lost volume and accidentally turn a restore failure green.
            verify_sql(run_id,'armed',args.wait)

    else:
        if app.get('requestId') not in ids.values():
            raise RuntimeError('Prepare the project on the selected synthetic worker first')
        expected='stopped' if phase=='stop' else 'removed'
        if compose(phase).get('state')!=expected:
            raise RuntimeError('The private stack did not confirm '+phase)
        if phase=='remove' and not compose('status').get('volumesRetained'):
            raise RuntimeError('Removing the stack should retain the private database')
    print(json.dumps({'phase':phase,'project':PROJECT,'verified':True}))


if __name__=='__main__':
    main()
