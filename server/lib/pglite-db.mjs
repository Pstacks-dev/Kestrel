// Local embedded PostgreSQL backed by PGlite (real Postgres compiled to WASM).
//
// This gives Kestrel a database that runs entirely on your machine with no
// server to install, no Docker image to pull, and no cloud account: the
// cluster lives in a folder on disk (default ./.kestrel-data/pglite) that you
// can inspect, back up, move, or delete to reset. Manipulate it with
// `npm run db:shell` (interactive SQL) or any tool that speaks to the app.
//
// PGlite is single-connection by design, so this adapter faithfully emulates
// the small `pg` Pool surface the control plane uses (query / connect / end)
// and serializes statements through one promise chain. Transactions hold the
// chain for their whole duration, which matches how the app already uses
// `transaction()` (begin → work → commit/rollback on one client).
//
// The package is imported lazily so production deployments that use a real
// Postgres (SUPABASE_DB_URL / DATABASE_URL) never load the WASM build.

import path from 'node:path';
import { mkdir } from 'node:fs/promises';

let clientPromise = null;

async function loadClient() {
  const { PGlite } = await import('@electric-sql/pglite');
  const dataDir = process.env.KESTREL_PGLITE_DIR
    ? path.resolve(process.env.KESTREL_PGLITE_DIR)
    : path.resolve(process.cwd(), '.kestrel-data', 'pglite');
  await mkdir(dataDir, { recursive: true });
  return new PGlite(dataDir);
}

/** Lazily create (once) and return the shared PGlite instance. */
export function getPglite() {
  if (!clientPromise) clientPromise = loadClient();
  return clientPromise;
}

// One queue serializing every statement. PGlite itself is single-connection,
// so concurrent interleaving would corrupt explicit transaction blocks.
let queue = Promise.resolve();
function enqueue(fn) {
  const run = queue.then(fn, fn);
  // Keep the chain alive after failures without swallowing the caller's error.
  queue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function toResult(res) {
  const rows = res.rows ?? [];
  return {
    rows,
    // node-postgres reports rowCount as rows returned for SELECT and rows
    // affected for DML. PGlite only sets affectedRows for DML, so fall back
    // to the returned row count — callers (e.g. the migration runner's
    // "already applied" check) depend on SELECT rowCount being truthful.
    rowCount: res.affectedRows ?? rows.length ?? 0,
    fields: res.fields ?? [],
    command: res.command ?? '',
    oid: 0,
  };
}

async function runQuery(client, text, params) {
  const hasParams = Array.isArray(params) && params.length > 0;
  if (hasParams) {
    const res = await client.query(text, params);
    return toResult(res);
  }
  // The real pg driver sends parameter-less SQL via the simple query
  // protocol, which allows multiple statements in one call (the migration
  // runner relies on this: it submits whole .sql files). PGlite's query()
  // uses the extended protocol and rejects multi-statement input with
  // "cannot insert multiple commands into a prepared statement", so route
  // parameter-less multi-statement SQL through exec() as ONE script — the
  // simple protocol then handles transaction boundaries (begin/commit/
  // rollback around it) exactly like node-postgres. exec() returns no rows,
  // so if the final statement is row-returning we exec everything before it
  // as one script and run the last statement through query() for its rows.
  const stmts = splitStatements(text);
  if (stmts.length <= 1) {
    const res = await client.query(text, []);
    return toResult(res);
  }
  const last = stmts[stmts.length - 1];
  // Strip leading comments so a comment-prefixed final SELECT (common at the
  // top of migration files) is still recognized as row-returning.
  const lastCode = last.replace(/^\s*(--.*$|\/\*[\s\S]*?\*\/\s*)/gm, '').trimStart();
  if (/^(select|with|values|table|show|explain)\b/i.test(lastCode)) {
    await client.exec(stmts.slice(0, -1).join('\n'));
    const res = await client.query(last, []);
    return toResult(res);
  }
  await client.exec(text);
  return { rows: [], rowCount: 0, fields: [], command: '', oid: 0 };
}

// Split a SQL script into top-level statements, respecting single-quoted
// strings, dollar-quoted bodies ($$...$$, $tag$...$tag$), line/block comments,
// and double-quoted identifiers. Good enough for DDL scripts: it errs on the
// side of keeping a chunk together rather than splitting inside a body.
export function splitStatements(sql) {
  const out = [];
  let buf = '';
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1] || '';
    // line comment
    if (ch === '-' && next === '-') {
      const end = sql.indexOf('\n', i);
      const stop = end === -1 ? n : end;
      buf += sql.slice(i, stop);
      i = stop;
      continue;
    }
    // block comment
    if (ch === '/' && next === '*') {
      const end = sql.indexOf('*/', i + 2);
      const stop = end === -1 ? n : end + 2;
      buf += sql.slice(i, stop);
      i = stop;
      continue;
    }
    // single-quoted string ('' is an escaped quote)
    if (ch === "'") {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === "'") {
          if (sql[j + 1] === "'") { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      buf += sql.slice(i, j);
      i = j;
      continue;
    }
    // double-quoted identifier ("" is an escaped quote)
    if (ch === '"') {
      let j = i + 1;
      while (j < n) {
        if (sql[j] === '"') {
          if (sql[j + 1] === '"') { j += 2; continue; }
          j += 1;
          break;
        }
        j += 1;
      }
      buf += sql.slice(i, j);
      i = j;
      continue;
    }
    // dollar-quoted string: $tag$ ... $tag$ (tag may be empty)
    if (ch === '$') {
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const close = sql.indexOf(tag, i + tag.length);
        const stop = close === -1 ? n : close + tag.length;
        buf += sql.slice(i, stop);
        i = stop;
        continue;
      }
    }
    if (ch === ';') {
      buf += ch;
      const stmt = buf.trim();
      if (stmt && stmt !== ';') out.push(stmt);
      buf = '';
      i += 1;
      continue;
    }
    buf += ch;
    i += 1;
  }
  const tail = buf.trim();
  if (tail) out.push(tail);
  return out;
}

/** pg-Pool-compatible facade over the single PGlite connection. */
export class PglitePool {
  async query(text, params) {
    return enqueue(async () => runQuery(await getPglite(), text, params));
  }

  async connect() {
    const client = await getPglite();
    let released = false;
    return {
      query: (text, params) =>
        enqueue(async () => {
          if (released) throw new Error('Client was released back to the pool');
          return runQuery(client, text, params);
        }),
      release: () => {
        released = true;
      },
    };
  }

  async end() {
    if (!clientPromise) return;
    const pending = clientPromise;
    clientPromise = null;
    const client = await pending;
    await enqueue(async () => {
      await client.close();
    });
  }
}

let poolInstance = null;

/** Shared pool instance (mirrors the pg-backed pool in db.mjs). */
export function getPglitePool() {
  if (!poolInstance) poolInstance = new PglitePool();
  return poolInstance;
}
