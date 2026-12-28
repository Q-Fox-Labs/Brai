# ABOUTME: Читает выбранную открытую публикацию Instagram или заданное число записей профиля.
# ABOUTME: Использует установленный Instaloader без входа и сохраняет выбранные файлы в личные загрузки.
import argparse
import contextlib
import io
from itertools import islice
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit
import uuid


class AccessRequired(Exception):
    """Источник требует вход для чтения профиля."""


def target(kind, value):
    """Из ссылки берём только идентификатор. Сетевой запрос строит сам Instaloader."""
    username = r'[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*'
    if kind == 'profile' and re.fullmatch('@?' + username, value):
        return value.removeprefix('@')
    if re.search(r'[\s\x00-\x1f\x7f]', value):
        raise ValueError
    url = urlsplit(value)
    if (url.scheme != 'https' or url.hostname not in ('www.instagram.com', 'instagram.com', 'm.instagram.com')
            or url.port not in (None, 443) or url.username is not None):
        raise ValueError
    pattern = r'/(?:p|reel|tv)/([A-Za-z0-9_-]+)/?' if kind == 'post' else f'/({username})/?'
    match = re.fullmatch(pattern, url.path)
    if not match:
        raise ValueError
    return match[1]


def describe(post):
    if not re.fullmatch(r'[A-Za-z0-9_-]+', post.shortcode):
        raise ValueError
    flags = post.get_is_videos()
    if not flags or len(flags) != post.mediacount or any(type(flag) is not bool for flag in flags):
        raise ValueError
    kinds = ['video' if flag else 'image' for flag in flags]
    return {'shortcode': post.shortcode, 'url': f'https://www.instagram.com/p/{post.shortcode}/',
            'author': post.owner_username, 'utc': post.date_utc.isoformat() + 'Z',
            'caption': post.caption, 'media': kinds}


def download(loader, post, item):
    root = Path(os.environ['HERMES_HOME']) / 'workspace/downloads'
    if not root.is_absolute() or root.resolve() != root:
        raise ValueError
    folder = root / ('instagram-' + uuid.uuid4().hex)
    folder.mkdir(parents=True, mode=0o700)
    # Instaloader заменяет слеши внутри target знаком ∕. Передаём только имя каталога.
    loader.dirname_pattern = str(root / '{target}')
    try:
        loader.download_post(post, target=folder.name)
    finally:
        # Instaloader дописывает .temp и переименовывает только готовый файл.
        # При отказе в середине карусели предыдущие кадры уже доступны.
        files, missing = [], []
        entries = list(folder.iterdir())
        for index, kind in enumerate(item['media'], 1):
            stem = 'item_' + str(index) if post.typename == 'GraphSidecar' else 'item'
            formats = ('.mp4',) if kind == 'video' else ('.jpg', '.jpeg', '.png', '.webp')
            matches = [p for p in entries if p.stem == stem and p.is_file() and not p.is_symlink()
                       and p.stat().st_size and p.suffix in formats]
            if len(matches) == 1:
                files.append(str(matches[0]))
            else:
                missing.append(index)
        if files:
            item['files'] = files
        if missing:
            item['missing_media'] = missing
    if missing:
        raise ValueError


def read(ig, args, selected, items):
    with ig.Instaloader(quiet=True, max_connection_attempts=1, iphone_support=False,
                        dirname_pattern='{target}', filename_pattern='item', save_metadata=False,
                        download_video_thumbnails=False, post_metadata_txt_pattern='') as loader:
        if args.kind == 'post':
            post = ig.Post.from_shortcode(loader.context, selected)
            if post.shortcode != selected:
                raise ValueError
            item = describe(post)
            item['url'] = 'https://www.instagram.com' + urlsplit(args.link).path.rstrip('/') + '/'
            items.append(item)
            if args.download:
                download(loader, post, item)
            return
        profile = ig.Profile.from_username(loader.context, selected)
        if profile.username.lower() != selected.lower():
            raise ValueError
        if profile.is_private:
            raise AccessRequired
        expected = min(profile.mediacount, args.count)
        seen = set()
        for post in islice(profile.get_posts(), args.count):
            if post.shortcode in seen:
                raise ValueError
            seen.add(post.shortcode)
            items.append(describe(post))
        if len(items) < expected:
            raise ValueError


def reason(error):
    if isinstance(error, AccessRequired) or type(error).__name__ == 'LoginRequiredException':
        return 'access_required'
    if isinstance(error, PermissionError):
        return 'file_access_denied'
    if re.search(r'\b429\b|too many requests', str(error), re.I):
        return 'rate_limited'
    if isinstance(error, ImportError):
        return 'dependency_unavailable'
    return 'source_unavailable'


def main():
    cli = argparse.ArgumentParser(allow_abbrev=False)
    sub = cli.add_subparsers(dest='kind', required=True)
    sub.add_parser('version')
    post = sub.add_parser('post', allow_abbrev=False)
    post.add_argument('link')
    post.add_argument('--download', action='store_true')
    profile = sub.add_parser('profile', allow_abbrev=False)
    profile.add_argument('account')
    profile.add_argument('--count', required=True, type=int)
    args = cli.parse_args()
    if args.kind != 'version':
        try:
            selected = target(args.kind, args.link if args.kind == 'post' else args.account)
            if args.kind == 'profile' and args.count < 1:
                raise ValueError
        except ValueError:
            print(json.dumps({'status': 'error', 'reason': 'invalid_target_or_count'}))
            return 1
    items = []
    try:
        if os.environ.get('BRAI_IDENTITY_MODE') == 'worker':
            sys.path.append('/opt/brai-profile/site-packages')
        # Не отдавать служебные строки библиотеки, ссылки на файлы и содержимое ошибок источника.
        with contextlib.redirect_stderr(io.StringIO()), contextlib.redirect_stdout(io.StringIO()):
            import instaloader
            if args.kind == 'version':
                result = {'status': 'ok', 'version': instaloader.__version__}
            else:
                read(instaloader, args, selected, items)
                result = {'status': 'ok', 'items': items}
    except Exception as error:
        result = {'status': 'partial' if items else 'error', 'reason': reason(error), 'items': items}
    print(json.dumps(result, ensure_ascii=False))
    return 0 if result['status'] == 'ok' else 1


if __name__ == '__main__':
    sys.exit(main())
