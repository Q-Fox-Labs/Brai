# ABOUTME: Проверяет подбор, кэш и движение на синтетическом профиле.
# ABOUTME: Не читает Telegram, авторизацию провайдера и данные реальных пользователей.
import base64
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
from zlib import compress, crc32

sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from files.store import FileStore
from identity.avatar.landmarks import png_bytes
from identity.avatar.profile_avatar import (AvatarUnavailable, InvalidPortrait, _sse_json, avatar_action, avatar_followup,
                                            build_portrait, inspect_photo, prepare_avatar, select_avatar,
                                            stylize, validate_landmarks)

LANDMARKS = {'leftEye': [300, 270, 415, 355], 'rightEye': [585, 270, 700, 355],
             'mouth': [425, 590, 575, 660]}


class ProfileAvatarTests(unittest.TestCase):
    def test_explicit_photo_caption_starts_preview_only_with_an_attachment(self):
        for request in ('Вот это изображение теперь поставь на кругляшку!',
                        'Поставь эту картинку на кружочки', 'Поставь фото на кружочек'):
            with self.subTest(request=request):
                self.assertEqual(avatar_action(request, has_attachment=True), ('preview', None))
                self.assertIsNone(avatar_action(request))
        self.assertIsNone(avatar_action('Ответь кружочком', has_attachment=True))
        self.assertIsNone(avatar_action('Не ставь это фото на кружок', has_attachment=True))
        self.assertIsNone(avatar_followup('Сделай презентацию в стиле комикса'))
        self.assertEqual(avatar_followup('Да, поставь'), ('confirm', None))

    def test_selection_skips_bad_source_and_unusable_render(self):
        photo = Mock(side_effect=[
            {'jpeg': '/9j/preview', 'nextOffset': 1},
            {'jpeg': '/9j/portrait', 'nextOffset': 2},
            {'jpeg': '/9j/pet', 'nextOffset': None},
        ])
        edit = Mock(side_effect=['image-with-turned-head', 'image-with-clear-mouth'])
        inspect = Mock(side_effect=[{'suitable': False}, {'suitable': True}, {},
                                   {'suitable': True}, LANDMARKS])
        avatar = select_avatar('123', photo=photo, inspect=inspect, edit=edit)
        self.assertEqual(avatar, {'png': 'image-with-clear-mouth', 'landmarks': LANDMARKS})
        self.assertEqual([c.args[0] for c in photo.call_args_list], [0, 1, 2])
        self.assertEqual([c.args[0] for c in edit.call_args_list],
                         ['data:image/jpeg;base64,/9j/portrait', 'data:image/jpeg;base64,/9j/pet'])

    def test_manual_portrait_accepts_source_without_a_face_and_checks_mouth_on_result(self):
        hidden = {**LANDMARKS, 'leftEye': None, 'rightEye': None}
        inspect = Mock(return_value=hidden)
        edit = Mock(return_value='rendered')
        self.assertEqual(build_portrait('fixture', inspect=inspect, edit=edit, manual=True, style='Акварель'),
                         {'png': 'rendered', 'landmarks': hidden})
        edit.assert_called_once_with('fixture', style='Акварель', variation=False)
        self.assertEqual(inspect.call_args.args[0], ('fixture', 'data:image/png;base64,rendered'))

    def test_cannot_decode_one_edit_but_keeps_looking_for_an_older_photo(self):
        photo = Mock(side_effect=[
            {'jpeg': '/9j/faces', 'nextOffset': 1},
            {'jpeg': '/9j/older', 'nextOffset': None},
        ])
        edit = Mock(side_effect=[InvalidPortrait('fixture'), 'validPNG'])
        inspect = Mock(side_effect=[{'suitable': True}, {'suitable': True}, LANDMARKS])
        self.assertEqual(select_avatar('123', photo=photo, edit=edit, inspect=inspect),
                         {'png': 'validPNG', 'landmarks': LANDMARKS})
        self.assertEqual(edit.call_count, 2)

    def test_invalid_provider_image_does_not_create_an_empty_cache_entry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            files = FileStore(root / 'state', root / 'cache', 'test-owner', None)
            build = lambda telegram_id: select_avatar(
                telegram_id, photo=Mock(return_value={'jpeg': '/9j/upload', 'nextOffset': None}),
                inspect=Mock(return_value={'suitable': True}), edit=Mock(side_effect=InvalidPortrait('fixture')))
            with self.assertLogs(level='WARNING'), self.assertRaises(AvatarUnavailable):
                prepare_avatar(files, '123', build=build)
            self.assertEqual(list(files.work.iterdir()), [])

    def test_live_edit_geometry_is_normalized_before_landmark_analysis(self):
        def chunk(kind, data):
            return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', crc32(kind + data))
        input_edge = 1254
        image = (b'\x89PNG\r\n\x1a\n'
                 + chunk(b'IHDR', struct.pack('>IIBBBBB', input_edge, input_edge, 8, 2, 0, 0, 0))
                 + chunk(b'IDAT', compress((b'\0' + b'\x20\x70\xd0' * input_edge) * input_edge))
                 + chunk(b'IEND', b''))
        response = {'data': [{'b64_json': base64.b64encode(image).decode()}]}
        with patch('identity.avatar.profile_avatar._post', return_value=response):
            output = png_bytes(stylize('data:image/jpeg;base64,fixture'))
        self.assertEqual(struct.unpack('>II', output[16:24]), (1024, 1024))

    def test_landmark_relay_receives_bounded_copies_of_both_images(self):
        source = Path(__file__).resolve().parent.parent / 'avatar' / 'orange.png'
        data_url = 'data:image/png;base64,' + base64.b64encode(source.read_bytes()).decode()
        with patch('identity.avatar.profile_avatar._post', return_value=LANDMARKS) as relay:
            self.assertEqual(inspect_photo((data_url, data_url), 'fixture'), LANDMARKS)
        parts = relay.call_args.args[1]['input'][0]['content']
        images = [part['image_url'] for part in parts if part['type'] == 'input_image']
        self.assertEqual(len(images), 2)
        for image in images:
            self.assertTrue(image.startswith('data:image/jpeg;base64,/9j/'))
            self.assertLess(len(image), len(data_url))

    def test_empty_and_transient_error_have_different_lifetimes(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            files = FileStore(root / 'state', root / 'cache', 'test-owner', None)
            build = Mock(side_effect=[ConnectionError('safe fixture'), None])
            with self.assertLogs(level='WARNING'), self.assertRaises(AvatarUnavailable):
                prepare_avatar(files, '123', build=build)
            self.assertEqual(list(files.work.iterdir()), [])
            with ThreadPoolExecutor() as executor:
                self.assertEqual(list(executor.map(
                    lambda _: prepare_avatar(files, '123', build=build), range(4))), [None] * 4)
            self.assertEqual(build.call_count, 2)
            self.assertEqual(len(list(files.work.iterdir())), 1)
            other = Mock(return_value=None)
            self.assertIsNone(prepare_avatar(files, '456', remember_empty=False, build=other))
            self.assertEqual(len(list(files.work.iterdir())), 1)

    def test_sse_requires_completion_and_rejects_bad_geometry(self):
        delta = b'data: {"type":"response.output_text.delta","delta":"{\\"suitable\\":true}"}\n\n'
        self.assertEqual(_sse_json(BytesIO(delta + b'data: {"type":"response.completed"}\n')), {'suitable': True})
        with self.assertRaises(ValueError):
            _sse_json(BytesIO(delta))
        self.assertIsNone(validate_landmarks({**LANDMARKS, 'mouth': LANDMARKS['leftEye']}))
        self.assertIsNone(validate_landmarks({**LANDMARKS, 'rightEye': [499, 120, -1, 250]}))
        self.assertEqual(validate_landmarks(LANDMARKS), LANDMARKS)
        hidden = {**LANDMARKS, 'leftEye': None, 'rightEye': None}
        self.assertEqual(validate_landmarks(hidden), hidden)
        self.assertIsNone(validate_landmarks({**hidden, 'rightEye': LANDMARKS['rightEye']}))
        self.assertIsNone(validate_landmarks({**hidden, 'mouth': None}))

    def test_eye_and_mouth_change_independently_on_neutral_non_orange_pixels(self):
        if subprocess.run(['/usr/bin/python3', '-B', '-c', 'import cv2, numpy'], capture_output=True).returncode:
            self.skipTest('Системный OpenCV рендерера отсутствует')
        program = """
import base64
from contextlib import nullcontext
import json
import math
from pathlib import Path
import shutil
import struct
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import wave

import cv2
import numpy as np
from files.video_note import render_video_notes
from identity.avatar.portrait_motion import Portrait
image = np.full((640, 640, 3), 206, np.uint8)
cv2.ellipse(image, (228, 202), (34, 25), 0, 0, 360, (32,32,32), -1)
cv2.ellipse(image, (411, 202), (34, 25), 0, 0, 360, (32,32,32), -1)
cv2.ellipse(image, (320, 400), (44, 20), 0, 0, 360, (23,23,23), -1)
portrait = Portrait(image, json.loads(sys.argv[1]))
quiet = portrait.frame(0, 1, 0)
talk = portrait.frame(.8, .78, 0)
blink = portrait.frame(0, 1, 1)
assert np.any(quiet[373:430, 250:390] != talk[373:430, 250:390])
assert np.array_equal(quiet[:260], talk[:260])
assert np.any(quiet[175:235, 175:280] != blink[175:235, 175:280])
assert np.array_equal(quiet[360:], blink[360:])
assert np.array_equal(quiet[:100], image[:100])
assert np.count_nonzero(blink[160:245, 228, 0] < 90) <= 3
assert np.count_nonzero(quiet[365:435, 320, 0] < 90) <= 4
assert np.count_nonzero(talk[365:435, 320, 0] < 90) > 24
hidden = {**json.loads(sys.argv[1]), 'leftEye': None, 'rightEye': None}
with_glasses = Portrait(image, hidden)
assert np.array_equal(with_glasses.frame(.8, .78, 1), with_glasses.frame(.8, .78, 0))
assert np.any(with_glasses.frame(0, 1, 0)[373:430] != with_glasses.frame(.8, .78, 0)[373:430])
wide_mouth = Portrait(image, {**hidden, 'mouth': [200, 425, 650, 665]})
assert np.array_equal(wide_mouth.frame(.8, .78, 1)[:272], image[:272])

with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    mp4 = root / 'portrait.mp4'
    png = cv2.imencode('.png', image)[1].tobytes()
    portrait_file = root / 'portrait.json'
    portrait_file.write_text(json.dumps({'avatar': {'png': base64.b64encode(png).decode(), 'landmarks': hidden}}))
    speech = root / 'speech.wav'
    with wave.open(str(speech), 'wb') as track:
        track.setparams((1, 2, 16000, 0, 'NONE', ''))
        track.writeframes(b''.join(struct.pack('<h', int(11000 * math.sin(i / 9) * math.sin(i / 8000) ** 2))
                                   for i in range(16000)))
    def publish_video(path, identity):
        shutil.copyfile(path, mp4)
        return {'artifactId': 'test-video'}

    files = SimpleNamespace(
        work=root, checked=lambda value: value, lock=lambda _: nullcontext(),
        materialize=lambda *_: nullcontext([{'localPath': str(speech)}]), resolve=publish_video)
    result = render_video_notes(files, {'artifactId': 'test-speech', 'mimeType': 'audio/wav'},
                                'protected-render', single=True, avatar=portrait_file)
    assert result == [{'artifactId': 'test-video'}]
    metadata = json.loads(subprocess.check_output(
        ['/usr/bin/ffprobe', '-v', 'error', '-show_entries', 'stream=codec_name,width,height', '-of', 'json', mp4]))
    assert metadata['streams'] == [{'codec_name': 'h264', 'width': 640, 'height': 640}, {'codec_name': 'aac'}]
    frame = subprocess.check_output(['/usr/bin/ffmpeg','-v','error','-i',mp4,'-frames:v','1',
                                     '-f','rawvideo','-pix_fmt','bgr24','pipe:1'])
    actual = np.frombuffer(frame, dtype=np.uint8).reshape(image.shape)
    assert np.mean(np.abs(actual.astype(np.int16) - image.astype(np.int16))) < 8
"""
        root = Path(__file__).resolve().parents[2]
        env = {**os.environ, 'PYTHONPATH': str(root), 'PYTHONSAFEPATH': '1', 'PYTHONNOUSERSITE': '1'}
        subprocess.run(['/usr/bin/python3', '-B', '-c', program, json.dumps(LANDMARKS)],
                       cwd='/tmp', env=env, check=True)


if __name__ == '__main__':
    unittest.main()
