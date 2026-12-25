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
_UNITS = ('ноль один два три четыре пять шесть семь восемь девять десять одиннадцать двенадцать '
          'тринадцать четырнадцать пятнадцать шестнадцать семнадцать восемнадцать девятнадцать').split()
_TENS = ('', '', 'двадцать', 'тридцать', 'сорок', 'пятьдесят', 'шестьдесят', 'семьдесят', 'восемьдесят', 'девяносто')
_HUNDREDS = ('', 'сто', 'двести', 'триста', 'четыреста', 'пятьсот', 'шестьсот', 'семьсот', 'восемьсот', 'девятьсот')
_DAY = ('нулевое первое второе третье четвёртое пятое шестое седьмое восьмое девятое десятое '
        'одиннадцатое двенадцатое тринадцатое четырнадцатое пятнадцатое шестнадцатое '
        'семнадцатое восемнадцатое девятнадцатое двадцатое').split()
_DATE = re.compile(
    r'\b(?:(до|с|после|от|к|на|по|в)\s+)?(0?[1-9]|[12]\d|3[01])\s+'
    r'(января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\b', re.I)
_QUANTITY = re.compile(r'(\d{1,3}[ ]\d{3}(?!\d)|\d+)(?:[ ]*([₽%]))?')


def _form(n, one, few, many):
    if 11 <= n % 100 <= 14:
        return many
    return one if n % 10 == 1 else few if 2 <= n % 10 <= 4 else many


def _number(value, feminine=False):
    """Озвучить целое после проверки на коды и длинные цифровые последовательности."""
    if value < 20:
        if feminine and value in (1, 2):
            return 'одна' if value == 1 else 'две'
        return _UNITS[value]
    if value < 100:
        first, rest = _TENS[value // 10], value % 10
    elif value < 1000:
        first, rest = _HUNDREDS[value // 100], value % 100
    else:
        thousands, rest = divmod(value, 1000)
        first = _number(thousands, True) + ' ' + _form(thousands, 'тысяча', 'тысячи', 'тысяч')
    return first + (' ' + _number(rest, feminine) if rest else '')


def _quantity(match):
    digits, unit = match.groups()
    n = int(''.join(digits.split()))
    if unit == '₽':
        return _number(n) + ' ' + _form(n, 'рубль', 'рубля', 'рублей')
    if unit == '%':
        return _number(n) + ' ' + _form(n, 'процент', 'процента', 'процентов')
    return _number(n)


def _date(match):
    prep, digits, month = match.groups()
    day = int(digits)
    if day <= 20:
        word = _DAY[day]
    elif day == 30:
        word = 'тридцатое'
    else:
        word = _TENS[day // 10] + ' ' + _DAY[day % 10]
    if prep and prep.lower() in ('до', 'с', 'после', 'от', 'к'):
        ending = 'му' if prep.lower() == 'к' else 'го'
        word = word[:-1] + ending if word.endswith('ое') else word[:-1] + 'е' + ending
    return ' '.join(filter(None, (prep, word, month)))


def _time(match):
    hour, minute = map(int, match.groups())
    if minute == 0:
        return _number(hour) + ' ровно'
    return _number(hour) + (' ноль ' if minute < 10 else ' ') + _number(minute)


_TERMS = {'telegram': 'телеграм', 'brai': 'брай', 'dev': 'дев', 'release': 'релиз',
          'pdf': 'пи ди эф', 'ai': 'эй ай', 'ok': 'окей', 'casual': 'кэжуал',
          'fitness': 'фитнес', 'club': 'клуб', 'infinity': 'инфинити', 'online': 'онлайн',
          'google': 'гугл', 'apple': 'эпл', 'youtube': 'ютуб', 'openai': 'опен эй ай'}
_LETTERS = 'эй би си ди и эф джи эйч ай джей кей эл эм эн оу пи кью ар эс ти ю ви даблъю икс уай зэд'.split()
_TRANSLIT = str.maketrans('abcdefghijklmnopqrstuvwxyz', 'абкдефгхийклмнопкрстуввхиз')


def _pronounce(match):
    original = match[0]
    word = original.lower()
    if word in _TERMS:
        return _TERMS[word]
    if (original.isupper() and len(word) <= 4) or not re.search('[aeiouy]', word):
        return ' '.join(_LETTERS[ord(ch) - ord('a')] for ch in word)
    # Неизвестное слово читаем слитно. Неизвестные названия могут требовать уточнения произношения.
    for letters, sound in (('sh', 'ш'), ('ch', 'ч'), ('ph', 'ф'), ('th', 'т'), ('ck', 'к'),
                           ('ee', 'и'), ('oo', 'у'), ('qu', 'кв'), ('x', 'кс'), ('j', 'дж')):
        word = word.replace(letters, sound)
    return re.sub('c(?=[eiy])', 'с', word).translate(_TRANSLIT)


def spoken_reply(text):
    """Выбрать безопасные фразы из текста, если модель не подготовила озвучку."""
    if _PRIVATE.search(text):
        return ''
    text = re.sub(r'[*#_~]', '', text)
    text = text.replace('\u00a0', ' ').replace('\u202f', ' ')
    if _PRIVATE.search(text):
        return ''
    text = re.sub(r'(?<!\S)[−-](?=\d)', 'минус ', text)
    text = _DATE.sub(_date, text)
    text = re.sub(r'\b([01]?\d|2[0-3]):([0-5]\d)\b', _time, text)
    text = _QUANTITY.sub(_quantity, text)
    text = re.sub('[a-zA-Z]+', _pronounce, text)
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
