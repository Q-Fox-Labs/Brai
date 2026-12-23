# ABOUTME: Создаёт только точные операторские site blocks Caddy и обслуживает принятый Unix-сокет.
# ABOUTME: К публичному запросу подключается единственный endpoint приложения после проверки его UID ядром.
import argparse
import asyncio
import ctypes
import os
import pwd
import socket
import stat
import struct
import sys

from . import project_publication as publication


def render(hosts, *, upstream_http=False):
    """Return standalone site blocks; no wildcard, shared routes or Caddy API changes."""
    blocks = []
    for host, (owner, project) in sorted(hosts.items()):
        # All substitutions are either verified DNS/slug labels or SHA256 digests.
        active = publication.ACTIVE / publication.key(owner) / project / publication.selector_name(host)
        front = publication.EDGE / (publication.route_key(owner, project) + '.sock')
        address = 'http://' + host + ':8080' if upstream_http else host
        blocks.append(f'''{address} {{
    route {{
        @revoked file {{
            root {publication.ACTIVE}
            try_files {publication.revocation_marker(owner).name}
        }}
        respond @revoked 404
        @dynamic file {{
            root {active}
            try_files dynamic
        }}
        reverse_proxy @dynamic unix/{front} {{
            transport http {{
                keepalive off
            }}
        }}
        @static file {{
            root {active}
            try_files static
        }}
        handle @static {{
            root * {active}/site
            header X-Content-Type-Options nosniff
            file_server
        }}
        respond 404
    }}
}}
''')
    return '\n'.join(blocks)


def connect_backend(owner, project, project_uid):
    if not project_uid:
        raise PermissionError('Dedicated non-root app identity required')
    private = publication.BACKENDS / publication.key(owner) / project
    publication.execution._protected_directory(private.parent)
    directory = os.open(private, publication.DIRECTORY)
    try:
        info = os.fstat(directory)
        if info.st_uid != 0 or info.st_mode & 0o007:
            raise PermissionError('Untrusted app socket directory')
        return _connect_verified(directory, project_uid)
    finally:
        os.close(directory)


