import pg from 'pg';
import { getPglitePool } from './pglite-db.mjs';
const { Pool } = pg;

/**
 * Database selection — Kestrel talks to Postgres either way:
 *
 *   KESTREL_DATABASE=pglite   Embedded Postgres (PGlite) on local disk.
 *                             Default outside production; no server needed.
 *   KESTREL_DATABASE=pg       Real Postgres via SUPABASE_DB_URL / DATABASE_URL
 *                             (Supabase, Docker Postgres, native Postgres…).
 *                             Default in production.
 *
 * Both backends expose the same query/connect/end surface, and every caller
 * (control plane, routes, migrations) goes through this module, so switching
 * backends is an env-var change — no code changes required.
 */
export function resolveDatabaseBackend(env = process.env) {
  const explicit = (env.KESTREL_DATABASE || '').trim().toLowerCase();
  if (explicit === 'pglite') return 'pglite';
  if (explicit === 'pg') return 'pg';
  if (explicit) {
    throw new Error(`KESTREL_DATABASE must be "pglite" or "pg" (currently "${explicit}")`);
  }
  if (env.SUPABASE_DB_URL || env.DATABASE_URL) return 'pg';
  return env.NODE_ENV === 'production' ? 'pg' : 'pglite';
}

let poolInstance = null;

function createPgPool() {
  const connectionString = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error(
      'No database configured. Set SUPABASE_DB_URL/DATABASE_URL for a Postgres ' +
        'server, or use the embedded local database (KESTREL_DATABASE=pglite).',
    );
  }

  // Supply the CA PEM through SUPABASE_DB_SSL_CA to verify the server.
  // The fallback keeps TLS encryption enabled but skips certificate validation;
  // use it only while a pooler certificate chain cannot be verified.
  const sslCa = process.env.SUPABASE_DB_SSL_CA?.replace(/\\n/g, '\n');
  const ssl =
    process.env.DB_SSL === 'disable'
      ? false
      : {
          rejectUnauthorized: sslCa ? true : process.env.DB_SSL_REJECT_UNAUTHORIZED !== 'false',
          ...(sslCa ? { ca: sslCa } : {}),
        };

  const pgPool = new Pool({
    connectionString,
    max: Number(process.env.DB_POOL_MAX || (process.env.VERCEL ? 1 : 5)),
    // Serverless Postgres (Neon/Supabase poolers) can take a few seconds to
    // wake a cold compute or open a fresh tunnel; 10s was too tight and the
    // background pollers timed out. Keep idle clients a bit longer too.
    idleTimeoutMillis: Number(process.env.DB_IDLE_TIMEOUT_MS || 30000),
    connectionTimeoutMillis: Number(process.env.DB_CONNECTION_TIMEOUT_MS || 30000),
    keepAlive: true,
    ssl,
  });

  pgPool.on('error', (err) => console.error('Unexpected PostgreSQL pool error', err));
  return pgPool;
}

export function getPool() {
  if (poolInstance) return poolInstance;
  poolInstance = resolveDatabaseBackend() === 'pglite' ? getPglitePool() : createPgPool();
  return poolInstance;
}

// Proxied pool export so calls to pool.query or pool.connect initialize lazily
export const pool = new Proxy({}, {
  get(_target, prop) {
    const p = getPool();
    const val = p[prop];
    return typeof val === 'function' ? val.bind(p) : val;
  }
});

export async function query(text, params) {
  return getPool().query(text, params);
}

export async function transaction(fn) {
  const c = await getPool().connect();
  try {
    await c.query('begin');
    const result = await fn(c);
    await c.query('commit');
    return result;
  } catch (e) {
    await c.query('rollback');
    throw e;
  } finally {
    c.release();
  }
}
