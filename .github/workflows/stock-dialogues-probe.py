# ABOUTME: Verifies the exact OCI Dialogues program against a disposable database.
# ABOUTME: Runs the stock token access code and does not read existing Brai state.
import os
from pathlib import Path
import pwd
import secrets
import socket
import subprocess
import sys
import tempfile
from types import SimpleNamespace

fixture = Path(sys.argv[1])
sys.path.insert(0, sys.argv[2])
import client_dialogues as dialogues
payload = fixture / 'image/payload'
pg = Path('/usr/lib/postgresql/16/bin')
share = Path('/usr/share/postgresql/16')
node = sys.argv[3]
agent = pwd.getpwnam('agent')
as_agent = ['/usr/sbin/runuser', '-u', 'agent', '--']


def run(argv, *, env=None, optional=False, data=None):
    return subprocess.run(argv, env=env, input=data, text=True, capture_output=True,
                          check=not optional)


def free_port():
    with socket.socket() as probe:
        probe.bind(('127.0.0.1', 0))
        return probe.getsockname()[1]


with tempfile.TemporaryDirectory(prefix='brai-dialogues-fresh-') as tmp:
    root = Path(tmp)
    root.chmod(0o755)
    data = root / 'pg-data'
    data.mkdir(mode=0o700)
    os.chown(data, agent.pw_uid, agent.pw_gid)
    port = free_port()
    run(as_agent + [pg / 'initdb', '-D', data, '-L', share, '--locale=C',
                    '--auth-local=peer', '--auth-host=scram-sha-256', '--no-instructions'])
    run(as_agent + [pg / 'pg_ctl', '-D', data, '-l', data / 'log', '-w', 'start',
                    '-o', f'-p {port} -k {data} -h 127.0.0.1'])
    try:
        owner_pass, app_pass = secrets.token_hex(32), secrets.token_hex(32)
        sql = f"""
            CREATE ROLE {dialogues.OWNER} LOGIN PASSWORD '{owner_pass}';
            CREATE ROLE {dialogues.APP} LOGIN PASSWORD '{app_pass}';
            CREATE DATABASE {dialogues.DATABASE} OWNER {dialogues.OWNER};
            REVOKE ALL ON DATABASE {dialogues.DATABASE} FROM PUBLIC;
            GRANT CONNECT ON DATABASE {dialogues.DATABASE} TO {dialogues.APP};
        """
        def psql(statement):
            return run(as_agent + [pg / 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
                                    '-h', data, '-p', str(port), '-d', 'postgres'],
                       data=statement).stdout.strip()
        psql(sql)
        parent = root / 'brai'
        parent.mkdir(mode=0o750)
        run(['/usr/bin/setfacl', '-b', str(parent)])
        dialogues.CONFIG = parent / 'dialogues'
        dialogues.TOKEN = dialogues.CONFIG / 'mcp-token'
        dialogues.CONFIG.mkdir(mode=0o750)
        os.chown(dialogues.CONFIG, 0, agent.pw_gid)
        bearer = secrets.token_hex(32)
        dialogues.TOKEN.write_text(bearer + '\n')
        os.chown(dialogues.TOKEN, 0, agent.pw_gid)
        dialogues.TOKEN.chmod(0o640)
        dialogues.PORT = free_port()
        dialogues.URL = f'http://127.0.0.1:{dialogues.PORT}'
        directory = payload / 'services/dialogues'
        owner_url = f'postgresql://{dialogues.OWNER}:{owner_pass}@127.0.0.1:{port}/{dialogues.DATABASE}'
        app_url = f'postgresql://{dialogues.APP}:{app_pass}@127.0.0.1:{port}/{dialogues.DATABASE}'
        migration = run([node, directory / 'dist/migrate.js'], env={
            'DIALOGUES_OWNER_DATABASE_URL': owner_url, 'DIALOGUES_OWNER_ROLE': dialogues.OWNER,
            'DIALOGUES_APP_ROLE': dialogues.APP,
        })
        assert migration.stdout.strip() == 'dialogues live migration complete'
        env = {
            'DIALOGUES_DATABASE_URL': app_url, 'DIALOGUES_MCP_HOST': '127.0.0.1',
            'DIALOGUES_MCP_PORT': str(dialogues.PORT), 'DIALOGUES_MCP_OWNER_ID': 'owner',
            'DIALOGUES_MCP_ALLOWED_HOSTS': f'127.0.0.1:{dialogues.PORT}',
            'DIALOGUES_MCP_ALLOWED_ORIGINS': dialogues.URL,
            'DIALOGUES_MCP_TOKEN_FILE': str(dialogues.TOKEN), 'DIALOGUES_SUMMARY_ENABLED': 'true',
            'DIALOGUES_CODEX_SOCKET_URL': f'ws+unix:{root}/codex.sock:/',
            'DIALOGUES_SUMMARY_CWD': str(root),
        }
        command = as_agent + [node, directory / 'dist/main.js']
        before = run(command, env=env, optional=True)
        if before.returncode != 1 or 'EACCES' not in before.stderr:
            flags = [word for word in ('EACCES', 'ENOENT', 'MODULE_NOT_FOUND', 'Permission denied',
                                       'failed to execute', 'STARTUP_FAILED') if word in before.stderr]
            raise RuntimeError(f'Expected startup to be denied by the parent ACL: rc={before.returncode}, indicators={flags}')
        core = SimpleNamespace(run=run)
        assert dialogues.allow_token_access(core)
        assert not dialogues.allow_token_access(core)
        assert parent.stat().st_mode & 0o777 == 0o750
        assert run(as_agent + ['/usr/bin/test', '-r', parent], optional=True).returncode == 1
        assert run(['/usr/bin/getfacl', '-c', parent]).stdout.splitlines().count('user:agent:--x') == 1
        print('Real Dialogues OCI entrypoint: EACCES before fix. Second permission application unchanged.', flush=True)
        for cycle in ('start', 'restart'):
            with subprocess.Popen(command, env=env, stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL) as service:
                try:
                    dialogues.runtime_environment = lambda core, installer: env
                    dialogues.verify_runtime(core, SimpleNamespace(sql=psql, m={}), payload)
                    assert service.poll() is None
                    print(f'{cycle}: migration, live Dialogues health, MCP tools and unauthorized rejection verified', flush=True)
                finally:
                    service.terminate()
                    service.wait()
    finally:
        run(as_agent + [pg / 'pg_ctl', '-D', data, '-w', 'stop', '-m', 'fast'])
