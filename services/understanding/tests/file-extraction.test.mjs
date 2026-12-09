// ABOUTME: Проверяет настоящий Poppler, Tesseract и WebP на синтетических файлах.
// ABOUTME: Не подключается к Артефактам, NATS или внешней модели.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { join } from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import test from 'node:test';
import { admit, sha } from '../dist/contract.js';
import { extractFile } from '../dist/extraction.js';
import { representDocument } from '../dist/worker.js';
import { artifactId, envelope } from './fixture.mjs';

const fixtureRoot = process.env.UNDERSTANDING_TEST_OCR_ROOT;
const toolsSocketPath = process.env.UNDERSTANDING_TEST_MEDIA_SOCKET;
const cfg = { requestTimeoutMs: 7000, maxFileBytes: 8 * 1024 * 1024, maxResultBytes: 65536, toolsSocketPath };
const policy = { pdf: true, ocr: true };
const text = 'VISIBLE SCANNED PAGE';

function image(codec, format, words = text) {
  return childProcess.execFileSync('/usr/bin/ffmpeg', ['-v', 'error', '-filter_threads', '1', '-threads', '1',
    '-f', 'lavfi', '-i', 'color=c=white:s=840x240',
    ...(words ? ['-vf', 'drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf:text=' + words + ':fontsize=52:fontcolor=black:x=65:y=75'] : []),
    '-frames:v', '1', '-c:v', codec, '-threads', '1', '-f', format, 'pipe:1']);
}
function stream(data, dictionary = '') {
  const bytes = Buffer.from(data);
  return Buffer.concat([Buffer.from('<< ' + dictionary + ' /Length ' + bytes.length + ' >>\nstream\n'), bytes,
    Buffer.from('\nendstream')]);
}
function pdf(objects) {
  const parts = [Buffer.from('%PDF-1.4\n')];
  const offsets = [];
  let offset = parts[0].length;
  for (const [i, obj] of objects.entries()) {
    offsets.push(offset);
    const object = Buffer.concat([Buffer.from((i + 1) + ' 0 obj\n'), Buffer.from(obj), Buffer.from('\nendobj\n')]);
    parts.push(object);
    offset += object.length;
  }
  const rows = offsets.map(n => String(n).padStart(10, '0') + ' 00000 n \n').join('');
  parts.push(Buffer.from('xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' + rows +
    'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + offset + '\n%%EOF\n'));
  return Buffer.concat(parts);
}
const scan = () => stream(image('mjpeg', 'image2pipe'),
  '/Type /XObject /Subtype /Image /Width 840 /Height 240 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode');

function scannedPdf() {
  return pdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 120] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>',
    scan(), stream('q 420 0 0 120 0 0 cm /Im0 Do Q'),
  ]);
}
function mixedPdf() {
  return pdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R 8 0 R] /Count 3 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 120] /Resources << /Font << /F1 9 0 R >> >> /Contents 4 0 R >>',
    stream('BT /F1 24 Tf 25 60 Td (NATIVE FIRST PAGE) Tj ET'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 120] /Resources << /XObject << /Im0 6 0 R >> >> /Contents 7 0 R >>',
    scan(), stream('q 420 0 0 120 0 0 cm /Im0 Do Q'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 120] >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]);
}

