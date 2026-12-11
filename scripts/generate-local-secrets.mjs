// Fill placeholder secrets in .env with fresh random values (local dev only).
// Run: node scripts/generate-local-secrets.mjs
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const envPath = path.resolve(process.cwd(), '.env');
const SECRETS = ['KESTREL_ENCRYPTION_KEY', 'JWT_SECRET', 'CRON_SECRET', 'KESTREL_CRON_SECRET', 'GITHUB_APP_STATE_SECRET'];
const PLACEHOLDER = /^(replace-with|$)/i;

let text = await fs.readFile(envPath, 'utf8');
const filled = [];
for (const name of SECRETS) {
  const re = new RegExp(`^${name}=.*$`, 'm');
  const match = text.match(re);
  const current = match ? match[0].slice(name.length + 1).trim() : '';
  if (!match || PLACEHOLDER.test(current) || current.length < 32) {
    const value = crypto.randomBytes(32).toString('hex');
    text = match ? text.replace(re, `${name}=${value}`) : `${text}\n${name}=${value}\n`;
    filled.push(name);
  }
}
await fs.writeFile(envPath, text);
console.log(filled.length ? `Generated: ${filled.join(', ')}` : 'All secrets already set; nothing changed.');
