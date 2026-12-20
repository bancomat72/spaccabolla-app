'use strict';
/*
 * Data layer Spaccabolla, zero dipendenze.
 *
 * - Se DATABASE_URL è impostata: Postgres su Neon tramite la sua API HTTP
 *   serverless (POST https://<host>/sql, header Neon-Connection-String),
 *   pensata per Render free dove il filesystem è effimero.
 * - Altrimenti: SQLite locale (node:sqlite) per sviluppo e test.
 *
 * Il codice applicativo scrive SQL in un sottoinsieme comune ai due dialetti
 * con placeholder "?" in stile SQLite; qui vengono tradotti in $1..$n per
 * Postgres. Restituisce sempre { rows, rowCount, lastInsertRowid }.
 *
 * Note di traduzione:
 * - id: INTEGER PRIMARY KEY AUTOINCREMENT (SQLite) / SERIAL (Postgres);
 *   gli INSERT che servono l'id usano RETURNING id (supportato da entrambi).
 * - timestamp: TEXT 'YYYY-MM-DD HH:MM:SS' in UTC in entrambi i casi, così il
 *   rendering esistente (conversione in ora di Roma) non cambia.
 * - foto: BLOB (SQLite) / BYTEA (Postgres). Su HTTP JSON un Buffer viaggia
 *   come stringa esadecimale "\x..." in entrambe le direzioni.
 * - conteggi: CAST(COUNT(*) AS INTEGER) per evitare int8 come stringa.
 */
const fs = require('node:fs');
const path = require('node:path');

const DATABASE_URL = process.env.DATABASE_URL || '';
const usePostgres = /^postgres(ql)?:\/\//i.test(DATABASE_URL);

// "?" -> "$1", "$2", ... (le query applicative non contengono "?" letterali)
function toPgPlaceholders(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => '$' + (++i));
}
// Buffer -> formato bytea testuale accettato da Postgres via JSON
const pgParam = v => (Buffer.isBuffer(v) ? '\\x' + v.toString('hex') : v);
// bytea in uscita da Neon HTTP: stringa "\x<hex>" -> Buffer
function pgRow(row) {
  if (row && typeof row.photo_data === 'string' && row.photo_data.startsWith('\\x'))
    row.photo_data = Buffer.from(row.photo_data.slice(2), 'hex');
  return row;
}

// Endpoint HTTP di Neon derivato dalla connection string: stesso host, /sql.
// L'host pooled ("-pooler") non serve per le query HTTP one-shot: lo
// rimuoviamo dal solo endpoint, la connection string originale va nell'header.
function neonEndpoint(connectionString) {
  const u = new URL(connectionString);
  const host = u.hostname.replace(/-pooler(?=\.)/, '');
  return `https://${host}/sql`;
}

// Postgres non-Neon (es. Render Postgres): protocollo nativo via pg.
// Neon resta su HTTP serverless, che non richiede connessioni persistenti.
const isNeon = usePostgres && /\.neon\.tech$/i.test(new URL(DATABASE_URL).hostname);
let pgPool = null;
async function pgNativeQuery(sql, params = []) {
  if (!pgPool) {
    const { Pool } = require('pg');
    pgPool = new Pool({ connectionString: DATABASE_URL,
      ssl: /sslmode=require/i.test(DATABASE_URL) ? { rejectUnauthorized: false } : undefined,
      max: 5 });
  }
  const r = await pgPool.query(toPgPlaceholders(sql), params);
  const rows = r.rows || [];
  return { rows, rowCount: r.rowCount ?? rows.length,
    lastInsertRowid: rows[0] && rows[0].id != null ? Number(rows[0].id) : null };
}

async function pgQuery(sql, params = [], fetchImpl = fetch) {
  if (!isNeon && fetchImpl === fetch) return pgNativeQuery(sql, params);
  const res = await fetchImpl(neonEndpoint(DATABASE_URL), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Neon-Connection-String': DATABASE_URL },
    body: JSON.stringify({ query: toPgPlaceholders(sql), params: params.map(pgParam) }),
    signal: AbortSignal.timeout(20000),
  });
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) {
    // mai includere la connection string nell'errore/log
    const detail = (data && (data.message || data.error)) || `HTTP ${res.status}`;
    throw new Error('Neon query fallita: ' + detail);
  }
  const rows = (data.rows || []).map(pgRow);
  return {
    rows,
    rowCount: data.rowCount ?? rows.length,
    lastInsertRowid: rows[0] && rows[0].id != null ? Number(rows[0].id) : null,
  };
}

