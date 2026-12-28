# ABOUTME: Выполняет операции с личным проектом внутри изолированной службы пользователя.
# ABOUTME: Закрепляет рабочий каталог дескриптором и хранит файлы инструментов на томе владельца.
import errno
import json
import os
from pathlib import Path
import re
import sys


PROJECT_NAME = re.compile(r'[a-z0-9][a-z0-9_-]*')
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
CITATION_SCRIPTS = Path('research/grounded-citations/scripts')
CITATION_PROGRAM = Path('/opt/brai-profile/skills') / CITATION_SCRIPTS / 'sources.py'


def validate(request):
    if not isinstance(request, dict):
        raise ValueError('Invalid project request')
    if request == {'action': 'list'}:
        return
    name = request.get('project')
    if not isinstance(name, str) or not PROJECT_NAME.fullmatch(name):
        raise ValueError('Invalid project name')
    if request.get('action') == 'create' and set(request) == {'action', 'project'}:
        return
    if request.get('action') != 'run' or set(request) != {'action', 'project', 'argv'}:
        raise ValueError('Invalid project operation')
    argv = request['argv']
    if (not isinstance(argv, list) or not argv or not argv[0]
            or not all(isinstance(value, str) and '\0' not in value for value in argv)):
        raise ValueError('Invalid project command')


def owned_directory(parent_fd, name, *, create=False):
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent_fd)
        except FileExistsError:
            pass
    fd = os.open(name, DIRECTORY, dir_fd=parent_fd)
    if os.fstat(fd).st_uid != os.getuid():
        os.close(fd)
        raise PermissionError('Foreign project directory')
    return fd


def operate(root, request, *, app=False):
    validate(request)
    action = request['action']
    if action == 'list':
        with os.scandir(root) as entries:
            projects = sorted(entry.name for entry in entries if PROJECT_NAME.fullmatch(entry.name)
                              and entry.is_dir(follow_symlinks=False))
        return {'projects': projects}
    root_fd = os.open(root, DIRECTORY)
    try:
        name = request['project']
        project_fd = owned_directory(root_fd, name, create=action == 'create')
        try:
            if action == 'create':
                return {'project': name}
            # /tmp and /var/tmp in the root image point to this quota-backed directory.
            os.close(owned_directory(root_fd, '.tmp', create=True))
            for item in ('.home', '.tmp'):
                os.close(owned_directory(project_fd, item, create=True))
            os.fchdir(project_fd)
        finally:
            os.close(project_fd)
    finally:
        os.close(root_fd)
    project = root / name
    env = {'HOME': str(project / '.home'), 'TMPDIR': str(project / '.tmp'),
           'PATH': '/usr/bin:/bin', 'LANG': 'C.UTF-8', 'LC_ALL': 'C.UTF-8'}
    if Path('/opt/project-node/bin/node').is_file():
        env.update(PATH='/opt/project-node/bin:' + env['PATH'], NPM_CONFIG_CACHE=str(project / '.home/.npm'))
    if app:
        env['BRAI_APP_SOCKET'] = '/run/brai-app/http.sock'
    argv = request['argv']
    os.execvpe(argv[0], argv, env)


def main():
    if os.getuid() == 0 or os.getuid() != os.geteuid():
        raise PermissionError('Separate project account required')
    os.umask(0o077)
    if sys.argv[1:2] == ['--run'] and len(sys.argv) >= 4:
        operate(Path('/projects'), {'action': 'run', 'project': sys.argv[2], 'argv': sys.argv[3:]}, app=True)
        return
    if sys.argv[1:]:
        raise ValueError('Invalid invocation')
    print('BRAI_PROJECT_READY', flush=True)
    request = json.load(sys.stdin)
    try:
        result = operate(Path('/projects'), request)
    except OSError as exc:
        reason = {errno.EDQUOT:'OWNER_QUOTA_EXCEEDED', errno.ENOSPC:'STORAGE_FULL',
                  errno.ENOENT:'NOT_FOUND', errno.ENOTDIR:'NOT_FOUND'}.get(exc.errno)
        if reason:
            message = {
                'OWNER_QUOTA_EXCEEDED': 'В личном хранилище не хватает места.',
                'STORAGE_FULL': 'На диске сервера не хватает места.',
                'NOT_FOUND': 'Проверьте имя проекта и наличие программы в нём.',
            }[reason]
            print(reason, message, sep='\n', file=sys.stderr)
            raise SystemExit(1) from None
        raise
    print(json.dumps(result, ensure_ascii=False))


if __name__ == '__main__':
    main()
