"""Оценить прямую команду или пережить повтор уже предложенного выбора."""
import hashlib
import json
import re
import unicodedata
from dataclasses import dataclass


def label(value):
    # A single filename cannot introduce another line, direction override or quoted item.
    return json.dumps(''.join(char if not unicodedata.category(char).startswith('C') else
                              '\\u%04x' % ord(char) for char in value), ensure_ascii=False)


@dataclass(frozen=True)
class Entry:
    area: str
    id: str
    name: str
    version: str
    size: int | None

    def __post_init__(self):
        if self.area not in ('artifact', 'project', 'docker', 'publication') or not all(
                isinstance(value, str) and value for value in (self.id, self.name)):
            raise ValueError('Invalid entry')
        if not re.fullmatch('[a-f0-9]{64}', self.version) or not (self.size is None and self.area == 'docker' or type(self.size) is int and self.size >= 0):
            raise ValueError('Invalid selection version')

    def aliases(self):
        names = (self.name, self.id)
        return set(names) | {f'{self.area}/{self.id}',f'{self.area}:{self.id}'}


def selection_digest(entries):
    rows = [(e.area, e.id, e.version, e.name, e.size) for e in entries]
    if not rows or len({r[:2] for r in rows}) != len(rows):
        raise ValueError('Empty or duplicate selection')
    return hashlib.sha256(json.dumps(sorted(rows), ensure_ascii=True).encode()).hexdigest()


def list_text(entries):
    selection_digest(entries)
    rows = []
    for e in entries:
        place = {'project':'Проект','artifact':'Артефакты','docker':'Docker','publication':'Версия сайта'}[e.area]
        identity = e.id if e.area in ('project','publication') else f'{e.name} ({e.id})'
        if e.area == 'docker' and e.id == 'retained-engine':
            identity += ' — все сохранённые образы, контейнеры, тома с базами данных и кэш'
        size = 'размер неизвестен' if e.size is None else f'{e.size} Б'
        rows.append(f'• {place} — {label(identity)}, {size}')
    return 'Удалить эти файлы безвозвратно?\n' + '\n'.join(rows)


def direct_command(text, entries, inventory, *, qualified=False):
    """The complete private human message must consist of a command and exact unambiguous names."""
    entries = tuple(entries)
    selection_digest(entries)
    match = re.fullmatch(r'(?:пожалуйста[, ]+)?(?:удали(?:те)?|сотри(?:те)?|delete|remove)\s+'
                         r'(?:(?:только|безвозвратно)\s+)?(?:(?:файл(?:ы)?|files?)\s+)?(.+)',
                         text.strip(), flags=re.I | re.S)
    if not match:
        return False
    value = match[1].strip()
    aliases = {}
    for item in inventory:
        for alias in ({f'{item.area}:{item.id}'} if qualified else item.aliases()):
            aliases.setdefault(alias, set()).add(item)
    if not value or value.endswith('?'):
        return False
    # Parse all exact ways to read a list. For example, "a, b" may be one filename or two.
    # Keep the two alternatives needed to detect ambiguity at each offset.
    tokens = {}
    for alias, rows in aliases.items():
        for token in {alias, f'"{alias}"' , f'«{alias}»', f"'{alias}'", chr(96)+alias+chr(96)}:
            tokens.setdefault(token, set()).update(rows)
    separator = re.compile(r'\s*(?:,|\n)\s*|\s+(?:и|and)\s+', flags=re.I)
    endings = {len(value): {()}}
    for pos in range(len(value) - 1, -1, -1):
        paths = set()
        for token, rows in tokens.items():
            if not token or not value.startswith(token, pos):
                continue
            end = pos + len(token)
            if end != len(value):
                sep = separator.match(value, end)
                if not sep:
                    continue
                end = sep.end()
            for row in rows:
                for suffix in endings.get(end, ()):
                    paths.add((row, *suffix))
                    if len(paths) > 1: break
                if len(paths) > 1: break
            if len(paths) > 1: break
        if paths: endings[pos] = paths
    candidates = endings.get(0, set())
    if len(candidates) != 1:
        return False
    result, = candidates
    return len(result) == len(entries) and set(result) == set(entries)


def approval(text):
    words = ' '.join(text.casefold().strip().rstrip('.!').split())
    return words in ('да', 'подтверждаю', 'согласен', 'согласна', 'да, удали', 'да удали',
                     'удали их', 'удали эти файлы', 'да, удали эти файлы', 'yes', 'yes, delete them',
                     'delete those files', 'delete them')
