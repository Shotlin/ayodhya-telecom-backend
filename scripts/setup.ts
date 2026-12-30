// Writes a local .env with fresh random secrets. It never prints them and never overwrites.
import { existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const file = fileURLToPath(new URL('../.env', import.meta.url));
if (existsSync(file)) {
  console.log('.env is already there, nothing changed.');
  process.exit(0);
}
const db = randomBytes(18).toString('hex');
const lines = [
  'NODE_ENV=development',
  'HOST=127.0.0.1',
  'PORT=8300',
  `DB_PASSWORD=${db}`,
  `DATABASE_URL=postgres://ayodhya:${db}@127.0.0.1:5470/ayodhya`,
  `DATA_KEY=${randomBytes(32).toString('base64')}`,
  `OTP_SECRET=${randomBytes(32).toString('base64')}`,
  'SMS_PROVIDER=console',
  'PAYMENT_PROVIDER=razorpay',
  'OCR_PROVIDER=tesseract',
];
writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 });
console.log('Wrote .env with new secrets. Keep it private and back up DATA_KEY: without it, stored private data cannot be read.');
