'use strict';
// Test unitari del layer Neon: nessuna credenziale reale, fetch finto.
process.env.DATABASE_URL = 'postgresql://utente:segreta@ep-esempio-123456-pooler.eu-central-1.aws.neon.tech/neondb?sslmode=require';
const { test } = require('node:test');
const assert = require('node:assert');
const { _test } = require('../db');
const { toPgPlaceholders, pgParam, pgRow, neonEndpoint, pgQuery, PG_SCHEMA } = _test;

test('placeholder ? tradotti in $1..$n in ordine', () => {
  assert.strictEqual(toPgPlaceholders('SELECT * FROM users WHERE email=? AND id=?'),
    'SELECT * FROM users WHERE email=$1 AND id=$2');
  assert.strictEqual(toPgPlaceholders('SELECT 1'), 'SELECT 1');
});

test('endpoint Neon: host dalla connection string, -pooler rimosso', () => {
  assert.strictEqual(neonEndpoint(process.env.DATABASE_URL),
    'https://ep-esempio-123456.eu-central-1.aws.neon.tech/sql');
  assert.strictEqual(
    neonEndpoint('postgresql://u:p@ep-abc.us-east-2.aws.neon.tech/db'),
    'https://ep-abc.us-east-2.aws.neon.tech/sql');
});

test('foto: Buffer <-> bytea esadecimale', () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  assert.strictEqual(pgParam(png), '\\x89504e47');
  assert.strictEqual(pgParam('testo'), 'testo');
  assert.strictEqual(pgParam(null), null);
  const row = pgRow({ id: 1, photo_data: '\\x89504e47' });
  assert.deepStrictEqual(row.photo_data, png);
});

test('pgQuery: POST /sql con header e params, RETURNING id, bytea in uscita', async () => {
  let seen = null;
  const fakeFetch = async (url, opts) => {
    seen = { url, opts };
    return { ok: true, json: async () => ({ rows: [{ id: 7, photo_data: '\\x8950' }], rowCount: 1 }) };
  };
  const photo = Buffer.from([0x89, 0x50]);
  const r = await pgQuery('INSERT INTO picks(match,photo_data) VALUES(?,?) RETURNING id',
    ['A - B', photo], fakeFetch);
  assert.strictEqual(seen.url, 'https://ep-esempio-123456.eu-central-1.aws.neon.tech/sql');
  assert.strictEqual(seen.opts.method, 'POST');
  assert.strictEqual(seen.opts.headers['Neon-Connection-String'], process.env.DATABASE_URL);
  assert.deepStrictEqual(JSON.parse(seen.opts.body), {
    query: 'INSERT INTO picks(match,photo_data) VALUES($1,$2) RETURNING id',
    params: ['A - B', '\\x8950'],
  });
  assert.strictEqual(r.lastInsertRowid, 7);
  assert.strictEqual(r.rowCount, 1);
  assert.deepStrictEqual(r.rows[0].photo_data, photo);
});

test('pgQuery: errore Neon senza connection string nel messaggio', async () => {
  const fakeFetch = async () => ({ ok: false, status: 400,
    json: async () => ({ message: 'relation "x" does not exist' }) });
  await assert.rejects(() => pgQuery('SELECT * FROM x', [], fakeFetch), e => {
    assert.match(e.message, /does not exist/);
    assert.doesNotMatch(e.message, /segreta|postgresql:\/\//);
    return true;
  });
});

test('schema Postgres: serial, bytea, timestamp testo UTC, niente commenti', () => {
  const schema = PG_SCHEMA.join('\n');
  assert.match(schema, /id SERIAL PRIMARY KEY/);
  assert.match(schema, /photo_data BYTEA/);
  assert.match(schema, /expires_at BIGINT/);
  assert.match(schema, /to_char\(now\(\) AT TIME ZONE 'utc'/);
  assert.match(schema, /DROP TABLE IF EXISTS comments/);
  assert.doesNotMatch(schema, /datetime\('now'\)|AUTOINCREMENT|PRAGMA/);
  for (const t of ['users', 'sessions', 'picks', 'pick_views', 'reactions'])
    assert.match(schema, new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\(`));
});
