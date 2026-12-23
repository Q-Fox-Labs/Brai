# ABOUTME: Compile owner-supplied Compose services to an isolated, project-scoped manifest.
# ABOUTME: Only named volumes, internal networking and a broker-assigned HTTP socket reach the daemon.
import hashlib
import json
from pathlib import PurePosixPath
import re
import uuid

from .project_execution_command import PROJECT_NAME, validate as validate_command


ENVIRONMENT = re.compile(r'[A-Za-z_][A-Za-z0-9_]*')
IMAGE = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9./:_@-]*')
ACTIONS = {'start', 'status', 'logs', 'stop', 'remove'}
ROLES = {'app': {'user', 'admin', 'creator'}, 'compose': {'admin', 'creator'}}


def plain(value):
    return isinstance(value, str) and '\0' not in value


def named(name):
    return isinstance(name, str) and PROJECT_NAME.fullmatch(name)


def identity_key(owner, project):
    from .project_execution import INSTANCE
    parts = [owner, project] if INSTANCE == 'dev' else [INSTANCE, owner, project]
    return hashlib.sha256(json.dumps(parts, separators=(',', ':')).encode()).hexdigest()


def validate(params, role):
    if not isinstance(params, dict) or not isinstance(params.get('action'), str):
        raise ValueError('Укажите действие приложения.')
    kind, _, action = params['action'].partition('.')
    if role not in ROLES.get(kind, ()):
        raise PermissionError('Эта роль не может управлять приложением указанного типа.')
    allowed = {'action', 'project'}
    if not (action in ACTIONS or kind == 'compose' and action in ('load_image', 'images', 'remove_image')) or not named(params.get('project')):
        raise ValueError('Укажите действие и имя личного проекта.')
    if action in ('start','load_image'):
        allowed.add('requestId')
        raw = params.get('requestId')
        if not isinstance(raw, str) or str(uuid.UUID(raw)) != raw:
            raise ValueError('Для запуска нужен UUID запроса.')
        if action == 'load_image':
            allowed.add('archive')
            archive = params.get('archive')
            if not plain(archive) or any(part in ('', '.', '..') for part in archive.split('/')):
                raise ValueError('Архив должен находиться в проекте. Укажите относительный путь.')
        elif kind == 'app':
            allowed.add('command')
            validate_command({'action': 'run', 'project': params['project'], 'argv': params.get('command')})
        else:
            allowed.update({'manifest', 'webService'})
            compile_manifest(params.get('manifest'), params.get('webService'), '/run/brai-app-fixture', 'fixture')
    if action == 'remove_image':
        allowed.add('image')
        if not isinstance(params.get('image'), str) or not re.fullmatch(r'sha256:[a-f0-9]{64}', params['image']):
            raise ValueError('Для удаления требуется полный sha256 ID образа.')
    if action == 'images':
        allowed.add('cursor')
        if 'cursor' in params and (not isinstance(params['cursor'], str) or not re.fullmatch(r'sha256:[a-f0-9]{64}', params['cursor'])):
            raise ValueError('Используйте курсор из предыдущей страницы образов.')
    if action == 'logs':
        allowed.add('cursor')
        cursor = params.get('cursor')
        if 'cursor' in params and (not plain(cursor) or not cursor or '\n' in cursor):
            raise ValueError('Недопустимый курсор журнала.')
    if action == 'remove' and kind == 'compose':
        allowed.add('deleteVolumes')
        if 'deleteVolumes' in params and type(params['deleteVolumes']) is not bool:
            raise ValueError('Подтвердите удаление томов явно.')
    if params.keys() - allowed:
        raise ValueError('Неизвестные параметры операции.')
    return kind, action


def _items(mapping, message):
    if not isinstance(mapping, dict) or not all(named(key) for key in mapping):
        raise ValueError(message)
    return mapping.items()


def _path(target):
    if not plain(target) or not target.startswith('/') or any(part in ('', '.', '..') for part in target[1:].split('/')):
        raise ValueError('Для тома требуется абсолютный путь внутри контейнера.')
    dest = PurePosixPath(target)
    for protected in ('/proc', '/sys', '/dev', '/run/brai-app'):
        path = PurePosixPath(protected)
        if dest == path or path in dest.parents or dest in path.parents:
            raise ValueError('Служебная точка монтирования недоступна.')
    return target


