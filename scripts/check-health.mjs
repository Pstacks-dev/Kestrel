// Probe whether configured credentials actually work. Prints presence/length only.
import 'dotenv/config';

async function probe(name, url, headers = {}) {
  const start = Date.now();
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    console.log(`${name}: HTTP ${res.status} (${Date.now() - start}ms)`);
    return res.status;
  } catch (e) {
    console.log(`${name}: unreachable (${e.message})`);
    return 0;
  }
}

const supabaseUrl = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '';
console.log(`SUPABASE_URL host: ${supabaseUrl ? new URL(supabaseUrl).host : '(unset)'} keyLen=${supabaseKey.length}`);
if (supabaseUrl && supabaseKey) {
  await probe('Supabase /rest/v1/', `${supabaseUrl}/rest/v1/`, { apikey: supabaseKey, Authorization: `Bearer ${supabaseKey}` });
} else {
  console.log('Supabase: not configured');
}

const dbUrl = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL || '';
console.log(`DB_URL set: ${dbUrl ? 'yes' : 'no'} placeholder: ${/\[PASSWORD\]|YOUR_/i.test(dbUrl)}`);
if (dbUrl && !/\[PASSWORD\]|YOUR_/i.test(dbUrl)) {
  try {
    const { default: pg } = await import('pg');
    const client = new pg.Client({ connectionString: dbUrl, connectionTimeoutMillis: 12000, ssl: { rejectUnauthorized: false } });
    await client.connect();
    const r = await client.query('select count(*)::int as n from information_schema.tables where table_schema = \'public\'');
    console.log(`Postgres: connected, public tables = ${r.rows[0].n}`);
    await client.end();
  } catch (e) {
    console.log(`Postgres: failed (${e.message})`);
  }
}

const vt = process.env.VERCEL_TOKEN || '';
console.log(`VERCEL_TOKEN len=${vt.length} PROJECT_ID set: ${Boolean(process.env.VERCEL_PROJECT_ID)} TEAM_ID set: ${Boolean(process.env.VERCEL_TEAM_ID || process.env.VERCEL_ORG_ID)}`);
if (vt) {
  await probe('Vercel /v2/user', 'https://api.vercel.com/v2/user', { Authorization: `Bearer ${vt}` });
} else {
  console.log('Vercel: token not configured');
}
