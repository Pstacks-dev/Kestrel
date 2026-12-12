// One-shot helper: copy the Neon connection string from a private drop file
// (.neon-url.txt in the repo root — create it with just the URL, nothing else)
// into .env as DATABASE_URL, and flip the backend to the pg driver.
// The drop file and .env are both git-ignored; delete the drop file after.
import fs from 'node:fs';

const dropPath = '.neon-url.txt';
if (!fs.existsSync(dropPath)) {
  console.error(`Missing ${dropPath}. Create it containing only your Neon connection string.`);
  process.exit(1);
}
const url = fs.readFileSync(dropPath, 'utf8').trim();
if (!/^postgres(ql)?:\/\//.test(url)) {
  console.error('Drop file does not look like a Postgres connection string.');
  process.exit(1);
}

let env = fs.readFileSync('.env', 'utf8').replace(/\r\n/g, '\n');
if (/^KESTREL_DATABASE=/m.test(env)) env = env.replace(/^KESTREL_DATABASE=.*$/m, 'KESTREL_DATABASE=pg');
else env += '\nKESTREL_DATABASE=pg\n';
// Neon URLs require TLS (sslmode=require); a leftover DB_SSL=disable from a
// previous local/Supabase config would silently bypass it in node-postgres.
env = env.replace(/^DB_SSL=disable$/m, 'DB_SSL=require');
env = env.replace(/^# SUPABASE_DB_URL disabled[^\n]*\n/m, '');
env = env.replace(/^DATABASE_URL=.*$/m, '');
env = env.replace(/\n{3,}/g, '\n\n').replace(/\n?$/, '\n');
env += `DATABASE_URL=${url}\n`;
fs.writeFileSync('.env', env);
console.log('Wrote DATABASE_URL to .env (length only checked) and set KESTREL_DATABASE=pg.');
console.log('Safe to delete the drop file now.');