def compile_manifest(manifest, web_service, backend, journal_tag, *, volume_ids=None, project=None):
    if not isinstance(manifest, dict) or manifest.keys() - {'services', 'volumes'}:
        raise ValueError('Поддерживаются разделы Compose services и volumes.')
    services = manifest.get('services')
    if not services or not isinstance(services, dict):
        raise ValueError('Укажите хотя бы один Compose-сервис.')
    if web_service is not None and (not named(web_service) or web_service not in services):
        raise ValueError('Укажите существующий HTTP-сервис.')
    volumes = {}
    for name, spec in _items(manifest.get('volumes', {}), 'Недопустимое имя тома.'):
        if spec not in (None, {}):
            raise ValueError('Поддерживаются только собственные именованные тома проекта.')
        token = (volume_ids or {}).get(name)
        volumes[name] = ({'labels':{'com.brai.volume-instance':token, 'com.brai.project-name':project}}
                         if token and project else {})
    compiled = {}
    for name, service in _items(services, 'Недопустимое имя сервиса.'):
        if (not isinstance(service, dict) or
                service.keys() - {'image', 'command', 'entrypoint', 'environment', 'volumes', 'depends_on', 'working_dir', 'user'}):
            raise ValueError('Неизвестная настройка сервиса. Используйте образ, команду, окружение и именованные тома.')
        image = service.get('image')
        if not isinstance(image, str) or not IMAGE.fullmatch(image):
            raise ValueError('Сервису нужен образ из личного rootless Docker.')
        result = {'image': image, 'pull_policy': 'never', 'restart': 'no', 'security_opt': ['no-new-privileges:true'],
                  'logging': {'driver': 'journald', 'options': {'tag': journal_tag}}}
        for field in ('command', 'entrypoint'):
            if field in service:
                args = service[field]
                if isinstance(args, str) and plain(args):
                    result[field] = args
                elif isinstance(args, list) and all(plain(arg) for arg in args):
                    result[field] = args
                else:
                    raise ValueError('Команда контейнера должна быть строкой или списком аргументов.')
        if 'working_dir' in service:
            result['working_dir'] = _path(service['working_dir'])
        if 'user' in service:
            user = service['user']
            if not isinstance(user, str) or not re.fullmatch(r'[0-9]+(?::[0-9]+)?', user):
                raise ValueError('Укажите числовой UID[:GID] контейнера.')
            result['user'] = user
        env = service.get('environment', {})
        if not isinstance(env, dict) or not all(isinstance(k, str) and ENVIRONMENT.fullmatch(k) and plain(v)
                                                for k, v in env.items()):
            raise ValueError('Переменные окружения требуют явно заданных строковых значений.')
        result['environment'] = dict(env)
        if 'depends_on' in service:
            deps = service['depends_on']
            if not isinstance(deps, list) or not all(named(dep) and dep in services and dep != name for dep in deps):
                raise ValueError('Зависимость должна указывать на сервис этого проекта.')
            result['depends_on'] = deps
        mounts = service.get('volumes', [])
        if not isinstance(mounts, list):
            raise ValueError('Перечислите именованные тома.')
        result['volumes'] = []
        for mount in mounts:
            parts = mount.split(':') if isinstance(mount, str) else []
            if len(parts) not in (2, 3) or parts[0] not in volumes or len(parts) == 3 and parts[2] not in ('ro', 'rw'):
                raise ValueError('Поддерживается подключение объявленного тома вида имя:/путь[:ro].')
            result['volumes'].append({'type': 'volume', 'source': parts[0], 'target': _path(parts[1]),
                                      'read_only': len(parts) == 3 and parts[2] == 'ro'})
        if name == web_service:
            if result.get('user', '0:0') not in ('0', '0:0'):
                raise ValueError('HTTP-сервис должен слушать Unix-сокет с UID 0 внутри rootless контейнера.')
            result['user'] = '0:0'
            result['environment']['BRAI_APP_SOCKET'] = '/run/brai-app/http.sock'
            result['volumes'].append({'type': 'bind', 'source': str(backend), 'target': '/run/brai-app',
                                      'bind': {'create_host_path': False, 'propagation': 'rprivate'}})
        compiled[name] = result
    # Docker Compose interpolates values even for JSON. Host variables are never implicitly supplied.
    return json.dumps({'services': compiled, 'volumes': volumes, 'networks': {'default': {'internal': True}}},
                      ensure_ascii=False, separators=(',', ':')).replace('$', '$$').encode()
