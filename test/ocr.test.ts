// The photo reader itself. A damaged photo must be an ordinary refusal, never the end of the server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { makeOcr } from '../src/ocr/engine.ts';
import type { Config } from '../src/config.ts';

/** A small white picture; `filter` 0 is a proper one, anything above 4 is broken. */
function png(filter: number) {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([length, body, sum]);
  };
  const [w, h] = [200, 60];
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8;
  const rows = Buffer.alloc((w + 1) * h, 255);
  for (let y = 0; y < h; y++) rows[y * (w + 1)] = filter;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

test('a damaged photo is refused and the reader goes on working', async (t) => {
  try {
    await import('tesseract.js');
  } catch {
    return t.skip('the reader is not installed');
  }
  const ocr = makeOcr({ ocr: 'tesseract' } as Config, () => {});
  try {
    await assert.rejects(ocr.read(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])), { status: 400 });
    await assert.rejects(ocr.read(png(255)), { status: 400 });
    assert.equal(typeof (await ocr.read(png(0))).text, 'string');
    // Errors thrown "later" by a library would arrive after the call: give them time to.
    await new Promise((done) => setTimeout(done, 300));
  } finally {
    await ocr.close!();
  }
});