const TS_DEFAULT_PG = `(to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD HH24:MI:SS'))`;
const PG_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS users(
     id SERIAL PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
     pass_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'follower' CHECK(role IN ('admin','follower')),
     status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
     created_at TEXT NOT NULL DEFAULT ${TS_DEFAULT_PG}, approved_at TEXT, last_login_at TEXT)`,
  `CREATE TABLE IF NOT EXISTS sessions(
     token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     csrf TEXT NOT NULL, expires_at BIGINT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS picks(
     id SERIAL PRIMARY KEY, match TEXT NOT NULL, competition TEXT NOT NULL DEFAULT '',
     kickoff_at TEXT, category TEXT NOT NULL DEFAULT 'singola'
      CHECK(category IN ('singola','multipla','scalata','marcatore','risultato_esatto','altro')),
     pick TEXT NOT NULL, odds DOUBLE PRECISION, stake_units DOUBLE PRECISION, note TEXT NOT NULL DEFAULT '',
     status TEXT NOT NULL DEFAULT 'in_attesa' CHECK(status IN ('in_attesa','vinto','perso','rimborsato')),
     final_score TEXT, pinned INTEGER NOT NULL DEFAULT 0,
     photo_data BYTEA, photo_type TEXT,
     created_at TEXT NOT NULL DEFAULT ${TS_DEFAULT_PG},
     updated_at TEXT NOT NULL DEFAULT ${TS_DEFAULT_PG})`,
  'CREATE INDEX IF NOT EXISTS idx_picks_kickoff ON picks(kickoff_at)',
  'CREATE INDEX IF NOT EXISTS idx_users_status ON users(status)',
  `CREATE TABLE IF NOT EXISTS pick_views(
     pick_id INTEGER NOT NULL REFERENCES picks(id) ON DELETE CASCADE,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     viewed_at TEXT NOT NULL DEFAULT ${TS_DEFAULT_PG}, PRIMARY KEY(pick_id,user_id))`,
  `CREATE TABLE IF NOT EXISTS reactions(
     pick_id INTEGER NOT NULL REFERENCES picks(id) ON DELETE CASCADE,
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     emoji TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT ${TS_DEFAULT_PG},
     PRIMARY KEY(pick_id,user_id,emoji))`,
  'CREATE INDEX IF NOT EXISTS idx_reactions_pick ON reactions(pick_id)',
  // migrazioni idempotenti per eventuali tabelle create da versioni precedenti
  'ALTER TABLE picks ADD COLUMN IF NOT EXISTS pinned INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE picks ADD COLUMN IF NOT EXISTS photo_data BYTEA',
  'ALTER TABLE picks ADD COLUMN IF NOT EXISTS photo_type TEXT',
  'DROP TABLE IF EXISTS comments',
];

let sqliteDb = null;
function sqlite() {
  if (sqliteDb) return sqliteDb;
  const { DatabaseSync } = require('node:sqlite');
  const dbPath = process.env.DATABASE_PATH || path.join(__dirname, 'data', 'spaccabolla.db');
  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec(`
PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS users(
 id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
 pass_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'follower' CHECK(role IN ('admin','follower')),
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 created_at TEXT NOT NULL DEFAULT (datetime('now')), approved_at TEXT, last_login_at TEXT);
CREATE TABLE IF NOT EXISTS sessions(
 token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 csrf TEXT NOT NULL, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS picks(
 id INTEGER PRIMARY KEY AUTOINCREMENT, match TEXT NOT NULL, competition TEXT NOT NULL DEFAULT '',
 kickoff_at TEXT, category TEXT NOT NULL DEFAULT 'singola'
  CHECK(category IN ('singola','multipla','scalata','marcatore','risultato_esatto','altro')),
 pick TEXT NOT NULL, odds REAL, stake_units REAL, note TEXT NOT NULL DEFAULT '',
 status TEXT NOT NULL DEFAULT 'in_attesa' CHECK(status IN ('in_attesa','vinto','perso','rimborsato')),
 final_score TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
 updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE INDEX IF NOT EXISTS idx_picks_kickoff ON picks(kickoff_at);
CREATE INDEX IF NOT EXISTS idx_users_status ON users(status);
CREATE TABLE IF NOT EXISTS pick_views(
 pick_id INTEGER NOT NULL REFERENCES picks(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 viewed_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(pick_id,user_id));
CREATE TABLE IF NOT EXISTS reactions(
 pick_id INTEGER NOT NULL REFERENCES picks(id) ON DELETE CASCADE,
 user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 emoji TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
 PRIMARY KEY(pick_id,user_id,emoji));
CREATE INDEX IF NOT EXISTS idx_reactions_pick ON reactions(pick_id);
DROP TABLE IF EXISTS comments;
`);
  // migrazione per database creati con la v1 (colonne pinned/foto assenti)
  const cols = db.prepare('PRAGMA table_info(picks)').all().map(c => c.name);
  if (!cols.includes('pinned')) db.exec('ALTER TABLE picks ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0');
  if (!cols.includes('photo_data')) db.exec('ALTER TABLE picks ADD COLUMN photo_data BLOB');
  if (!cols.includes('photo_type')) db.exec('ALTER TABLE picks ADD COLUMN photo_type TEXT');
  sqliteDb = db;
  return db;
}

function sqliteQuery(sql, params = []) {
  const stmt = sqlite().prepare(sql);
  if (/^\s*(SELECT|WITH)/i.test(sql) || /RETURNING/i.test(sql)) {
    const rows = stmt.all(...params);
    return { rows, rowCount: rows.length,
      lastInsertRowid: rows[0] && rows[0].id != null ? Number(rows[0].id) : null };
  }
  const info = stmt.run(...params);
  return { rows: [], rowCount: Number(info.changes),
    lastInsertRowid: info.lastInsertRowid != null ? Number(info.lastInsertRowid) : null };
}

// API usata dal server: sempre async, stesso risultato sui due backend.
async function q(sql, params = []) {
  return usePostgres ? pgQuery(sql, params) : sqliteQuery(sql, params);
}
const one = async (sql, params) => (await q(sql, params)).rows[0] || null;
const all = async (sql, params) => (await q(sql, params)).rows;

async function initDb() {
  if (usePostgres) {
    for (const stmt of PG_SCHEMA) await pgQuery(stmt);
    console.log('[spaccabolla] Database: Postgres Neon (HTTP)');
  } else {
    sqlite(); // crea schema/migrazioni
    console.log('[spaccabolla] Database: SQLite locale');
  }
}

module.exports = { q, one, all, initDb, usePostgres,
  // esposti per i test unitari della traduzione
  _test: { toPgPlaceholders, pgParam, pgRow, neonEndpoint, pgQuery, PG_SCHEMA } };
