# ABOUTME: Проверяет формат подготовленного портрета и ориентиров лица.
# ABOUTME: Общие проверки для модельного ответа, кэша и локального рендера.
import base64
import struct
from zlib import crc32

# Вместимость существующего модельного relay.
RELAY_BODY_BYTES = 8 * 1024 * 1024
PORTRAIT_SIZE = 1024


def validate_landmarks(value):
    """Принять области лица или рот с явно неподвижными глазами."""
    if not isinstance(value, dict) or set(value) != {'leftEye', 'rightEye', 'mouth'}:
        return None
    left_eye, right_eye, mouth = (value[name] for name in ('leftEye', 'rightEye', 'mouth'))
    eyes_hidden = left_eye is None and right_eye is None
    for box in (mouth,) if eyes_hidden else (left_eye, right_eye, mouth):
        if (not isinstance(box, list) or len(box) != 4
                or not all(type(coord) is int and 0 < coord < 1000 for coord in box)):
            return None
        left, top, right, bottom = box
        if not (20 <= right - left <= 450 and 12 <= bottom - top <= 240):
            return None
    if eyes_hidden:
        return value
    left_x = (left_eye[0] + left_eye[2]) / 2
    right_x = (right_eye[0] + right_eye[2]) / 2
    mouth_x = (mouth[0] + mouth[2]) / 2
    if (left_eye[2] >= right_eye[0] or not left_x < mouth_x < right_x
            or mouth[1] <= max(left_eye[3], right_eye[3])
            or abs(left_eye[1] + left_eye[3] - right_eye[1] - right_eye[3]) > right_x - left_x):
        return None
    return value


def png_bytes(encoded, *, max_edge=PORTRAIT_SIZE):
    """Проверить квадратный PNG; max_edge=None разрешает нормализацию исходника модели."""
    if not isinstance(encoded, str) or len(encoded) > RELAY_BODY_BYTES:
        raise ValueError('AVATAR_PNG_INVALID')
    raw = base64.b64decode(encoded, validate=True)
    if len(raw) < 24 or raw[:16] != b'\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR':
        raise ValueError('AVATAR_PNG_INVALID')
    width, height = struct.unpack('>II', raw[16:24])
    if not 0 < width == height or (max_edge is not None and width > max_edge):
        raise ValueError('AVATAR_PNG_INVALID')
    start, pixels = 8, False
    while start + 12 <= len(raw):
        length = struct.unpack_from('>I', raw, start)[0]
        kind = raw[start + 4:start + 8]
        end = start + 8 + length
        if end + 4 > len(raw) or crc32(raw[start + 4:end]) != struct.unpack_from('>I', raw, end)[0]:
            break
        if kind == b'IDAT' and length:
            pixels = True
        if kind == b'IEND' and length == 0 and pixels and end + 4 == len(raw):
            return raw
        start = end + 4
    raise ValueError('AVATAR_PNG_INVALID')