function standaloneOcr(t) {
  if (!fixtureRoot || toolsSocketPath) return;
  const original = childProcess.spawn;
  t.mock.method(childProcess, 'spawn', (name, args, options) => {
    const tesseract = '/usr/bin/tesseract';
    if (name !== '/usr/bin/bwrap' || !args.includes(tesseract)) return original(name, args, options);
    const separator = args.indexOf('--');
    const languages = '/usr/share/tesseract-ocr/5/tessdata';
    return original(name, [...args.slice(0, separator),
      '--ro-bind', join(fixtureRoot, tesseract), '/tmp/tesseract',
      '--ro-bind', join(fixtureRoot, languages), languages, '--', '/tmp/tesseract', ...args.slice(separator + 2)], options);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
}
function extract(t, bytes, mimeType, options = policy) {
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
  const artifact = { id: artifactId, digest: sha(bytes), bytes: bytes.length, mimeType,
    url: 'http://artifacts.test/files/' + artifactId };
  return extractFile(cfg, options, artifact, AbortSignal.timeout(cfg.requestTimeoutMs));
}

test('PDF preserves page order across native text, a scanned page and a blank page', async t => {
  standaloneOcr(t);
  const result = await extract(t, mixedPdf(), 'application/pdf');
  assert.equal(result.kind, 'ocr');
  assert.equal(result.handler, 'poppler+tesseract/rus+eng-v1');
  assert.deepEqual(result.text.split('\f').map(page => page.trim()), ['NATIVE FIRST PAGE', text, '', '']);
});
test('a scanned PDF requires real OCR and retains the immutable source digest', async t => {
  standaloneOcr(t);
  const bytes = scannedPdf();
  const result = await extract(t, bytes, 'application/pdf');
  assert.match(result.text, /VISIBLE SCANNED PAGE/);
  assert.equal(result.sha256, sha(bytes));
});
test('OCR disabled gives a visible failure for a scanned or mixed PDF', async t => {
  const imageOnly = extract(t, scannedPdf(), 'application/pdf', { pdf: true, ocr: false });
  await assert.rejects(imageOnly, /PDF_OCR_REQUIRED/);
  t.mock.restoreAll();
  await assert.rejects(extract(t, mixedPdf(), 'application/pdf', { pdf: true, ocr: false }), /PDF_OCR_REQUIRED/);
});
test('Tesseract actually reads a static WebP', async t => {
  standaloneOcr(t);
  const imageBytes = image('libwebp', 'webp');
  const result = await extract(t, imageBytes, 'image/webp');
  assert.equal(result.kind, 'ocr');
  assert.match(result.text, /VISIBLE SCANNED PAGE/);
  assert.equal(result.sha256, sha(imageBytes));
});
test('animated WebP stays unsupported before OCR', async t => {
  const bytes = childProcess.execFileSync('/usr/bin/ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
    'testsrc2=size=160x80:rate=2:duration=1', '-frames:v', '2', '-c:v', 'libwebp_anim', '-f', 'webp', 'pipe:1']);
  assert.ok(bytes.includes('ANIM'));
  await assert.rejects(extract(t, bytes, 'image/webp'), /ARTIFACT_FORMAT_UNSUPPORTED/);
});
test('video reports the absent audio artifact input without downloading bytes', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => { throw Error('must not download'); });
  const video = { id: artifactId, digest: 'a'.repeat(64), bytes: 20, mimeType: 'video/mp4', url: 'http://artifacts.test/files/' + artifactId };
  await assert.rejects(extractFile(cfg, policy, video, new AbortController().signal), /VIDEO_TRANSCRIPTION_UNAVAILABLE/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('guest with vision enabled uses local WebP OCR and blank images never become ready', async t => {
  standaloneOcr(t);
  const input = admit(envelope({ role: 'guest', media: true, mimeType: 'image/webp' }));
  const item = input.attachments[0];
  const noExternalRequest = () => assert.fail('guest image must not reach external vision');
  const visible = image('libwebp', 'webp');
  const blank = image('libwebp', 'webp', '');
  let bytes = visible;
  t.mock.method(globalThis, 'fetch', async () => new Response(bytes));
  const prepare = () => representDocument(cfg, { ...policy, vision: true }, input, item, {
    id: artifactId, mimeType: item.mimeType, digest: sha(bytes), bytes: bytes.length,
    url: 'http://artifacts.test/files/' + artifactId,
  }, noExternalRequest, AbortSignal.timeout(cfg.requestTimeoutMs));
  assert.match((await prepare()).text, /VISIBLE SCANNED PAGE/);
  bytes = blank;
  await assert.rejects(prepare(), /NO_READABLE_TEXT/);
});
