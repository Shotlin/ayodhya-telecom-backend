// Small helpers for the backup and restore scripts.
import { spawn } from 'node:child_process';
import { createReadStream, createWriteStream } from 'node:fs';
import { resolve } from 'node:path';

/** Runs a program without a shell, with its input or output in a file. */
export function run(cmd: string, args: string[], io: { from?: string; to?: string; cwd?: string } = {}): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(cmd, args, { cwd: io.cwd, stdio: [io.from ? 'pipe' : 'ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    let errors = '';
    const written = io.to ? new Promise((ok, no) => child.stdout!.pipe(createWriteStream(io.to!)).on('finish', () => ok(0)).on('error', no)) : Promise.resolve();
    if (!io.to) child.stdout!.on('data', (d) => (out += d));
    child.stderr!.on('data', (d) => (errors = (errors + d).slice(-4000)));
    if (io.from) {
      // A program that stops early closes its input; its exit code and message say why.
      child.stdin!.on('error', () => {});
      createReadStream(io.from).pipe(child.stdin!);
    }
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? written.then(() => done(out), fail) : fail(new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed: ${errors.trim()}`))));
  });
}

const named = async (all: string[]) => (await run('docker', ['ps', ...all, '--filter', 'name=^ayodhya-api$', '--format', '{{.Names}}'])).trim() === 'ayodhya-api';
/** Is the API running in its container? */
export const api = () => named([]);
/** Has the API a container, running or not? Then the uploaded files live in its volume. */
export const container = () => named(['-a']);
/** Unpacks a files.tar into the volume, owned by the user the server runs as. */
export const intoVolume = (tar: string, dir = '/data') =>
  run('docker', ['compose', '--profile', 'app', 'run', '--rm', '--no-deps', '-T', '-u', 'root', '--cap-add', 'CHOWN', '--cap-add', 'DAC_OVERRIDE', '--name', 'ayodhya-filerestore', 'api',
    'sh', '-c', `mkdir -p ${dir} && tar -xf - -C ${dir} && chown -R node:node ${dir}`], { from: tar });
export const dataDir = async () => resolve(process.env.DATA_DIR || 'data');
