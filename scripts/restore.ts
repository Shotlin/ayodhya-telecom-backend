// Puts a backup back.
//   npm run restore -- backups/<folder>                 into a NEW database ayodhya_restore, to check it
//   npm run restore -- backups/<folder> --live --yes    over the live database and files (stop the API first)
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { api, container, dataDir, intoVolume, run } from './docker.ts';

const [folder, ...flags] = process.argv.slice(2);
if (!folder) throw new Error('Say which backup: npm run restore -- backups/<folder>');
const dir = resolve(folder);
const live = flags.includes('--live');
if (live && !flags.includes('--yes')) throw new Error('This replaces everything there now. Add --yes if you mean it.');
if (live && (await api())) throw new Error('Stop the API first: docker compose stop api');

const manifest = JSON.parse(await readFile(join(dir, 'manifest.json'), 'utf8')) as { files: Record<string, { sha256: string }> };
for (const [name, want] of Object.entries(manifest.files)) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(join(dir, name)), hash);
  if (hash.digest('hex') !== want.sha256) throw new Error(`${name} is damaged: it does not match the manifest.`);
}

const database = live ? 'ayodhya' : 'ayodhya_restore';
const psql = (sql: string) => run('docker', ['exec', 'ayodhya-db', 'psql', '-U', 'ayodhya', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAc', sql]);
await psql(`drop database if exists ${database} with (force)`);
await psql(`create database ${database}`);
await run('docker', ['exec', '-i', 'ayodhya-db', 'pg_restore', '-U', 'ayodhya', '-d', database, '--no-owner', '--exit-on-error'], { from: join(dir, 'db.dump') });

const volume = live && (await container());
const into = volume ? 'the volume of ayodhya-api' : live ? await dataDir() : join(dir, 'restored');
if (volume) await intoVolume(join(dir, 'files.tar'));
else {
  await mkdir(into, { recursive: true });
  await run('tar', ['-xf', '-'], { cwd: into, from: join(dir, 'files.tar') });
}

const counts = await run('docker', ['exec', 'ayodhya-db', 'psql', '-U', 'ayodhya', '-d', database, '-tAc', "select 'orders ' || (select count(*) from orders) || ', shops ' || (select count(*) from shops) || ', files ' || (select count(*) from files) || ', journal lines ' || (select count(*) from journal_lines)"]);
console.log(`Restored into database ${database}; files in ${into}.`);
console.log(counts.trim());
if (volume) console.log('Start the API again: docker compose --profile app up -d api');
