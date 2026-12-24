# ABOUTME: Отделяет список окон служебного Chrome от постоянных данных сайтов.
# ABOUTME: Работает только под личным UID браузера в отдельной файловой системе журнала.
"""Keep the original session for rollback, including after a machine restart."""
import os
from pathlib import Path
import stat
import sys


def _directory(parent, name):
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open(name, flags, dir_fd=parent)
    if os.fstat(fd).st_uid != os.geteuid():
        os.close(fd)
        raise PermissionError('Unexpected browser directory owner')
    return fd


def _state(fd, name):
    try:
        return os.stat(name, dir_fd=fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def prepare(home, transient, action):
    """Only the window journal is transient. Never traverse a profile symlink."""
    if action not in ('start', 'stop') or not transient.is_absolute():
        raise ValueError('Invalid browser action')
    fd = _directory(None, home)
    try:
        for part in ('browser', 'profile', 'Default'):
            if part == 'Default' and action == 'start' and not _state(fd, part):
                os.mkdir(part, 0o700, dir_fd=fd)
            child = _directory(fd, part)
            os.close(fd)
            fd = child
        current, saved = 'Sessions', 'Sessions.brai-original'
        state, previous = _state(fd, current), _state(fd, saved)
        if previous and (not stat.S_ISDIR(previous.st_mode) or previous.st_uid != os.geteuid()):
            raise PermissionError('Invalid saved browser windows')
        if state and stat.S_ISLNK(state.st_mode):
            if os.readlink(current, dir_fd=fd) != str(transient):
                raise PermissionError('Unexpected browser windows link')
            # A power loss can leave our link pointing at a vanished journal mount.
            os.unlink(current, dir_fd=fd)
        elif state:
            if previous or not stat.S_ISDIR(state.st_mode) or state.st_uid != os.geteuid():
                raise PermissionError('Unexpected browser windows')
            if action == 'stop':
                return
            os.rename(current, saved, src_dir_fd=fd, dst_dir_fd=fd)
        if action == 'start':
            os.symlink(transient, current, dir_fd=fd)
        elif previous:
            os.rename(saved, current, src_dir_fd=fd, dst_dir_fd=fd)
    finally:
        os.close(fd)


if __name__ == '__main__':
    if not os.geteuid():
        raise PermissionError('Browser preparation requires a personal UID')
    journal = Path('/run/brai-window-journal')
    if sys.argv[1] == 'start' and not journal.is_mount():
        raise RuntimeError('Private browser journal not mounted')
    prepare(Path(os.environ['HOME']), journal, sys.argv[1])
