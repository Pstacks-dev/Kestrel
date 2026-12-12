// Interactive SQL shell for the embedded local database (PGlite).
// Run: npm run db:shell
// Type SQL terminated by `;` — it executes against .kestrel-data/pglite.
// Useful .meta commands: \dt (tables), \d <table>, \q (quit).
// Data persists on disk; delete .kestrel-data/pglite to reset from scratch.
import 'dotenv/config';
import readline from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { getPool } from '../server/lib/db.mjs';

if ((process.env.KESTREL_DATABASE || '').toLowerCase() !== 'pglite') {
  console.error('db:shell targets the embedded database. Set KESTREL_DATABASE=pglite (see .env.example).');
  process.exit(1);
}

const pool = getPool();
const rl = readline.createInterface({ input: stdin, output: stdout, prompt: 'kestrel-db> ' });

console.log('Kestrel local database shell (PGlite). Commands: \\dt \\d <table> \\q');
rl.prompt();

let buffer = '';
rl.on('line', async (line) => {
  const trimmed = line.trim();
  buffer += (buffer ? '\n' : '') + line;
  const stmt = buffer.trim();
  if (!stmt) { rl.prompt(); return; }
  if (stmt === '\\q' || stmt === '\\quit') { rl.close(); return; }
  if (!stmt.endsWith(';')) { rl.prompt(); return; }
  buffer = '';
  try {
    if (stmt === '\\dt;') {
      const r = await pool.query(
        "select tablename from pg_tables where schemaname = 'public' order by tablename",
      );
      console.table(r.rows);
    } else if (stmt.startsWith('\\d ')) {
      const table = stmt.slice(3, -1).trim().replace(/^public\./, '');
      const r = await pool.query(
        "select column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = 'public' and table_name = $1 order by ordinal_position",
        [table],
      );
      console.table(r.rows);
    } else {
      const r = await pool.query(stmt);
      if (r.rows && r.rows.length) console.table(r.rows);
      else console.log(`OK (${r.command || 'statement'}, ${r.rowCount ?? 0} rows affected)`);
    }
  } catch (e) {
    console.error(`Error: ${e.message}`);
  }
  rl.prompt();
});

rl.on('close', async () => {
  await pool.end();
  process.exit(0);
});