def _connect_verified(directory, project_uid):
    anchor = os.open('http.sock', os.O_PATH | os.O_NOFOLLOW, dir_fd=directory)
    try:
        endpoint = os.fstat(anchor)
        if not stat.S_ISSOCK(endpoint.st_mode) or endpoint.st_uid != project_uid:
            raise PermissionError('Invalid app endpoint')
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            # A full tenant backlog must not block route changes or the operator's grant lock.
            sock.setblocking(False)
            sock.connect(f'/proc/self/fd/{anchor}')
            sock.setblocking(True)
            _, real_uid, _ = struct.unpack('3i', sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if real_uid != project_uid:
                raise PermissionError('Application listener identity changed')
            return sock
        except BaseException:
            sock.close()
            raise
    finally:
        os.close(anchor)


async def _forward(listener, backend):
    frontend_read, frontend_write = await asyncio.open_unix_connection(sock=listener)
    backend_read, backend_write = await asyncio.open_unix_connection(sock=backend)
    async def pump(reader, writer):
        while data := await reader.read(65536):
            writer.write(data)
            await writer.drain()
        writer.write_eof()
        await writer.drain()
    try:
        async with asyncio.TaskGroup() as group:
            group.create_task(pump(frontend_read, backend_write))
            group.create_task(pump(backend_read, frontend_write))
    finally:
        frontend_write.close()
        backend_write.close()
        await asyncio.gather(frontend_write.wait_closed(), backend_write.wait_closed(), return_exceptions=True)


def watch_selection(selected, fence=None):
    # Linux inotify tracks atomic replacements of the active symlink in its root-owned parent.
    libc = ctypes.CDLL(None, use_errno=True)
    fd = libc.inotify_init1(os.O_CLOEXEC | os.O_NONBLOCK)
    if fd < 0:
        raise OSError(ctypes.get_errno(), 'Cannot watch publication state')
    # IN_MOVED_FROM/TO, CREATE, DELETE, DELETE_SELF and MOVE_SELF.
    directories = {selected.parent} if fence is None else {selected.parent, fence.parent}
    for directory in directories:
        if libc.inotify_add_watch(fd, os.fsencode(directory), 0x40 | 0x80 | 0x100 | 0x200 | 0x400 | 0x800) < 0:
            code = ctypes.get_errno()
            os.close(fd)
            raise OSError(code, 'Cannot watch publication selector')
    return fd


async def forward_selected(listener, backend, watch, selected, fence=None):
    loop = asyncio.get_running_loop()
    withdrawn = loop.create_future()
    names = {os.fsencode(selected.name)}
    if fence is not None:
        names.add(os.fsencode(fence.name))
    event = struct.Struct('iIII')

    def changed():
        try:
            events = os.read(watch, 65536)
        except BlockingIOError:
            return
        offset = 0
        while offset < len(events):
            _, _, _, size = event.unpack_from(events, offset)
            offset += event.size
            item = events[offset:offset + size].rstrip(b'\0')
            offset += size
            # An unnamed event covers directory removal, unmount, lost watch or queue overflow.
            if (not item or item in names) and not withdrawn.done():
                withdrawn.set_result(None)
                break

    loop.add_reader(watch, changed)
    stream = asyncio.create_task(_forward(listener, backend))
    try:
        await asyncio.wait((stream, withdrawn), return_when=asyncio.FIRST_COMPLETED)
    finally:
        loop.remove_reader(watch)
        withdrawn.cancel()
        stream.cancel()
        await asyncio.gather(stream, return_exceptions=True)


def relay(host, owner, project, listener):
    # The root-owned socket unit supplies its exact binding. Tenant processes cannot create
    # this frontend listener or its active selector and receive no access to the owner registry.
    if not publication.PROJECT_NAME.fullmatch(project):
        raise ValueError('Invalid project name')
    project_uid = pwd.getpwnam('bproj-' + publication.key(publication.execution.INSTANCE + ':' + owner)[:24]).pw_uid
    if os.getuid() != project_uid or not project_uid or os.geteuid() != project_uid:
        raise PermissionError('Relay must run as the assigned project account')
    front = publication.EDGE / (publication.route_key(owner, project) + '.sock')
    if listener.family != socket.AF_UNIX or listener.getsockname() != str(front):
        raise PermissionError('Unexpected accepted socket')
    selected = publication.ACTIVE / publication.key(owner) / project / publication.selector_name(host)
    fence = publication.revocation_marker(owner)
    watch = watch_selection(selected, fence)
    try:
        if fence.exists() or not (selected / 'dynamic').is_file():
            raise PermissionError('Application route inactive')
        with connect_backend(owner, project, project_uid) as backend:
            asyncio.run(forward_selected(listener, backend, watch, selected, fence))
    finally:
        os.close(watch)


def main():
    args = argparse.ArgumentParser()
    commands = args.add_subparsers(dest='command', required=True)
    commands.add_parser('render').add_argument('--upstream-http', action='store_true')
    relay_cmd = commands.add_parser('relay')
    for name in ('host', 'owner', 'project'):
        relay_cmd.add_argument(name)
    revoke = commands.add_parser('revoke')
    revoke.add_argument('--owner', required=True)
    revoke.add_argument('--generation', type=int)
    options = args.parse_args()
    if options.command == 'render':
        sys.stdout.write(render(publication.read_assignments(), upstream_http=options.upstream_http))
    elif options.command == 'revoke':
        if os.geteuid() != 0:
            raise PermissionError('Root lifecycle required')
        publication.revoke(options.owner, expected_generation=options.generation)
    else:
        with socket.socket(fileno=os.dup(0)) as accepted:
            relay(options.host, options.owner, options.project, accepted)


if __name__ == '__main__':
    main()
