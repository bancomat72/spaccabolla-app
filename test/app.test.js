'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = 18765;
const BASE = `http://127.0.0.1:${PORT}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spaccabolla-test-'));
let proc;

before(async () => {
  proc = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
    env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1',
      DATABASE_URL: '', DATABASE_PATH: path.join(tmp, 'test.db'),
      ADMIN_EMAIL: 'admin@test.local', ADMIN_PASSWORD: 'password-admin-test', ADMIN_NAME: 'Spacca' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stderr.on('data', d => process.stderr.write(d));
  for (let i = 0; i < 50; i++) {
    try { const r = await fetch(BASE + '/salute'); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('server non partito');
});
after(() => { proc.kill(); fs.rmSync(tmp, { recursive: true, force: true }); });

// minimal cookie jar client
function client() {
  let cookie = '';
  return async (url, opts = {}) => {
    const res = await fetch(BASE + url, { redirect: 'manual', ...opts,
      headers: { ...(opts.headers || {}), ...(cookie ? { Cookie: cookie } : {}) } });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return res;
  };
}
const form = obj => ({ method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(obj).toString() });
const csrfOf = html => (html.match(/name="_csrf" value="([a-f0-9]+)"/) || [])[1];

test('flusso completo: registrazione, pending bloccato, approvazione, pronostico visibile', async () => {
  const admin = client(), follower = client(), anon = client();

  // anonimo non vede i pronostici
  let r = await anon('/pronostici');
  assert.strictEqual(r.headers.get('location'), '/accedi');

  // logo del canale e favicon serviti pubblicamente
  r = await anon('/logo.jpg');
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /image\/jpeg/);
  assert.ok((await r.arrayBuffer()).byteLength > 1000);
  r = await anon('/favicon.ico');
  assert.strictEqual(r.status, 200);
  r = await anon('/accedi');
  const loginHtml = await r.text();
  assert.match(loginHtml, /src="\/logo\.jpg" alt="Logo Spaccabolla"/);
  assert.match(loginHtml, /rel="icon" href="\/favicon\.ico"/);

  // admin accede e pubblica un pronostico
  r = await admin('/accedi', form({ email: 'admin@test.local', password: 'password-admin-test' }));
  assert.strictEqual(r.status, 303);
  r = await admin('/admin/pronostici/nuovo');
  const csrf = csrfOf(await r.text()); assert.ok(csrf, 'csrf admin');
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome' }).format(new Date());
  r = await admin('/admin/pronostici/nuovo', form({ _csrf: csrf, match: 'Atalanta - Napoli',
    competition: 'Serie A', kickoff_at: today + 'T20:45', category: 'singola',
    pick: 'Over 2,5 gol', odds: '1,42', stake_units: '1', note: 'Analisi di prova', status: 'in_attesa' }));
  assert.strictEqual(r.status, 303);

  // follower si registra -> pending, NON vede i pronostici
  r = await follower('/registrati', form({ name: 'Mario', email: 'mario@test.local', password: 'password-mario', age18: '1' }));
  assert.strictEqual(r.status, 303);
  r = await follower('/');
  assert.match(await r.text(), /in attesa di approvazione/);
  r = await follower('/pronostici');
  assert.strictEqual(r.headers.get('location'), '/');
  // e non può pubblicare
  r = await follower('/admin/pronostici/nuovo');
  assert.strictEqual(r.status, 403);

  // admin vede la richiesta e approva (id=2: 1 è l'admin)
  r = await admin('/admin');
  const adminHtml = await r.text();
  assert.match(adminHtml, /mario@test\.local/);
  assert.match(adminHtml, /In attesa di approvazione/);
  r = await admin('/admin/utenti/2/approva', form({ _csrf: csrfOf(adminHtml) }));
  assert.strictEqual(r.status, 303);

  // ora il follower approvato vede il pronostico di oggi
  r = await follower('/pronostici');
  const html = await r.text();
  assert.strictEqual(r.status, 200);
  assert.match(html, /Atalanta - Napoli/);
  assert.match(html, /Over 2,5 gol/);
  assert.doesNotMatch(html, /Statistiche|Successo \(vinti|Quota media|Bilancio in unità/);

  // admin segna vinto -> nel canale nessuna statistica e nessun filtro per esito
  r = await admin('/admin/pronostici');
  const listHtml = await r.text();
  r = await admin('/admin/pronostici/1/stato', form({ _csrf: csrfOf(listHtml), status: 'vinto' }));
  assert.strictEqual(r.status, 303);
  r = await follower('/pronostici?stato=perso');
  const wonHtml = await r.text();
  assert.match(wonHtml, /Atalanta - Napoli/); // il parametro stato non filtra più
  assert.doesNotMatch(wonHtml, /Statistiche|100,0%|\+0,42|Quota media|Bilancio in unità|Storico/);

  // CSRF: POST senza token viene rifiutato
  r = await admin('/admin/pronostici/nuovo', form({ match: 'X - Y', pick: '1' }));
  assert.strictEqual(r.status, 403);
});

test('canale stile Telegram senza commenti: email obbligatoria, reazioni, viste, fissati, ricerca, composer', async () => {
  const admin = client(), follower = client(), pending = client(), anon = client();

  // senza email non ci si registra: l'email è l'identificativo per entrare
  let r = await anon('/registrati', form({ name: 'Senza Email', password: 'password-valida', age18: '1' }));
  assert.strictEqual(r.status, 400);
  assert.match(await r.text(), /devi inserire un indirizzo email valido/);
  r = await anon('/registrati');
  assert.match(await r.text(), /Per entrare devi inserire la tua/);

  // accesso con email+password (admin e follower già approvato nel test precedente)
  r = await admin('/accedi', form({ email: 'admin@test.local', password: 'password-admin-test' }));
  assert.strictEqual(r.status, 303);
  r = await follower('/accedi', form({ email: 'mario@test.local', password: 'password-mario' }));
  assert.strictEqual(r.status, 303);

  // un pending non può reagire; i commenti sono disattivati per tutti
  r = await pending('/registrati', form({ email: 'luigi@test.local', password: 'password-luigi', age18: '1' }));
  assert.strictEqual(r.status, 303);
  r = await pending('/');
  const pendingCsrf = csrfOf(await r.text()); assert.ok(pendingCsrf);
  r = await pending('/pronostici/1/reazione', form({ _csrf: pendingCsrf, emoji: '🔥' }));
  assert.strictEqual(r.status, 403);
  r = await pending('/pronostici/1/commenti', form({ _csrf: pendingCsrf, body: 'ciao' }));
  assert.strictEqual(r.status, 404);

  // header canale con iscritti approvati + contatore viste (1 follower approvato)
  r = await follower('/pronostici');
  let html = await r.text();
  assert.match(html, /1 iscritti/);
  assert.match(html, /👁 1/);
  const followerCsrf = csrfOf(html); assert.ok(followerCsrf);

  // reazione toggle: prima aggiunge, poi toglie
  r = await follower('/pronostici/1/reazione', form({ _csrf: followerCsrf, emoji: '🔥' }));
  assert.strictEqual(r.status, 303);
  assert.strictEqual(r.headers.get('location'), '/pronostici#post-1');
  r = await follower('/pronostici');
  html = await r.text();
  assert.match(html, /🔥 <b>1<\/b>/);
  assert.match(html, /👁 1/); // stessa persona: le viste non raddoppiano
  r = await follower('/pronostici/1/reazione', form({ _csrf: csrfOf(html), emoji: '🔥' }));
  assert.strictEqual(r.status, 303);
  r = await follower('/pronostici');
  assert.doesNotMatch(await r.text(), /🔥 <b>1<\/b>/);

  // niente commenti: nessuna casella nel canale e endpoint di creazione/eliminazione rimossi
  r = await follower('/pronostici');
  html = await r.text();
  assert.doesNotMatch(html, /Scrivi un commento|comment-form|\/commenti/);
  r = await follower('/pronostici/1/commenti', form({ _csrf: csrfOf(html), body: 'Grande Spacca!' }));
  assert.strictEqual(r.status, 404);
  r = await admin('/commenti/1/elimina', form({ _csrf: followerCsrf }));
  assert.strictEqual(r.status, 404);
  r = await admin('/pronostici');
  assert.match(await r.text(), /composer/); // composer rapido visibile solo all'admin

  // ricerca nel canale
  r = await follower('/pronostici?q=Over');
  assert.match(await r.text(), /Atalanta - Napoli/);
  r = await follower('/pronostici?q=inesistente');
  assert.match(await r.text(), /Nessun messaggio trovato/);

  // admin fissa il post e pubblica dal composer rapido
  r = await admin('/admin/pronostici');
  r = await admin('/admin/pronostici/1/fissa', form({ _csrf: csrfOf(await r.text()) }));
  assert.strictEqual(r.status, 303);
  r = await follower('/pronostici');
  html = await r.text();
  assert.match(html, /Fissati in alto/);
  assert.match(html, /Messaggio fissato/);
  r = await admin('/pronostici');
  r = await admin('/admin/pronostici/nuovo', form({ _csrf: csrfOf(await r.text()), torna: 'canale',
    match: 'Genoa - Udinese', pick: '1X', odds: '1,30', note: 'Dal composer' }));
  assert.strictEqual(r.status, 303);
  assert.match(r.headers.get('location'), /^\/pronostici#post-\d+$/);
  r = await follower('/pronostici');
  html = await r.text();
  assert.match(html, /Genoa - Udinese/);
  assert.match(html, /Dal composer/);
});

test('foto nel canale: upload admin con anteprima, vista solo dagli approvati, limiti', async () => {
  const admin = client(), follower = client(), pending = client(), anon = client();
  // PNG 1x1 valido
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');

  let r = await admin('/accedi', form({ email: 'admin@test.local', password: 'password-admin-test' }));
  assert.strictEqual(r.status, 303);
  r = await follower('/accedi', form({ email: 'mario@test.local', password: 'password-mario' }));
  assert.strictEqual(r.status, 303);
  r = await pending('/accedi', form({ email: 'luigi@test.local', password: 'password-luigi' }));
  assert.strictEqual(r.status, 303);

  // composer con allega foto + anteprima
  r = await admin('/pronostici');
  let html = await r.text();
  assert.match(html, /Allega foto/);
  assert.match(html, /photo-preview/);
  assert.match(html, /accept="image\/jpeg,image\/png,image\/webp,image\/gif"/);

  // ritaglio foto stile Telegram servito al browser (canvas, formati, zoom)
  r = await admin('/app.js');
  assert.strictEqual(r.status, 200);
  const appJs = await r.text();
  assert.match(appJs, /Ritaglia foto/);
  assert.match(appJs, /Libero/);
  assert.match(appJs, /'1:1'/);
  assert.match(appJs, /'4:5'/);
  assert.match(appJs, /'16:9'/);
  assert.match(appJs, /toBlob/);
  assert.match(appJs, /DataTransfer/);
  r = await admin('/style.css');
  assert.match(await r.text(), /\.crop-frame/);

  // pubblica dal composer con foto (multipart, come dal telefono)
  const fd = new FormData();
  fd.set('_csrf', csrfOf(html)); fd.set('torna', 'canale');
  fd.set('match', 'Inter - Milan'); fd.set('pick', 'Gol'); fd.set('odds', '1,70');
  fd.set('note', 'Con foto');
  fd.set('photo', new Blob([png], { type: 'image/png' }), 'foto.png');
  r = await admin('/admin/pronostici/nuovo', { method: 'POST', body: fd });
  assert.strictEqual(r.status, 303);
  const postId = (r.headers.get('location').match(/post-(\d+)/) || [])[1];
  assert.ok(postId, 'id post con foto');

  // follower approvato vede la foto nella bolla e può scaricarla
  r = await follower('/pronostici');
  html = await r.text();
  assert.match(html, new RegExp(`<img class="post-photo" src="/pronostici/${postId}/foto"`));
  assert.doesNotMatch(html, /Statistiche|Quota media|Bilancio in unità/);
  r = await follower(`/pronostici/${postId}/foto`);
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.headers.get('content-type'), 'image/png');
  assert.deepStrictEqual(Buffer.from(await r.arrayBuffer()), png);

  // pending e anonimo non vedono la foto
  r = await pending(`/pronostici/${postId}/foto`);
  assert.strictEqual(r.status, 403);
  r = await anon(`/pronostici/${postId}/foto`);
  assert.strictEqual(r.status, 403);

  // file non immagine (anche rinominato .png) rifiutato
  r = await admin('/pronostici');
  const fd2 = new FormData();
  fd2.set('_csrf', csrfOf(await r.text())); fd2.set('torna', 'canale');
  fd2.set('match', 'X - Y'); fd2.set('pick', '1');
  fd2.set('photo', new Blob(['non sono una foto'], { type: 'image/png' }), 'finta.png');
  r = await admin('/admin/pronostici/nuovo', { method: 'POST', body: fd2 });
  assert.strictEqual(r.status, 400);
  assert.match(await r.text(), /Formato foto non valido/);

  // foto oltre 5 MB rifiutata
  r = await admin('/pronostici');
  const fd3 = new FormData();
  fd3.set('_csrf', csrfOf(await r.text())); fd3.set('torna', 'canale');
  fd3.set('match', 'X - Y'); fd3.set('pick', '1');
  const big = Buffer.concat([png, Buffer.alloc(5 * 1024 * 1024, 1)]);
  fd3.set('photo', new Blob([big], { type: 'image/png' }), 'grande.png');
  r = await admin('/admin/pronostici/nuovo', { method: 'POST', body: fd3 });
  assert.ok([400, 413].includes(r.status), 'troppo grande rifiutata: ' + r.status);
  assert.match(await r.text(), /massimo 5 MB/);
});
