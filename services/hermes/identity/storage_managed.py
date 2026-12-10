# ABOUTME: Показывает размер личного Docker и готовых версий сайтов через их владельцев.
import asyncio
from datetime import datetime, timezone
import json
import subprocess
import sys

from . import project_execution as execution
from . import project_publication as publication
from .project_compose_runtime import owner_docker_usage


def row(area, name, item_id, size, description, project=None, modified=None):
    return {'area':area, 'id':item_id, 'name':name,'sizeBytes':size,'project':project,'description':description,
            'version':None, 'status':'managed','category':'other','purpose':'output' if area=='publication' else 'dependency',
            'modified':modified}


def publication_rows(owner, role, settings):
    base = publication.STORAGE / 'publications'
    execution.verify_volume(publication.STORAGE, settings['volumeUuid'])
    execution._protected_directory(base)
    directory = base / publication.key(owner)
    try:
        execution._protected_directory(directory)
    except FileNotFoundError:
        return
    total = 0
    latest = None
    for project in directory.iterdir():
        if not publication.PROJECT_NAME.fullmatch(project.name):
            continue
        execution._protected_directory(project)
        revisions = project / 'revisions'
        execution._protected_directory(revisions)
        for revision in revisions.iterdir():
            if not publication.REVISION.fullmatch(revision.name):
                continue
            try:
                execution._protected_directory(revision)
                metadata = publication.Store.info(project,revision.name)
                marker_time = (revision / metadata['kind']).stat().st_mtime
                modified = datetime.fromtimestamp(marker_time,timezone.utc).isoformat()
            except FileNotFoundError:
                continue
            if metadata['kind'] != 'static':
                continue
            size = metadata['bytes']
            if type(size) is not int or size < 0:
                raise ValueError('Invalid publication size')
            total += size
            latest = max(latest,modified) if latest else modified
            if role != 'guest':
                item = row('publication','Версия сайта '+project.name,project.name+'/'+revision.name,size,
                           'Размер опубликованного сайта. Удаление возможно для неактивной версии.',project.name,modified)
                yield {**item,'version':revision.name}
    if role == 'guest' and total:
        yield row('publication','Сохранённые версии сайтов','sites',total,'Общий размер ранее опубликованных версий.',modified=latest)


async def docker_objects(profile,settings):
    from .project_compose_runtime import owner_docker_images, owner_docker_volumes
    for reader,kind in ((owner_docker_images,'Образ'),(owner_docker_volumes,'Том')):
        records = await reader(profile,settings)
        if records is None:
            yield {'incomplete':'docker'}
            continue
        for record in records:
            identity = record['id']
            if kind == 'Образ':
                name = ', '.join(record['tags']) or identity
                version = identity.removeprefix('sha256:')
            else:
                name = record['name']
                version = record['version']
            item = row('docker',name,identity,record.get('sizeBytes'),
                       kind + ' личного Docker. Этот размер входит в оценку Docker; общие слои могут использоваться несколькими образами.',
                       record.get('project'))
            yield {**item,'version':version}


async def inventory(profile):
    settings = execution.load_settings({'registryPath':'/etc/brai-dev/identity/registry.json'})
    try:
        for version in publication_rows(profile['userId'],'admin' if profile.get('admin') is True else profile['role'],settings):
            print(json.dumps(version))
    except (OSError,ValueError,RuntimeError,KeyError,subprocess.SubprocessError):
        print(json.dumps({'incomplete':'publication'}))
    try:
        size = await owner_docker_usage(profile,settings)
    except (OSError,ValueError,RuntimeError,KeyError,TimeoutError):
        size = None
    if size is None:
        print(json.dumps({'incomplete':'docker'}))
    if (profile.get('admin') or profile.get('role') in ('creator','admin')) and size is not None:
        try:
            async for record in docker_objects(profile,settings):
                print(json.dumps(record))
        except (OSError, ValueError, RuntimeError, KeyError, TimeoutError):
            print(json.dumps({'incomplete':'docker'}))
    if size != 0:
        print(json.dumps(row('docker','Личный Docker','engine',size,
              'Образы, контейнеры, тома и кэш сборки по данным Docker. Удаление приложения через project_application remove сохраняет тома. С deleteVolumes система предложит подтвердить выбранные тома.')))


if __name__ == '__main__':
    asyncio.run(inventory(json.load(sys.stdin)))
