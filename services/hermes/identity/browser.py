# ABOUTME: Формирует личный sandbox-enabled Chrome для отдельного Hermes worker.
# ABOUTME: Не запускает браузер и не открывает общий пользовательский CDP.
"""Чистая конфигурация browser unit; установщик проверяет исходный бинарник."""

import re
import uuid
from pathlib import PurePosixPath

from .profiles import _digest, _path


def browser_identity(profile):
    """Вернуть отдельную личность guest Chrome или прежнюю личность обычного профиля."""
    home = _path(profile['home'])
    profile_id = profile['profileId']
    if not isinstance(profile_id, str) or str(uuid.UUID(profile_id)) != profile_id:
        raise ValueError('Invalid profile identity')
    name = profile['username']
    if not isinstance(name, str) or not re.fullmatch(r'braiu-[0-9a-f]{20}', name):
        raise ValueError('Invalid profile account')
    if profile.get('role') == 'guest':
        name = 'braib-' + _digest(profile['userId'])[:20]
        home = str(PurePosixPath(home).parent.parent / 'browser-guests' / profile_id)
    return {'username': name, 'home': home, 'browser': home + '/browser'}


def browser_unit(profile, *, chrome_root, instance='dev', window_helper=None):
    """Сформировать unit Chrome с отдельным стабильным сетевым пространством."""
    identity = browser_identity(profile)
    home, name, browser = identity['home'], identity['username'], identity['browser']
    root = _path(chrome_root)
    profile_id = profile['profileId']
    guest = profile.get('role') == 'guest'
    if not re.fullmatch(r'[a-z][a-z0-9-]{0,31}', instance):
        raise ValueError('Invalid instance')
    chrome = str(PurePosixPath(root) / 'chrome')
    lines = [
        '[Unit]', 'Description=Brai personal browser ' + profile_id,
        '[Service]', 'Type=simple', 'User=' + name, 'Group=' + name,
        'Environment=HOME=' + home, 'Environment=TMPDIR=' + browser + '/tmp',
        'Environment=XDG_CACHE_HOME=' + browser + '/cache',
        'ExecStart=' + chrome + ' --headless=new --remote-debugging-address=127.0.0.1'
        ' --force-prefers-reduced-motion --remote-debugging-port=19364 --user-data-dir=' + browser + '/profile'
        ' --no-first-run --no-default-browser-check --disable-background-networking'
        ' --disable-component-update --disable-sync'
        + (' --disable-extensions' if guest else '')
        + ' --proxy-server=http://127.0.0.1:' + ('18081' if guest else '18080')
        + ' --proxy-bypass-list=<-loopback> about:blank',
        'UMask=0077', 'Restart=on-failure', 'RestartSec=3',
        'PrivateNetwork=yes', 'PrivateTmp=yes', 'PrivateDevices=yes',
        'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'AmbientCapabilities=',
        'ProtectSystem=strict', 'ProtectHome=yes', 'ProtectProc=invisible', 'ProcSubset=pid',
        'ProtectKernelTunables=yes', 'ProtectKernelModules=yes', 'ProtectKernelLogs=yes',
        'ProtectControlGroups=yes', 'RestrictNamespaces=user pid net', 'RestrictSUIDSGID=yes',
        'LockPersonality=yes', 'RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6',
        'TemporaryFileSystem=/run:ro /var/lib:ro /opt:ro',
        'InaccessiblePaths=-/srv -/etc/brai -/etc/brai-dev -/etc/ansible -/mnt -/media',
        'BindReadOnlyPaths=' + root + ':' + root,
        'BindPaths=' + home,
        'ReadWritePaths=' + home,
        'KillMode=control-group', 'TimeoutStopSec=30', 'LimitNOFILE=4096',
        'TasksMax=256', 'MemoryHigh=1G', 'MemoryMax=2G',
        '[Install]', 'WantedBy=multi-user.target', '',
    ]
    if window_helper is not None:
        # This file belongs to the immutable software generation, never to HOME.
        helper = _path(window_helper)
        if not re.fullmatch(r'/[a-zA-Z0-9_./-]+/browser_windows[.]py', helper):
            raise ValueError('Invalid browser window helper')
        # JoinsNamespaceOf also shares PrivateTmp. The journal must outlive
        # neither Chrome nor its own mount namespace, even with a warm worker.
        lines[lines.index('[Install]'):lines.index('[Install]')] = [
            'TemporaryFileSystem=/run/brai-window-journal:rw,nosuid,nodev,noexec,mode=1777',
            'BindReadOnlyPaths=' + helper + ':/opt/brai-browser-windows.py',
            'ExecStartPre=/usr/bin/python3 -ISB /opt/brai-browser-windows.py start',
            'ExecStopPost=/usr/bin/python3 -ISB /opt/brai-browser-windows.py stop',
        ]
    return '\n'.join(lines)
