// ABOUTME: Проверяет закрытый Unix-протокол и штатный процесс Poppler на вымышленных данных.
// ABOUTME: Не запускает Tesseract и не обращается к сети или рабочему Артефакту.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, lstat, rm } from 'node:fs/promises';
import { accessSync, constants } from 'node:fs';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import test from 'node:test';
import { mediaOperation, mediaStatus, parseRequest, parserCommand, readFrame, requestHeader } from '../dist/media-protocol.js';
import { mediaRequest, verifyMediaParser } from '../dist/media-client.js';

const maxFile = 65536, maxResult = 4096;
const cfg = { requestTimeoutMs: 3000, policy: { pdf: true, ocr: false } };

function pdf() {
  const content = 'BT /F1 12 Tf 72 720 Td (UNIX SOCKET PDF) Tj ET';
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Length ' + content.length + ' >>\nstream\n' + content + '\nendstream'];
  let output = '%PDF-1.4\n';
  const rows = objs.map((obj, i) => {
    const offset = output.length;
    output += (i + 1) + ' 0 obj\n' + obj + '\nendobj\n';
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  }).join('');
  return Buffer.from(output + 'xref\n0 6\n0000000000 65535 f \n' + rows +
    'trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + output.length + '\n%%EOF\n');
}

test('request parser admits exact fixed options and enforces the configured byte budgets', () => {
  const input = { operation: mediaOperation.pdfRaster, page: 2, maximum: maxFile, length: 10 };
  assert.deepEqual(parseRequest(requestHeader(input), maxFile, maxResult), input);
  assert.deepEqual(parserCommand(input.operation, input.page),
    ['/usr/bin/pdftoppm', '-f', '2', '-l', '2', '-gray', '-singlefile', '-']);
  for (const change of [{ operation: 99 }, { page: 0 }, { maximum: 0 }]) {
    assert.throws(() => parseRequest(requestHeader({ ...input, ...change }), maxFile, maxResult), { status: mediaStatus.invalid });
  }
  assert.throws(() => parseRequest(requestHeader({ ...input, length: maxFile + 1 }), maxFile, maxResult),
    { status: mediaStatus.limit });
  assert.throws(() => parseRequest(requestHeader({ ...input, operation: 1, page: 0 }), maxFile, maxResult),
    { status: mediaStatus.limit });
});

function toolsPresent() {
  try {
    accessSync('/usr/bin/pdftotext', constants.X_OK);
    accessSync('/usr/bin/pdftoppm', constants.X_OK);
    return true;
  } catch { return false; }
}

test('real CLI parser uses an owner socket, verifies Poppler and refuses malformed frames', { skip: !toolsPresent() }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'understanding-media-'));
  const path = join(directory, 'parse.sock');
  const worker = spawn(process.execPath, [new URL('../dist/media-worker.js', import.meta.url).pathname, path,
    String(maxFile), String(maxResult), String(cfg.requestTimeoutMs)], { stdio: ['ignore', 'ignore', 'inherit'] });
  const childClosed = once(worker, 'exit');
  t.after(async () => {
    worker.kill('SIGTERM');
    assert.deepEqual(await childClosed, [0, null]);
    await assert.rejects(lstat(path), { code: 'ENOENT' });
    await rm(directory, { recursive: true, force: true });
  });
  for (let attempt = 0; attempt < 120 && !(await lstat(path).catch(() => {})) && worker.exitCode === null; attempt++) await sleep(25);
  assert.equal((await lstat(path)).mode & 0o777, 0o660);
  const remote = { ...cfg, toolsSocketPath: path };
  await verifyMediaParser(remote);
  const output = await mediaRequest(remote, mediaOperation.pdfText, 0, pdf(), maxResult, AbortSignal.timeout(3000));
  assert.match(output.toString(), /UNIX SOCKET PDF/);

  async function wire(maximum, length, bytes, split = false) {
    const conn = createConnection({ path, allowHalfOpen: true });
    conn.setTimeout(3000, () => conn.destroy());
    try {
      const response = readFrame(conn, 5, header => header.readUInt32BE(1));
      conn.write(requestHeader({ operation: mediaOperation.pdfText, page: 0, maximum, length }));
      if (split) {
        let premature = false;
        void response.then(() => { premature = true; }, () => { premature = true; });
        await verifyMediaParser(remote);
        assert.equal(premature, false, 'the parser must wait for request EOF');
      }
      conn.end(bytes);
      const result = await response;
      assert.equal(result.body.length, 0);
      return result.header.readUInt8(0);
    } finally { conn.destroy(); }
  }
  assert.equal(await wire(maxResult, 1, Buffer.from('xy')), mediaStatus.invalid);
  assert.equal(await wire(maxResult, 5, Buffer.from('x')), mediaStatus.invalid);
  assert.equal(await wire(maxResult + 1, 2, Buffer.from('xy')), mediaStatus.limit);
  // A whole request can span several Unix socket reads, even from a single write.
  const fullInput = Buffer.alloc(maxFile);
  assert.equal(await wire(maxResult + 1, fullInput.length, fullInput, true), mediaStatus.limit);
  assert.equal(await wire(maxResult, fullInput.length - 1, fullInput), mediaStatus.invalid);
  assert.equal(await wire(maxResult, maxFile + 1, Buffer.from('x')), mediaStatus.limit);
  await assert.rejects(wire(maxResult, maxFile + 1, Buffer.alloc(maxFile + 1)), error =>
    error.code === 'ECONNRESET' || error.code === 'EPIPE' || error.status === mediaStatus.invalid);
  assert.match((await mediaRequest(remote, mediaOperation.pdfText, 0, pdf(), maxResult,
    AbortSignal.timeout(3000))).toString(), /UNIX SOCKET PDF/);
  await assert.rejects(mediaRequest(remote, mediaOperation.pdfText, 0, pdf(), 1, AbortSignal.timeout(3000)),
    /REPRESENTATION_TOO_LARGE/);
  await assert.rejects(mediaRequest({ ...remote, toolsSocketPath: join(directory, 'absent.sock') },
    mediaOperation.pdfText, 0, pdf(), maxResult, AbortSignal.timeout(3000)), /EXTRACTOR_UNAVAILABLE/);
});
