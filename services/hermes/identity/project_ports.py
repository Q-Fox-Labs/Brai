# ABOUTME: Binds personal project RPCs to installed DEV services and the authenticated worker.
# ABOUTME: The worker cannot supply an owner, execution identity, domain, or upstream address.
import asyncio
import errno
import logging

from . import project_execution


ROLES = ('user', 'admin', 'creator')
APP_CHANGES = {'app.start', 'app.stop', 'app.remove', 'compose.start', 'compose.stop', 'compose.remove'}
PORTS = {
    'personal_project': 'projects.execute',
    'project_application': 'projects.application',
    'project_publication': 'projects.publication',
}


def backend(tool):
    if tool == 'personal_project':
        return project_execution
    if tool == 'project_application':
        from . import project_compose
        return project_compose
    if tool == 'project_publication':
        from . import project_publication
        return project_publication
    raise ValueError('Unrecognized project tool')


def allowed(config, role, tool):
    return (config.get('registryPath') == '/etc/brai-dev/identity/registry.json'
            and role in ROLES and tool in PORTS and backend(tool).enabled(config))


def failure_reason(error):
    if isinstance(error, OSError):
        if error.errno == errno.EDQUOT:
            return 'OWNER_QUOTA_EXCEEDED'
        if error.errno == errno.ENOSPC:
            return 'STORAGE_FULL'
    if isinstance(error, BlockingIOError):
        return 'BUSY'
    if isinstance(error, FileNotFoundError):
        return 'NOT_FOUND'
    if isinstance(error, ValueError):
        return 'INVALID_ARGUMENT'
    if isinstance(error, PermissionError):
        return 'FORBIDDEN'
    if isinstance(error, TimeoutError):
        return 'DEADLINE_EXCEEDED'
    return 'INTERNAL'


async def dispatch(broker, uid, profile, method, params):
    tool = next(name for name, port in PORTS.items() if port == method)
    if not allowed(broker.config, profile['role'], tool):
        raise PermissionError('Personal projects unavailable')
    action = params.get('action')
    if not isinstance(action, str):
        raise ValueError('Invalid project action')
    if tool == 'project_application' and action.startswith('compose.') and profile['role'] not in ('creator', 'admin'):
        raise PermissionError('Compose requires an administrator or creator')
    if tool == 'project_publication' and action == 'publish_app' and not allowed(
            broker.config, profile['role'], 'project_application'):
        raise PermissionError('Application runtime unavailable')
    result = await backend(tool).request(broker, uid, profile, params)
    current = await broker.authorize(uid, require_generation=True)
    if any(current.get(field) != profile[field] for field in ('userId','profileId','role','generation')):
        raise PermissionError('Project access changed')
    return result


async def _reconcile(broker, tool):
    try:
        return await backend(tool).reconcile(broker)
    except Exception as error:
        logging.getLogger(__name__).warning('project_reconciliation_pending service=%s error=%s',
                                            tool, type(error).__name__)
        return {'state': 'pending'}


async def maintain(broker, wake, retry_interval):
    """Use the Auth lifecycle cadence while running applications need supervision."""
    wake.set()
    publication_pending = False
    while True:
        changed = wake.is_set()
        wake.clear()
        app = {'state': 'ready'}
        if backend('project_application').enabled(broker.config):
            app = await _reconcile(broker, 'project_application')
        if changed or app.get('changed') or publication_pending or app.get('state') != 'ready':
            # This also closes old static routes if the operator removed the publication configuration.
            publication = await _reconcile(broker, 'project_publication')
            publication_pending = publication.get('state') != 'ready'
        if not (publication_pending or app.get('watchRunning') or app.get('state') != 'ready'):
            await wake.wait()
            continue
        try:
            await asyncio.wait_for(wake.wait(), retry_interval)
        except TimeoutError:
            pass
