// One-shot provisioning for a fresh Supabase project + Vercel deploy.
//
// Inputs (env vars, never hardcoded):
//   SUPABASE_ACCESS_TOKEN     personal access token from supabase.com/dashboard
//   SUPABASE_ORG_ID           org slug/id to create the project under (optional;
//                             defaults to the first org on the account)
//   SUPABASE_DB_PASSWORD      database password for the new project (optional;
//                             generated if absent and printed exactly once)
//   SUPABASE_PROJECT_REGION   e.g. us-east-1 (optional, default us-east-1)
//   VERCEL_TOKEN              API token (optional; enables the Vercel API path
//                             and the VERCEL_PROJECT_ID used by the sandbox)
//
// What it does:
//   1. Creates the Supabase project (or reuses SUPABASE_PROJECT_REF if set).
//   2. Waits until it is ACTIVE_HEALTHY.
//   3. Writes SUPABASE_URL / ANON / SERVICE_ROLE / DB_URL into .env.
//   4. Runs `npm run migrate` against the new database (all 43 migrations).
//   5. Prints the exact `vercel env add` commands for every production var.
//
// Usage:  node scripts/provision-fresh-env.mjs
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const API = 'https://api.supabase.com/v1';
const token = process.env.SUPABASE_ACCESS_TOKEN;
if (!token) {
  console.error('SUPABASE_ACCESS_TOKEN is required (supabase.com/dashboard → Account → Access Tokens).');
  process.exit(1);
}

async function api(p, { method = 'GET', body } = {}) {
  const res = await fetch(`${API}${p}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) throw new Error(`${method} ${p} → ${res.status}: ${data?.message || data?.error || text.slice(0, 200)}`);
  return data;
}

async function setEnvFile(updates) {
  const envPath = path.resolve(process.cwd(), '.env');
  let text = '';
  try { text = await fs.readFile(envPath, 'utf8'); } catch { text = ''; }
  for (const [name, value] of Object.entries(updates)) {
    const re = new RegExp(`^${name}=.*$`, 'm');
    if (re.test(text)) text = text.replace(re, `${name}=${value}`);
    else text += `\n${name}=${value}\n`;
  }
  await fs.writeFile(envPath, text);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- 1. Resolve org + project ---
let projectRef = process.env.SUPABASE_PROJECT_REF || '';
let dbPassword = process.env.SUPABASE_DB_PASSWORD || '';
let createdHere = false;
if (!projectRef) {
  let orgId = process.env.SUPABASE_ORG_ID || '';
  if (!orgId) {
    const orgs = await api('/organizations');
    if (!Array.isArray(orgs) || !orgs.length) throw new Error('No Supabase organizations found on this account.');
    orgId = orgs[0].id;
    console.log(`Using first organization: ${orgs[0].name || orgId}`);
  }
  if (!dbPassword) {
    dbPassword = crypto.randomBytes(24).toString('base64url');
    console.log('Generated database password (also written to .env as SUPABASE_DB_URL):');
    console.log(`  ${dbPassword}`);
  }
  const created = await api('/projects', {
    method: 'POST',
    body: {
      organization_id: orgId,
      name: 'kestrel',
      region: process.env.SUPABASE_PROJECT_REGION || 'us-east-1',
      db_pass: dbPassword,
    },
  });
  projectRef = created.id || created.ref;
  createdHere = true;
  console.log(`Created Supabase project: ${projectRef}`);
} else {
  console.log(`Reusing existing project: ${projectRef}`);
  if (!dbPassword) console.warn('SUPABASE_DB_PASSWORD not set — assuming it matches the existing project password.');
}

// --- 2. Wait for ACTIVE_HEALTHY ---
for (let i = 0; i < 60; i += 1) {
  const p = await api(`/projects/${projectRef}`);
  const status = p.status || 'UNKNOWN';
  console.log(`  status: ${status}`);
  if (status === 'ACTIVE_HEALTHY') break;
  if (i === 59) throw new Error(`Project did not become healthy (last status ${status}).`);
  await sleep(15000);
}

// --- 3. Fetch keys + connection strings ---
const keys = await api(`/projects/${projectRef}/api-keys`);
const pick = (arr, names) => arr.find((k) => names.includes(k.name))?.api_key || '';
const anon = pick(keys, ['anon', 'publishable']);
const serviceRole = pick(keys, ['service_role', 'secret']);
if (!anon || !serviceRole) throw new Error('Could not read anon/service_role keys from the Management API.');

const pooler = await api(`/projects/${projectRef}/config/database/pooler`).catch(() => null);
let dbUrl = '';
if (Array.isArray(pooler)) {
  const entry = pooler.find((c) => String(c.pool_mode || '').includes('transaction')) || pooler[0];
  const host = entry?.host || '';
  const user = entry?.database_user || `postgres.${projectRef}`;
  if (host && dbPassword) dbUrl = `postgresql://${user}:${encodeURIComponent(dbPassword)}@${host}:6543/postgres`;
}
if (!dbUrl && dbPassword) {
  dbUrl = `postgresql://postgres.${projectRef}:${encodeURIComponent(dbPassword)}@aws-0-${process.env.SUPABASE_PROJECT_REGION || 'us-east-1'}.pooler.supabase.com:6543/postgres`;
}

const supabaseUrl = `https://${projectRef}.supabase.co`;
await setEnvFile({
  SUPABASE_URL: supabaseUrl,
  SUPABASE_ANON_KEY: anon,
  SUPABASE_SERVICE_ROLE_KEY: serviceRole,
  VITE_SUPABASE_URL: supabaseUrl,
  VITE_SUPABASE_ANON_KEY: anon,
  ...(dbUrl ? { SUPABASE_DB_URL: dbUrl } : {}),
});
console.log('Wrote Supabase values to .env');
if (!dbUrl) console.warn('Could not derive the pooler URL — set SUPABASE_DB_URL manually from Dashboard → Connect.');

// --- 4. Migrate ---
if (dbUrl) {
  console.log('Running migrations…');
  const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'migrate'], { stdio: 'inherit' });
  if (r.status !== 0) throw new Error('Migration failed — see output above.');
} else if (createdHere) {
  console.warn('Skipping migrations until SUPABASE_DB_URL is set; then run: npm run migrate');
}

// --- 5. Next steps ---
console.log(`
Provisioning complete for project ${projectRef}.

Next (Vercel):
  1. vercel login        (interactive — opens your browser once)
  2. vercel link         (creates/links the Vercel project, writes .vercel/)
  3. Point Vercel env vars at the same values now in .env:
       vercel env add SUPABASE_URL production
       vercel env add SUPABASE_ANON_KEY production
       vercel env add SUPABASE_SERVICE_ROLE_KEY production
       vercel env add SUPABASE_DB_URL production
       vercel env add KESTREL_ENCRYPTION_KEY production
       vercel env add JWT_SECRET production
       vercel env add CRON_SECRET production
       vercel env add KESTREL_CRON_SECRET production
       vercel env add GITHUB_APP_STATE_SECRET production
       vercel env add NODE_ENV production
       vercel env add KESTREL_EXECUTION_MODE production   (value: sandbox)
       vercel env add VITE_SUPABASE_URL production
       vercel env add VITE_SUPABASE_ANON_KEY production
     (Sandbox also needs VERCEL_PROJECT_ID / VERCEL_TEAM_ID / VERCEL_TOKEN —
      VERCEL_PROJECT_ID comes from .vercel/project.json after linking.)
  4. vercel --prod
`);
