# ABOUTME: Синтетическая проверка реального декодирования пикселей и модельного протокола.
# ABOUTME: Проверяет повтор, отзыв прав и неопределённость без доступа к Telegram или внешней модели.
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import unittest
import uuid
from unittest.mock import patch
import zlib

from files.store import FileStore
from identity import intake_vision as vision


def png():
    def chunk(kind, data):
        return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data))
    red = b'\xff\x00\x00' * 32
    blue = b'\x00\x00\xff' * 32
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>2I5B', 64, 16, 8, 2, 0, 0, 0))
            + chunk(b'tEXt', b'fixture\0must never reach model') + chunk(b'IDAT', zlib.compress((b'\0' + red + blue) * 16))
            + chunk(b'IEND', b''))


def stream(model=vision.MODEL, status='completed', text='Синтетический ответ'):
    payload = {'type': 'response.completed', 'response': {'id': 'fixture-response', 'model': model,
        'status': status, 'output': [{'type': 'message', 'status': 'completed', 'role': 'assistant',
            'content': [{'type': 'output_text', 'text': text}]}]}}
    return io.BytesIO(b'data: ' + json.dumps(payload).encode() + b'\n\n')


class VisionTest(unittest.TestCase):
    def test_png_pixels_reach_model_request_without_metadata(self):
        body = json.loads(vision.request_body(png(), 'image/png'))
        self.assertFalse(body['store'])
        self.assertEqual(body['model'], vision.MODEL)
        data = base64.b64decode(body['input'][0]['content'][1]['image_url'].split(',', 1)[1])
        self.assertNotIn(b'must never reach model', data)
        rgb = subprocess.run(['/usr/bin/ffmpeg', '-v', 'error', '-f', 'image2pipe', '-i', 'pipe:0',
            '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'], input=data, capture_output=True, check=True).stdout
        self.assertEqual(len(rgb), 64 * 16 * 3)
        self.assertGreater(rgb[0], 240)
        self.assertLess(rgb[2], 10)
        self.assertGreater(rgb[63 * 3 + 2], 240)
        with self.assertRaises(vision.UnsupportedImage):
            vision.request_body(png(), 'image/jpeg')

    def test_only_final_model_envelope_is_evidence(self):
        self.assertEqual(vision.read_response(stream())['responseId'], 'fixture-response')
        for source in [stream(model='other'), stream(status='incomplete'), stream(text=' '),
                       io.BytesIO(b'data: {"type":"response.output_text.delta","delta":"text"}\n')]:
            with self.assertRaises(ValueError):
                vision.read_response(source)

    def test_receipt_after_success_or_lost_response(self):
        owner = 'synthetic'
        profile, aid, operation = (str(uuid.uuid4()) for _ in range(3))
        image = png()
        digest = hashlib.sha256(image).hexdigest()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = FileStore(root / 'state', root / 'cache', owner, None)
            path = files.cache / aid / 'synthetic.png'
            path.parent.mkdir()
            path.write_bytes(image)
            metadata = {'artifactId': aid, 'localPath': str(path), 'filename': path.name, 'mimeType': 'image/png',
                        'sizeBytes': len(image), 'sha256': digest}
            args = {'owner': owner, 'profileId': profile, 'profileGeneration': 2,
                    'artifactId': aid, 'operationId': operation, 'sha256': digest}
            with patch.object(files, 'call', return_value=metadata), patch.dict(os.environ, BRAI_IDENTITY_PROFILE_ID=profile), \
                 patch('identity.native_policy.principal', return_value={'role': 'user', 'generation': 2}) as principal, \
                 patch.object(vision, 'call_model', return_value=vision.read_response(stream())) as model:
                first = vision.describe(files, **args)
                self.assertEqual(first['state'], 'succeeded')
                self.assertEqual(vision.describe(files, **args), first)
                self.assertEqual(model.call_count, 1)
                principal.return_value['role'] = 'guest'
                self.assertEqual(vision.describe(files, **args)['state'], 'unavailable')
                principal.return_value['role'] = 'user'
                model.side_effect = ConnectionResetError()
                args['operationId'] = str(uuid.uuid4())
                self.assertEqual(vision.describe(files, **args)['state'], 'unknown')
                self.assertEqual(vision.describe(files, **args)['state'], 'unknown')
                self.assertEqual(model.call_count, 2)


    def test_profile_summary_confirms_hash_and_persists_real_response_fields(self):
        profile, operation = str(uuid.uuid4()), str(uuid.uuid4())
        material = [{'kind': 'original', 'artifactId': None, 'text': 'Синтетический текст'}]
        canonical = json.dumps(material, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()
        digest = hashlib.sha256(canonical).hexdigest()
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            files = FileStore(root / 'state', root / 'cache', 'synthetic', None)
            args = dict(owner='synthetic', profileId=profile, profileGeneration=1, operationId=operation,
                        materialHash=digest, material=material)
            with patch.dict(os.environ, BRAI_IDENTITY_PROFILE_ID=profile), \
                 patch('identity.native_policy.principal', return_value={'role':'user', 'generation':1}), \
                 patch.object(vision, 'call_model', return_value=vision.read_response(stream(text=json.dumps(
                     {'title':'Заголовок','short':'Кратко','detailed':'Подробно'})))) as model:
                result = vision.summarize(files, **args)
                self.assertEqual(result['state'], 'succeeded')
                self.assertEqual(result['responseId'], 'fixture-response')
                self.assertEqual(vision.summarize(files, **args), result)
                self.assertEqual(vision.summarize(files, **{**args, 'materialHash':'0'*64})['state'], 'unavailable')
                self.assertEqual(model.call_count, 1)


if __name__ == '__main__':
    unittest.main()
