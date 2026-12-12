import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pool } from '../server/lib/db.mjs';

// Migrations do DDL, so prefer the direct (non-pooled) endpoint when provided:
// transaction-mode poolers (e.g. Neon -pooler hosts) restrict some session
// features, while the app itself keeps using the pooled DATABASE_URL.
if (process.env.DIRECT_URL && (process.env.KESTREL_DATABASE || '').toLowerCase() !== 'pglite') {
  process.env.SUPABASE_DB_URL = '';
  process.env.DATABASE_URL = process.env.DIRECT_URL;
  console.log('Using DIRECT_URL for migrations.');
}

const c = await pool.connect();
try {
  await c.query(
    'create table if not exists public.kestrel_schema_migrations(name text primary key, applied_at timestamptz not null default now())',
  );
  await c.query('alter table public.kestrel_schema_migrations enable row level security');

  // Several migrations grant to Supabase's built-in roles. On plain Postgres
  // (Neon, embedded PGlite, Docker, native) those roles do not exist yet, so
  // create them up front; on Supabase they already exist and this is a no-op.
  // (Migration 045 does the same for any runner that bypasses this script.)
  for (const role of ['anon', 'authenticated', 'service_role']) {
    await c.query(
      `do $$ begin if not exists (select 1 from pg_roles where rolname = '${role}') then create role ${role} nologin; end if; end $$`,
    );
  }

  const dir = path.resolve('db/migrations');
  const files = (await fs.readdir(dir)).filter((x) => x.endsWith('.sql')).sort();
  for (const f of files) {
    const seen = await c.query('select 1 from public.kestrel_schema_migrations where name=$1', [f]);
    if (seen.rowCount) {
      console.log(`Skipping ${f} (already applied)`);
      continue;
    }
    console.log(`Applying ${f}`);
    await c.query('begin');
    try {
      await c.query(await fs.readFile(path.join(dir, f), 'utf8'));
      await c.query('insert into public.kestrel_schema_migrations(name) values($1)', [f]);
      await c.query('commit');
    } catch (e) {
      await c.query('rollback');
      throw e;
    }
  }
  console.log('Migrations applied.');
} finally {
  c.release();
  await pool.end();
}
