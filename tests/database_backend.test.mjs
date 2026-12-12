import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveDatabaseBackend } from '../server/lib/db.mjs';
import { splitStatements } from '../server/lib/pglite-db.mjs';

test('database backend resolution honors explicit KESTREL_DATABASE', () => {
  assert.equal(resolveDatabaseBackend({ KESTREL_DATABASE: 'pglite' }), 'pglite');
  assert.equal(resolveDatabaseBackend({ KESTREL_DATABASE: ' PGLite ' }), 'pglite');
  assert.equal(resolveDatabaseBackend({ KESTREL_DATABASE: 'pg', DATABASE_URL: 'postgresql://x' }), 'pg');
});

test('database backend resolution defaults sensibly when unset', () => {
  assert.equal(resolveDatabaseBackend({ NODE_ENV: 'development' }), 'pglite');
  assert.equal(resolveDatabaseBackend({ NODE_ENV: 'production' }), 'pg');
  assert.equal(resolveDatabaseBackend({ NODE_ENV: 'development', DATABASE_URL: 'postgresql://x' }), 'pg');
  assert.equal(resolveDatabaseBackend({ NODE_ENV: 'production', SUPABASE_DB_URL: 'postgresql://x' }), 'pg');
});

test('database backend resolution rejects unknown values', () => {
  assert.throws(() => resolveDatabaseBackend({ KESTREL_DATABASE: 'sqlite' }), /KESTREL_DATABASE must be/);
});

test('PGlite statement splitter respects strings, comments and dollar-quoted bodies', () => {
  const sql = [
    "select ';not a split';",
    'do $$ begin perform 1; end $$;',
    '-- a comment; with semicolon',
    '/* block; comment */ select 2;',
  ].join('\n');
  const stmts = splitStatements(sql);
  // 3 statements: the line comment has no statement of its own — it prefixes
  // the final SELECT (the ';' inside the comment must not split early).
  assert.equal(stmts.length, 3);
  assert.match(stmts[0], /not a split/);
  assert.match(stmts[1], /^\s*do \$\$/);
  assert.match(stmts[2], /comment; with semicolon/);
  assert.match(stmts[2], /select 2/);
});

test('PGlite statement splitter handles named dollar tags and escaped quotes', () => {
  const sql = `$q$select 'it''s; tricky'$q$; select "weird;name" from t;`;
  const stmts = splitStatements(sql);
  assert.equal(stmts.length, 2);
});
