// Reading words from a photo, behind one small interface. No OCR module was found in the Fullmart
// repository or beside this project, so this uses Tesseract on the server (nothing leaves the machine)
// and can be pointed at any other reader with OCR_PROVIDER=http.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { Config } from '../config.ts';
import { bad, Fail } from '../lib/http.ts';

export type Ocr = { name: string; read(image: Buffer): Promise<{ text: string; confidence: number }>; close?(): Promise<void> };

const off = () => new Fail(503, 'Reading photos is not set up on the server. Type the details instead.');

export function makeOcr(c: Config, log: (s: string) => void): Ocr {
  if (c.ocr === 'http') {
    return {
      name: 'http',
      async read(image) {
        const r = await fetch(c.ocrUrl, { method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: new Uint8Array(image), signal: AbortSignal.timeout(30_000) });
        if (!r.ok) throw new Fail(503, 'The photo could not be read just now.');
        const b = (await r.json()) as { text?: unknown; confidence?: unknown };
        return { text: String(b.text ?? '').slice(0, 20_000), confidence: Number(b.confidence) || 0 };
      },
    };
  }
  if (c.ocr === 'none') return { name: 'none', async read() { throw off(); } };

  // One reader and one photo at a time: it is heavy on memory.
  let worker: Promise<any> | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let waiting = 0;
  const start = async () => {
    const require = createRequire(import.meta.url);
    const { createWorker } = require('tesseract.js');
    // The English data comes with the package, so nothing is downloaded while running.
    const lang = join(dirname(require.resolve('@tesseract.js-data/eng/package.json')), '4.0.0_best_int');
    // Without a handler the library throws a damaged photo's error where nothing can catch it, which
    // would stop the whole server. The read() that asked still gets the rejection.
    return createWorker('eng', 1, { langPath: lang, cacheMethod: 'none', gzip: true, errorHandler: () => {} });
  };
  return {
    name: 'tesseract',
    async read(image) {
      if (waiting >= 4) throw new Fail(429, 'The reader is busy. Try again in a moment.');
      waiting++;
      const job = queue.then(async () => {
        try {
          worker ??= start();
          const w = await worker;
          const { data } = await w.recognize(image);
          return { text: String(data.text).slice(0, 20_000), confidence: Math.round(data.confidence) };
        } catch (e) {
          // A fresh reader for the next photo; the old one is shut so it does not keep its memory.
          const old = worker;
          worker = undefined;
          void old?.then((w) => w.terminate()).catch(() => {});
          log(`[ocr] ${String((e as Error)?.message ?? e)}`);
          throw bad('That photo could not be read. Take it again, or type the details.');
        }
      });
      queue = job.catch(() => {});
      try {
        return await job;
      } finally {
        waiting--;
      }
    },
    async close() {
      if (worker) await (await worker.catch(() => undefined))?.terminate();
      worker = undefined;
    },
  };
}
