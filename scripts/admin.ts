// Makes or resets a team member's sign-in:  npm run admin -- <username> [owner|admin|approver|support] [--no-otp]
// The password is typed at the prompt (hidden), or taken from ADMIN_PASSWORD.
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { loadConfig } from '../src/config.ts';
import { makeDb, migrate } from '../src/db.ts';
import { hashPassword, newTotpSecret, sealJson } from '../src/lib/secure.ts';

async function askHidden(question: string): Promise<string> {
  process.stdout.write(question);
  const silent = new Writable({ write: (_chunk, _enc, done) => done() });
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true });
  const answer = await rl.question('');
  rl.close();
  process.stdout.write('\n');
  return answer;
}

const args = process.argv.slice(2);
const [username, role = 'admin'] = args.filter((a) => !a.startsWith('--'));
if (!username || !['owner', 'admin', 'approver', 'support'].includes(role)) {
  console.log('Use: npm run admin -- <username> [owner|admin|approver|support] [--no-otp]');
  process.exit(1);
}
const config = loadConfig();
if (config.production && args.includes('--no-otp')) {
  console.log('In production every team member needs the authenticator code.');
  process.exit(1);
}
const password = process.env.ADMIN_PASSWORD ?? (await askHidden('Password (12 letters or more): '));
if (password.length < 12) {
  console.log('The password needs at least 12 characters.');
  process.exit(1);
}
const db = makeDb(config.databaseUrl, 2);
await migrate(db);
const secret = args.includes('--no-otp') ? null : newTotpSecret();
await db.tx(async (tx) => {
  const a = await tx.one<{ id: number }>(
    `insert into admins (username, pass_hash, role, totp_secret_enc) values ($1,$2,$3,$4)
     on conflict (username) do update set pass_hash = excluded.pass_hash, role = excluded.role, totp_secret_enc = excluded.totp_secret_enc, failed = 0, locked_until = null, active = true returning id`,
    [username, await hashPassword(password), role, secret ? sealJson(config.dataKey, secret) : null],
  );
  await tx.q('delete from sessions where admin_id = $1', [a!.id]);
});
console.log(`${username} can now sign in as ${role}.`);
if (secret) console.log(`Add this to an authenticator app now, it is not shown again:\notpauth://totp/Ayodhya%20Telecom:${encodeURIComponent(username)}?secret=${secret}&issuer=Ayodhya%20Telecom`);
await db.close();
