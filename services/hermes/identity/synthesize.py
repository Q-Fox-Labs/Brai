# ABOUTME: Подключает native command TTS к owner-bound синтезу Local AI.
# ABOUTME: Не читает ключи, не повторяет генерацию и проверяет полученные байты.
"""Одинаковый голосовой маршрут для native Hermes и короткого инструмента Brai."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import stat
import sys
import time
import uuid

from .tool_client import SYNTHESIS_BROKER_TIMEOUT, SYNTHESIS_TOOL, broker_call, synthesis_failure


# В запасном пути есть только публичный ответ. Не передавать в синтез команды,
# коды доступа, адреса, цитаты кода и идентификаторы из технических ответов.
_PRIVATE = re.compile(
    r'парол|секрет|токен|\bключ|\bпин\b|пинкод|\bкод\w*|одноразов|реквизит|'
    r'вход[ауе]?\b|войдите|логин|ввести|введите|авторизац|подтверждени[ея]\s*[:—-]?\s*\d|'
    r'password|secret|token|bearer|api[-_ ]?key|otp|passcode|pin\b|[a-z]{20,}|[\\/@=`<>]|\[\[|\d{5,}|'
    r'\d(?:[- ()]*\d){5,}|[a-z]\d|\d[a-z]|[a-z]{2,}[_-][a-z]|\w[.]\w',
    re.I)
_UNITS = ('зиро уан ту три фор файв сикс сэвэн эйт найн тэн илэвэн твэлв сёртин фортин '
          'фифтин сикстин сэвэнтин эйтин найнтин').split()
_TENS = ('', '', 'твэнти', 'сёрти', 'форти', 'фифти', 'сиксти', 'сэвэнти', 'эйти', 'найнти')


def _number(value):
    if value < len(_UNITS):
        return _UNITS[value]
    if value < 100:
        first, rest = _TENS[value // 10], value % 10
    elif value < 1000:
        first, rest = _UNITS[value // 100] + ' хандред', value % 100
    else:
        first, rest = _UNITS[value // 1000] + ' таузэнд', value % 1000
    return first + (' ' + _number(rest) if rest else '')


def spoken_reply(text):
    """Выбрать безопасные фразы из текста, если модель не подготовила озвучку."""
    if _PRIVATE.search(text):
        return ''
    text = re.sub(r'[*#_~]', '', text).replace('%', ' процентов ')
    text = re.sub(r'\d+', lambda m: _number(int(m[0])), text)
    terms = {'telegram': 'телеграм', 'brai': 'брай', 'dev': 'дев', 'release': 'релиз',
             'pdf': 'пи ди эф', 'ai': 'эй ай', 'ok': 'окей'}
    letters = 'эй би си ди и эф джи эйч ай джей кей эл эм эн оу пи кью ар эс ти ю ви даблъю экс уай зэд'.split()
    def pronounce(match):
        word = match[0].lower()
        return terms.get(word) or ' '.join(letters[ord(ch) - ord('a')] for ch in word)
    text = re.sub('[a-zA-Z]+', pronounce, text)
    text = re.sub(r"""[^А-Яа-яЁё.,!?;:—–…«»"'()\s-]""", ' ', text)
    text = ' '.join(text.split())
    # Для длинного текста используем фразу из самого ответа без вводного приветствия.
    if len(text) > 900:
        sentences = re.split(r'(?<=[.!?…])\s+', text)
        phrases = [s for s in sentences if re.search('[А-Яа-яЁё]', s)]
        text = next((s for s in phrases if not re.fullmatch(
            r'(привет|здравствуй(?:те)?|добры[йе] (день|вечер)|доброе утро|конечно|готово|да|нет)[.!…]*',
            s, re.I)), phrases[0] if phrases else '')
        if len(text) > 900:
            excerpt = text[:900]
            boundary = max(excerpt.rfind(mark) for mark in (',', ';', ' — '))
            if boundary < 0:
                boundary = excerpt.rfind(' ')
            text = excerpt[:boundary].rstrip() + '…' if boundary > 0 else ''
    return text if re.search('[А-Яа-яЁё]', text) else ''


def reply_audio(text, operation):
    """Получить ссылку через тот же личный брокер, что и командный TTS."""
    try:
        result = broker_call('voice.call', {'name': SYNTHESIS_TOOL,
            'args': {'text': text, 'operationId': operation}}, timeout=SYNTHESIS_BROKER_TIMEOUT)
        return str(uuid.UUID(result['audioArtifactId']))
    except (ValueError, OSError, KeyError, TypeError, AttributeError) as error:
        synthesis_failure(error, operation)
        raise


def synthesize_file(input_path, output_path, *, call=broker_call, timeout=SYNTHESIS_BROKER_TIMEOUT):
    """Выполнить один синтез и создать OGG в пределах бюджета командного TTS."""
    source, target = Path(input_path), Path(output_path)
    if not source.is_absolute() or not target.is_absolute() or not 0 < timeout <= SYNTHESIS_BROKER_TIMEOUT:
        raise ValueError('INVALID_ARGUMENT')
    info = source.lstat()
    if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 65536:
        raise ValueError('INVALID_TEXT')
    text = source.read_text(encoding='utf-8').strip()
    if not text or len(text) > 900:
        raise ValueError('INVALID_TEXT')
    if target.exists() or target.is_symlink():
        raise ValueError('OUTPUT_EXISTS')
    started = time.monotonic()
    def invoke(method, params):
        remaining = timeout - (time.monotonic() - started)
        if remaining <= 0:
            raise TimeoutError('DEADLINE_EXCEEDED')
        return call(method, params, timeout=remaining)
    operation = str(uuid.uuid4())
    try:
        result = invoke('voice.call', {'name': SYNTHESIS_TOOL, 'args': {'text': text, 'operationId': operation}})
    except (OSError, ValueError) as error:
        synthesis_failure(error, operation)
        raise
    stage = 'result'
    try:
        if not isinstance(result, dict) or not isinstance(result.get('audioArtifactId'), str):
            raise ValueError('INVALID_SYNTHESIS_RESULT')
        aid = result['audioArtifactId']
        stage = 'artifact_fetch'
        artifact = invoke('files.fetch', {'artifactId': aid})
        stage = 'artifact_verify'
        if (not isinstance(artifact, dict) or artifact.get('artifactId') != aid
                or artifact.get('mimeType') not in ('audio/ogg', 'audio/opus')):
            raise ValueError('INVALID_AUDIO_ARTIFACT')
        audio = Path(artifact['localPath'])
        info = audio.lstat()
        if not stat.S_ISREG(info.st_mode) or not 0 < info.st_size <= 50 * 1024 * 1024:
            raise ValueError('INVALID_AUDIO_ARTIFACT')
        raw = audio.read_bytes()
        if (len(raw) != artifact.get('sizeBytes') or not raw.startswith(b'OggS')
                or hashlib.sha256(raw).hexdigest() != artifact.get('sha256')):
            raise ValueError('INVALID_AUDIO_ARTIFACT')
        stage = 'output'
        if time.monotonic() - started >= timeout:
            raise TimeoutError('DEADLINE_EXCEEDED')
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'wb') as stream:
            stream.write(raw)
    except (ValueError, KeyError, OSError) as error:
        synthesis_failure(error, operation, stage=stage)
        raise


def main():
    """Принять пути command provider; не выводить текст, аудио или исходные ошибки."""
    parser = argparse.ArgumentParser()
    parser.add_argument('--input', required=True)
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    try:
        synthesize_file(args.input, args.output)
    except Exception:
        print('HERMES_IDENTITY_SYNTHESIS_FAILED', file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
