// A copy of everything that cannot be made again: the database and the uploaded files.
//   npm run backup                 → backups/<date-time>/ (db.dump, files.tar, manifest.json)
// Photos and saved keys inside are still encrypted: keep .env (or its DATA_KEY) somewhere else, or they are lost.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { container, dataDir, run } from './docker.ts';

const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const root = resolve('backups');
const dir = join(root, stamp);
await mkdir(dir, { recursive: true });
try {
  await run('docker', ['exec', 'ayodhya-db', 'pg_dump', '-U', 'ayodhya', '-d', 'ayodhya', '-Fc', '--no-owner'], { to: join(dir, 'db.dump') });
  // Files live in the container's volume when the API runs in Docker (also while it is stopped), else in the data folder.
  if (await container()) await run('docker', ['cp', 'ayodhya-api:/data/files', '-'], { to: join(dir, 'files.tar') });
  // Run inside the folder: some tars read "C:" in a path as another computer.
  else await run('tar', ['-cf', '-', 'files'], { cwd: await dataDir(), to: join(dir, 'files.tar') });
  const manifest: Record<string, { bytes: number; sha256: string }> = {};
  for (const name of ['db.dump', 'files.tar']) {
    const hash = createHash('sha256');
    await pipeline(createReadStream(join(dir, name)), hash);
    manifest[name] = { bytes: (await stat(join(dir, name))).size, sha256: hash.digest('hex') };
  }
  await writeFile(join(dir, 'manifest.json'), JSON.stringify({ at: new Date().toISOString(), files: manifest }, null, 2));
} catch (e) {
  await rm(dir, { recursive: true, force: true });
  throw e;
}
// Keep the newest ones only.
const keep = Number(process.env.BACKUP_KEEP) || 14;
for (const old of (await readdir(root)).filter((n) => /^\d{4}-/.test(n)).sort().slice(0, -keep)) await rm(join(root, old), { recursive: true, force: true });
console.log(`Saved to ${dir}`);
