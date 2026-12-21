'use strict';
/* Spaccabolla — zero-dependency Node app. DB: Neon Postgres (DATABASE_URL) o SQLite locale. See README.md. */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { q, one, all, initDb } = require('./db');

// --- tiny .env loader (real env vars win) ---
try {
  for (const line of fs.readFileSync(path.join(__dirname, '.env'), 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
} catch {}

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const SESSION_DAYS = Math.max(1, Number(process.env.SESSION_DAYS || 30));

const MAX_PHOTO_BYTES = 5 * 1024 * 1024;
const REACTION_EMOJIS = ['🔥','❤️','👍','👎'];

// --- passwords (scrypt) ---
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pw, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}
function verifyPassword(pw, stored) {
  try {
    const [, salt, hash] = stored.split('$');
    const got = crypto.scryptSync(pw, salt, 64);
    return crypto.timingSafeEqual(got, Buffer.from(hash, 'hex'));
  } catch { return false; }
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const normEmail = e => String(e || '').trim().toLowerCase();
// timestamp UTC 'YYYY-MM-DD HH:MM:SS', stesso formato dei default nel DB
const nowUtc = () => new Date().toISOString().slice(0, 19).replace('T', ' ');

// --- seed admin from env (never hardcoded) ---
async function seedAdmin() {
  const email = normEmail(process.env.ADMIN_EMAIL), pw = process.env.ADMIN_PASSWORD || '';
  if (!email || !pw) { console.warn('[spaccabolla] ADMIN_EMAIL/ADMIN_PASSWORD non impostati: nessun admin creato.'); return; }
  const existing = await one('SELECT * FROM users WHERE email=?', [email]);
  if (!existing) {
    await q("INSERT INTO users(email,name,pass_hash,role,status,approved_at) VALUES(?,?,?,'admin','approved',?)",
      [email, process.env.ADMIN_NAME || 'Spacca', hashPassword(pw), nowUtc()]);
    console.log('[spaccabolla] Admin creato:', email);
  } else {
    await q("UPDATE users SET role='admin', status='approved' WHERE id=?", [existing.id]);
    if (process.env.ADMIN_PASSWORD_RESET === '1') {
      await q('UPDATE users SET pass_hash=? WHERE id=?', [hashPassword(pw), existing.id]);
      console.log('[spaccabolla] Password admin reimpostata da ADMIN_PASSWORD (rimuovi ADMIN_PASSWORD_RESET).');
    }
  }
}

// --- helpers ---
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmtOdds = n => n == null ? '—' : Number(n).toFixed(2).replace('.', ',');
const fmtNum = (n, d=2) => Number(n).toFixed(d).replace('.', ',');
function fmtKickoff(s) {
  if (!s) return 'Data da definire';
  const [d, t] = s.split('T'); if (!d) return esc(s);
  const [y, mo, da] = d.split('-');
  return `${da}/${mo}/${y}${t ? ' · ' + t.slice(0,5) : ''}`;
}
function todayRome() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Rome', year:'numeric', month:'2-digit', day:'2-digit' }).format(new Date());
}
// created_at è UTC ('YYYY-MM-DD HH:MM:SS'): lo mostriamo in ora di Roma, stile messaggio
function romeParts(s) {
  if (!s) return null;
  const d = new Date(String(s).replace(' ', 'T') + 'Z');
  if (isNaN(d)) return null;
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone:'Europe/Rome', year:'numeric', month:'2-digit', day:'2-digit',
    hour:'2-digit', minute:'2-digit', hour12:false }).formatToParts(d);
  const g = t => parts.find(p => p.type === t)?.value || '';
  return { date: `${g('year')}-${g('month')}-${g('day')}`, time: `${g('hour')}:${g('minute')}` };
}
function fmtDayLabel(dateStr) {
  if (dateStr === todayRome()) return 'Oggi';
  const [y, m, d] = dateStr.split('-');
  return `${d}/${m}/${y}`;
}
const subscriberCount = async () =>
  (await one("SELECT CAST(COUNT(*) AS INTEGER) n FROM users WHERE role='follower' AND status='approved'")).n;
const pendingCount = async () =>
  (await one("SELECT CAST(COUNT(*) AS INTEGER) n FROM users WHERE role='follower' AND status='pending'")).n;
const CATEGORIES = { singola:'Singola', multipla:'Multipla', scalata:'Scalata', marcatore:'Marcatore', risultato_esatto:'Risultato esatto', altro:'Altro' };
const STATUSES = { in_attesa:'In attesa', vinto:'Vinto', perso:'Perso', rimborsato:'Rimborsato' };
const USER_STATUSES = { pending:'In attesa di approvazione', approved:'Approvato', rejected:'Rifiutato' };

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('='); if (i > 0) out[part.slice(0,i).trim()] = decodeURIComponent(part.slice(i+1).trim());
  }
  return out;
}
async function currentUser(req) {
  const token = parseCookies(req).session; if (!token) return null;
  return one(`SELECT u.*, s.csrf, s.token_hash FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>?`, [sha256(token), Date.now()]);
}
async function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  const csrf = crypto.randomBytes(24).toString('hex');
  await q('INSERT INTO sessions(token_hash,user_id,csrf,expires_at) VALUES(?,?,?,?)',
    [sha256(token), userId, csrf, Date.now() + SESSION_DAYS * 864e5]);
  res.setHeader('Set-Cookie', `session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_DAYS*86400}${COOKIE_SECURE ? '; Secure' : ''}`);
  return csrf;
}
async function destroySession(req, res) {
  const token = parseCookies(req).session;
  if (token) await q('DELETE FROM sessions WHERE token_hash=?', [sha256(token)]);
  res.setHeader('Set-Cookie', `session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${COOKIE_SECURE ? '; Secure' : ''}`);
}
const csrfField = user => `<input type="hidden" name="_csrf" value="${esc(user?.csrf || '')}">`;
function checkCsrf(req, user, body) {
  if (!user || !body._csrf) return false;
  const a = Buffer.from(String(body._csrf)), b = Buffer.from(user.csrf);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length;
      if (size > limit) { reject(Object.assign(new Error('too large'), { code: 'TOO_LARGE' })); req.destroy(); }
      else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
// parser multipart minimale (campi testo + un file "photo"), nessuna dipendenza
function parseMultipart(buf, boundary) {
  const out = {}; const sep = Buffer.from('--' + boundary);
  let pos = buf.indexOf(sep);
  while (pos !== -1) {
    let start = pos + sep.length;
    if (buf[start] === 45 && buf[start + 1] === 45) break; // -- finale
    if (buf[start] === 13 && buf[start + 1] === 10) start += 2;
    const headEnd = buf.indexOf('\r\n\r\n', start);
    if (headEnd === -1) break;
    const head = buf.slice(start, headEnd).toString('utf8');
    const next = buf.indexOf(sep, headEnd + 4);
    if (next === -1) break;
    let data = buf.slice(headEnd + 4, next);
    if (data.length >= 2 && data[data.length - 2] === 13 && data[data.length - 1] === 10)
      data = data.slice(0, -2);
    const name = (head.match(/name="([^"]+)"/) || [])[1];
    const filename = (head.match(/filename="([^"]*)"/) || [])[1];
    if (name && filename !== undefined && filename !== '')
      out['_' + name] = { filename: filename.slice(0, 160), data };
    else if (name) out[name] = data.toString('utf8');
    pos = next;
  }
  return out;
}
async function readBody(req) {
  const ct = String(req.headers['content-type'] || '');
  if (ct.startsWith('multipart/form-data')) {
    const boundary = (ct.match(/boundary=(?:"([^"]+)"|([^;]+))/) || []).slice(1).find(Boolean);
    if (!boundary) return {};
    return parseMultipart(await readRaw(req, MAX_PHOTO_BYTES + 200_000), boundary.trim());
  }
  const buf = await readRaw(req, 100_000);
  return Object.fromEntries(new URLSearchParams(buf.toString('utf8')));
}
// tipo foto dai byte reali (mai fidarsi di estensione/Content-Type dichiarati)
function photoTypeOf(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF) return 'image/jpeg';
  if (buf.slice(0, 8).equals(Buffer.from([0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A]))) return 'image/png';
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return 'image/gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return null;
}
function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress || '?';
}
const loginFails = new Map(); // key -> {n, until}
function loginBlocked(key) { const r = loginFails.get(key); return r && r.until > Date.now(); }
function loginFailed(key) {
  const r = loginFails.get(key) || { n: 0, until: 0 }; r.n++;
  if (r.n >= 8) { r.until = Date.now() + 15 * 60e3; r.n = 0; }
  loginFails.set(key, r);
}

// --- rendering ---
const logoAvatar = cls => `<img class="avatar logo-img${cls ? ' ' + cls : ''}" src="/logo.jpg" alt="Logo Spaccabolla">`;
async function layout(user, title, body) {
  const isAdmin = user && user.role === 'admin';
  const subs = await subscriberCount();
  const pending = isAdmin ? await pendingCount() : 0;
  const sideItem = (href, icon, label, badge='') =>
    `<a class="chatitem" href="${href}"><span class="avatar small">${icon}</span><span class="chatitem-main"><b>${label}</b></span>${badge}</a>`;
  const sidebar = user ? `
    ${user.status === 'approved' ? `<a class="chatitem active" href="/pronostici">${logoAvatar('small')}
      <span class="chatitem-main"><b>Spaccabolla</b><small>${subs} iscritti</small></span></a>` : ''}
    ${isAdmin ? sideItem('/admin', '👥', 'Richieste e utenti', pending ? `<span class="unread">${pending}</span>` : '')
      + sideItem('/admin/pronostici', '🛠', 'Gestione pronostici')
      + sideItem('/admin/pronostici/nuovo', '✏️', 'Nuovo pronostico') : ''}
    <div class="side-user"><span class="avatar small alt">${esc((user.name || '?').slice(0,1).toUpperCase())}</span>
      <span class="chatitem-main"><b>${esc(user.name)}</b><small>${isAdmin ? 'Amministratore' : esc(USER_STATUSES[user.status] || '')}</small></span>
      <form class="inline" method="post" action="/esci">${csrfField(user)}<button class="iconbtn" type="submit" title="Esci">⏻</button></form></div>`
    : `${sideItem('/accedi', '🔑', 'Accedi')}${sideItem('/registrati', '✉️', 'Registrati gratis')}`;
  return `<!doctype html><html lang="it"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · Spaccabolla</title>
<link rel="icon" href="/favicon.ico" sizes="any"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="stylesheet" href="/style.css?v=6"><script src="/app.js?v=6" defer></script></head><body>
<div class="shell">
<aside class="sidebar"><a class="logo" href="/">Spacca<span>bolla</span></a><nav class="chatlist">${sidebar}</nav></aside>
<div class="pane"><main>${body}</main>
<footer><span class="age">18+</span><strong>Gioca responsabilmente.</strong>
I pronostici sono opinioni e analisi, non garanzie di vincita: nessun pronostico è una certezza e si può perdere denaro.
Non scommettere mai più di quanto puoi permetterti di perdere. Vietato ai minori di 18 anni.</footer>
</div></div>
</body></html>`;
}
function send(res, status, html) {
  res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; style-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'" });
  res.end(html);
}
const redirect = (res, to) => { res.writeHead(303, { Location: to }); res.end(); };
const errPage = async (res, user, status, msg) => send(res, status, await layout(user, 'Errore', `<div class="alert error">${esc(msg)}</div><p><a href="/">Torna alla home</a></p>`));

function reactionBar(p, user) {
  const counts = p.reaction_counts || {};
  const mine = p.my_reactions || new Set();
  return `<div class="reactions">${REACTION_EMOJIS.map(e => `
    <form class="inline" method="post" action="/pronostici/${p.id}/reazione">${csrfField(user)}
    <input type="hidden" name="emoji" value="${e}">
    <button type="submit" class="reaction${mine.has(e) ? ' mine' : ''}" title="Reagisci con ${e}">${e}${counts[e] ? ` <b>${counts[e]}</b>` : ''}</button></form>`).join('')}
  </div>`;
}
function pickCard(p, user) {
  const when = romeParts(p.created_at);
  const statusIcon = { vinto:'✅', perso:'❌', rimborsato:'↩️', in_attesa:'⏳' }[p.status] || '';
  return `<article class="post" id="post-${p.id}">
  ${p.pinned ? '<div class="pinned-tag">📌 Messaggio fissato</div>' : ''}
  ${p.has_photo ? `<img class="post-photo" src="/pronostici/${p.id}/foto" alt="Foto allegata al pronostico" loading="lazy">` : ''}
  <div class="post-body">
  <div class="post-head"><span class="channel-name">Spaccabolla</span>
  ${p.match ? `<span class="badge">${esc(CATEGORIES[p.category] || p.category)}</span>
  <span class="badge ${esc(p.status)}">${statusIcon} ${esc(STATUSES[p.status] || p.status)}</span>` : ''}</div>
  ${p.match ? `<h3>${esc(p.match)}</h3>
  <div class="muted">${esc(p.competition)}${p.competition ? ' · ' : ''}🕘 ${esc(fmtKickoff(p.kickoff_at))}</div>` : ''}
  ${p.pick ? `<p class="pick">${esc(p.pick)} ${p.odds != null ? `<span class="odds">@ ${fmtOdds(p.odds)}</span>` : ''}
  ${p.stake_units != null ? `<span class="muted">· stake ${fmtNum(p.stake_units)} unità</span>` : ''}</p>` : ''}
  ${p.final_score ? `<p>Risultato finale: <strong>${esc(p.final_score)}</strong></p>` : ''}
  ${p.note ? `<p class="note">${esc(p.note).replace(/\n/g, '<br>')}</p>` : ''}
  <div class="post-meta"><span title="Visualizzazioni degli iscritti approvati">👁 ${p.views || 0}</span>
  <span>${when ? esc(when.time) : ''}</span></div>
  ${user ? reactionBar(p, user) : ''}</div>
  ${user && user.role === 'admin' ? `<div class="post-admin"><a class="btn small secondary" href="/admin/pronostici/${p.id}/modifica">✏️ Modifica</a><a class="btn small danger" href="/admin/pronostici/${p.id}/elimina">🗑 Elimina foto/post</a></div>` : ''}
  </article>`;
}
function channelHeader(user, subs) {
  return `<header class="channel-head"><a class="back" href="/" title="Indietro">‹</a>
  ${logoAvatar('')}
  <div class="channel-title"><b>Spaccabolla</b><small>${subs} iscritti · pronostici gratuiti · 18+</small></div>
  ${user && user.role === 'admin' ? '<a class="iconbtn" href="/admin" title="Utenti e richieste">👥</a>' : ''}
  </header>`;
}
function authForm(kind, error = '') {
  const isReg = kind === 'registrati';
  return `${error ? `<div class="alert error">${esc(error)}</div>` : ''}
  <section class="card auth-card"><div class="auth-avatar">${logoAvatar('big')}</div>
  <h1>${isReg ? 'Entra nel canale' : 'Bentornato nel canale'}</h1>
  <p class="muted">${isReg
    ? 'Per entrare devi inserire la tua <strong>email</strong> e scegliere una password. La registrazione è gratuita: Spacca approva la richiesta e solo dopo l\'approvazione vedrai il canale con i pronostici. Devi avere almeno 18 anni.'
    : 'Inserisci la <strong>email</strong> con cui ti sei registrato e la tua password per entrare nel canale.'}</p>
  <form method="post" action="/${kind}">
  <label for="email">📧 La tua email *</label><input id="email" name="email" type="email" required maxlength="160" autocomplete="email" placeholder="nome@esempio.it">
  ${isReg ? '<label for="name">Nome o nickname (facoltativo)</label><input id="name" name="name" maxlength="80" autocomplete="name" placeholder="Come vuoi apparire nel canale">' : ''}
  <label for="password">Password ${isReg ? '(minimo 8 caratteri)' : ''}</label>
  <input id="password" name="password" type="password" required minlength="8" autocomplete="${isReg ? 'new-password' : 'current-password'}">
  ${isReg ? '<label style="font-weight:400"><input type="checkbox" name="age18" value="1" required style="width:auto"> Confermo di avere almeno 18 anni</label>' : ''}
  <p><button class="btn" type="submit">${isReg ? 'Richiedi l\'accesso' : 'Accedi'}</button></p></form>
  <p class="muted">${isReg ? 'Hai già un account? <a href="/accedi">Accedi</a>' : 'Non hai un account? <a href="/registrati">Registrati gratis</a>'}</p></section>`;
}
function pickForm(user, p = {}, error = '') {
  const v = k => esc(p[k] ?? '');
  const opt = (obj, cur) => Object.entries(obj).map(([k, label]) =>
    `<option value="${k}"${cur === k ? ' selected' : ''}>${label}</option>`).join('');
  return `${error ? `<div class="alert error">${esc(error)}</div>` : ''}
  <section class="card"><h1>${p.id ? 'Modifica pronostico' : 'Nuovo pronostico'}</h1>
  <form method="post" enctype="multipart/form-data" action="${p.id ? `/admin/pronostici/${p.id}/modifica` : '/admin/pronostici/nuovo'}">${csrfField(user)}
  <label>Partita *</label><input name="match" required maxlength="160" value="${v('match')}" placeholder="Es. Atalanta - Napoli">
  <label>Competizione</label><input name="competition" maxlength="80" value="${v('competition')}" placeholder="Es. Serie A">
  <label>Data e ora di inizio</label><input name="kickoff_at" type="datetime-local" value="${v('kickoff_at')}">
  <label>Tipo di giocata</label><select name="category">${opt(CATEGORIES, p.category || 'singola')}</select>
  <label>Pronostico *</label><input name="pick" required maxlength="200" value="${v('pick')}" placeholder="Es. Over 2,5 gol">
  <label>Quota (es. 1,85)</label><input name="odds" inputmode="decimal" value="${p.odds != null ? fmtOdds(p.odds) : ''}">
  <label>Stake in unità (es. 1)</label><input name="stake_units" inputmode="decimal" value="${p.stake_units != null ? fmtNum(p.stake_units) : ''}">
  <label>Analisi</label><textarea name="note" rows="6" maxlength="2000">${v('note')}</textarea>
  <label>📷 Foto allegata (facoltativa, JPG/PNG/WebP/GIF, max 5 MB)</label>
  ${p.has_photo ? `<img class="post-photo preview" src="/pronostici/${p.id}/foto" alt="Foto attuale">
  <label style="font-weight:400"><input type="checkbox" name="remove_photo" value="1" style="width:auto"> Rimuovi la foto attuale</label>` : ''}
  <input class="photo-input" type="file" name="photo" accept="image/jpeg,image/png,image/webp,image/gif">
  <img class="post-photo preview photo-preview" alt="Anteprima foto" hidden>
  <label>Stato</label><select name="status">${opt(STATUSES, p.status || 'in_attesa')}</select>
  <label>Risultato finale</label><input name="final_score" maxlength="40" value="${v('final_score')}" placeholder="Es. 2-1">
  <label style="font-weight:400"><input type="checkbox" name="pinned" value="1" ${p.pinned ? 'checked' : ''} style="width:auto"> 📌 Fissa in alto nel canale</label>
  <p><button class="btn" type="submit">Salva pronostico</button> <a class="btn secondary" href="/admin/pronostici">Annulla</a></p>
  </form></section>`;
}
function parsePickForm(body) {
  const num = s => { const n = Number(String(s || '').trim().replace(',', '.')); return String(s || '').trim() === '' || !Number.isFinite(n) ? null : n; };
  const p = {
    match: String(body.match || '').trim().slice(0, 160),
    competition: String(body.competition || '').trim().slice(0, 80),
    kickoff_at: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(body.kickoff_at || '') ? body.kickoff_at.slice(0, 16) : null,
    category: CATEGORIES[body.category] ? body.category : 'singola',
    pick: String(body.pick || '').trim().slice(0, 200),
    odds: num(body.odds), stake_units: num(body.stake_units),
    note: String(body.note || '').trim().slice(0, 2000),
    status: STATUSES[body.status] ? body.status : 'in_attesa',
    final_score: String(body.final_score || '').trim().slice(0, 40) || null,
    pinned: body.pinned === '1' ? 1 : 0,
  };
  const isPost = p.category === 'altro' && !p.match && !p.pick; // post libero foto+descrizione tipo Telegram
  if (!isPost && (!p.match || !p.pick)) return { error: 'Partita e pronostico sono obbligatori.' };
  if (isPost && !p.note && !(body._photo && body._photo.data && body._photo.data.length))
    return { error: 'Scrivi una descrizione o allega una foto.' };
  if (p.odds != null && (p.odds < 1.01 || p.odds > 1000)) return { error: 'Quota non valida.' };
  if (p.stake_units != null && (p.stake_units < 0 || p.stake_units > 1000)) return { error: 'Stake non valido.' };
  let photo = null;
  if (body._photo && body._photo.data && body._photo.data.length) {
    if (body._photo.data.length > MAX_PHOTO_BYTES) return { error: 'Foto troppo grande: massimo 5 MB.' };
    const type = photoTypeOf(body._photo.data);
    if (!type) return { error: 'Formato foto non valido: usa JPG, PNG, WebP o GIF.' };
    photo = { data: body._photo.data, type };
  }
  return { p, photo, removePhoto: body.remove_photo === '1' };
}
const allPicks = () => all('SELECT p.id,p.match,p.competition,p.kickoff_at,p.category,p.pick,p.odds,p.stake_units,p.note,p.status,p.final_score,p.pinned,p.created_at,p.updated_at,(p.photo_data IS NOT NULL) AS has_photo FROM picks p ORDER BY COALESCE(p.kickoff_at, p.created_at) DESC, p.id DESC');
// feed del canale: cronologico (vecchi -> nuovi, come una chat), con viste/reazioni
async function feedPicks(user) {
  const picks = await all(`SELECT p.id,p.match,p.competition,p.kickoff_at,p.category,p.pick,p.odds,p.stake_units,p.note,p.status,p.final_score,p.pinned,p.created_at,p.updated_at,(p.photo_data IS NOT NULL) AS has_photo,
    (SELECT CAST(COUNT(*) AS INTEGER) FROM pick_views v WHERE v.pick_id=p.id) AS views
    FROM picks p ORDER BY p.created_at ASC, p.id ASC`);
  const counts = await all('SELECT pick_id, emoji, CAST(COUNT(*) AS INTEGER) n FROM reactions GROUP BY pick_id, emoji');
  const mine = user ? await all('SELECT pick_id, emoji FROM reactions WHERE user_id=?', [user.id]) : [];
  for (const p of picks) { p.reaction_counts = {}; p.my_reactions = new Set(); }
  const byId = new Map(picks.map(p => [p.id, p]));
  for (const r of counts) if (byId.has(r.pick_id)) byId.get(r.pick_id).reaction_counts[r.emoji] = r.n;
  for (const r of mine) if (byId.has(r.pick_id)) byId.get(r.pick_id).my_reactions.add(r.emoji);
  return picks;
}
// --- routes ---
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname.replace(/\/+$/, '') || '/';
    const user = await currentUser(req);
    const isAdmin = user && user.role === 'admin';
    const canSeePicks = user && user.status === 'approved';

    const STATIC_FILES = { '/style.css': 'text/css; charset=utf-8',
      '/app.js': 'text/javascript; charset=utf-8', '/logo.jpg': 'image/jpeg',
      '/favicon.ico': 'image/x-icon', '/apple-touch-icon.png': 'image/png' };
    if (STATIC_FILES[route] && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': STATIC_FILES[route],
        'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' });
      return res.end(fs.readFileSync(path.join(__dirname, 'public', route.slice(1))));
    }
    const photoRoute = route.match(/^\/pronostici\/(\d+)\/foto$/);
    if (photoRoute && req.method === 'GET') {
      if (!canSeePicks) return await errPage(res, user, 403, 'Solo gli iscritti approvati possono vedere le foto del canale.');
      const row = await one('SELECT photo_data, photo_type FROM picks WHERE id=?', [Number(photoRoute[1])]);
      if (!row || !row.photo_data) return await errPage(res, user, 404, 'Foto non trovata.');
      res.writeHead(200, { 'Content-Type': row.photo_type || 'application/octet-stream',
        'Content-Length': row.photo_data.length, 'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': 'inline', 'Cache-Control': 'private, max-age=3600' });
      return res.end(row.photo_data);
    }
    if (route === '/salute') { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"ok":true}'); }

    if (route === '/' && req.method === 'GET') {
      if (canSeePicks) return redirect(res, '/pronostici');
      if (user && user.status === 'pending') return send(res, 200, await layout(user, 'In attesa',
        `<section class="hero"><h1>Ci sei quasi, ${esc(user.name)} 👋</h1>
         <p>La tua richiesta è <strong>in attesa di approvazione</strong> da parte di Spacca.
         Appena viene approvata, accedendo con questa email vedrai tutti i pronostici gratuiti.</p></section>`));
      if (user && user.status === 'rejected') return send(res, 200, await layout(user, 'Accesso non approvato',
        `<section class="hero"><h1>Accesso non approvato</h1><p>Spacca non ha approvato questa richiesta.</p></section>`));
      return send(res, 200, await layout(user, 'Pronostici gratuiti',
        `<section class="hero"><div class="auth-avatar">${logoAvatar('big')}</div><h1>Spacca<span style="color:var(--accent)">bolla</span></h1>
         <p>I pronostici gratuiti di Spacca: singole, multiple, scalate, marcatori e risultati esatti,
         con analisi tecniche.</p>
         <p><a class="btn" href="/registrati">Registrati gratis</a> <a class="btn secondary" href="/accedi">Accedi</a></p>
         <p class="muted">Per entrare inserisci la tua email e registrati gratis: Spacca approva la richiesta, poi vedi il canale con i pronostici. Solo per maggiorenni.</p></section>`));
    }

    if ((route === '/registrati' || route === '/accedi') && req.method === 'GET') {
      if (user) return redirect(res, '/');
      return send(res, 200, await layout(null, route === '/registrati' ? 'Registrati' : 'Accedi', authForm(route.slice(1))));
    }
    if (route === '/registrati' && req.method === 'POST') {
      const b = await readBody(req);
      const email = normEmail(b.email), pw = String(b.password || '');
      const name = String(b.name || '').trim().slice(0, 80) || email.split('@')[0].slice(0, 80);
      const fail = async msg => send(res, 400, await layout(null, 'Registrati', authForm('registrati', msg)));
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return await fail('Per entrare devi inserire un indirizzo email valido.');
      if (pw.length < 8) return await fail('La password deve avere almeno 8 caratteri.');
      if (b.age18 !== '1') return await fail('Devi confermare di avere almeno 18 anni.');
      if (await one('SELECT id FROM users WHERE email=?', [email])) return await fail('Questa email è già registrata: prova ad accedere.');
      // Primo accesso admin senza ADMIN_PASSWORD: se l'email coincide con
      // ADMIN_EMAIL e non esiste ancora nessun admin, la registrazione
      // diventa admin approvato (Spacca si registra subito dopo il deploy).
      const adminEmail = normEmail(process.env.ADMIN_EMAIL);
      const claimAdmin = adminEmail && email === adminEmail &&
        !(await one("SELECT id FROM users WHERE role='admin'"));
      const info = claimAdmin
        ? await q("INSERT INTO users(email,name,pass_hash,role,status,approved_at) VALUES(?,?,?,'admin','approved',?) RETURNING id",
            [email, process.env.ADMIN_NAME || name, hashPassword(pw), nowUtc()])
        : await q("INSERT INTO users(email,name,pass_hash) VALUES(?,?,?) RETURNING id", [email, name, hashPassword(pw)]);
      await createSession(res, Number(info.lastInsertRowid));
      return redirect(res, '/');
    }
    if (route === '/accedi' && req.method === 'POST') {
      const b = await readBody(req);
      const email = normEmail(b.email), key = clientIp(req) + '|' + email;
      const fail = async msg => send(res, 401, await layout(null, 'Accedi', authForm('accedi', msg)));
      if (loginBlocked(key)) return await fail('Troppi tentativi: riprova tra 15 minuti.');
      const u = await one('SELECT * FROM users WHERE email=?', [email]);
      if (!u || !verifyPassword(String(b.password || ''), u.pass_hash)) { loginFailed(key); return await fail('Email o password non corretti.'); }
      loginFails.delete(key);
      await q('UPDATE users SET last_login_at=? WHERE id=?', [nowUtc(), u.id]);
      await createSession(res, u.id);
      return redirect(res, '/');
    }
    if (route === '/esci' && req.method === 'POST') {
      const b = await readBody(req);
      if (user && !checkCsrf(req, user, b)) return await errPage(res, user, 403, 'Richiesta non valida, riprova.');
      await destroySession(req, res); return redirect(res, '/');
    }

    if ((route === '/pronostici' || route === '/canale') && req.method === 'GET') {
      if (!user) return redirect(res, '/accedi');
      if (!canSeePicks) return redirect(res, '/');
      const searchQ = String(url.searchParams.get('q') || '').trim().slice(0, 80);
      const picks = await feedPicks(user);
      // conteggio visualizzazioni: solo iscritti approvati (non l'admin), una per utente per post
      if (user.role !== 'admin') {
        for (const p of picks) {
          const r = await q('INSERT INTO pick_views(pick_id,user_id) VALUES(?,?) ON CONFLICT DO NOTHING', [p.id, user.id]);
          if (r.rowCount) p.views = (p.views || 0) + 1;
        }
      }
      const matches = p => (!searchQ || [p.match, p.pick, p.note, p.competition].join(' ').toLowerCase().includes(searchQ.toLowerCase()));
      const shown = picks.filter(matches);
      const pinned = shown.filter(p => p.pinned);
      // feed cronologico con separatori di data, come in una chat
      let feed = '', lastDay = '';
      for (const p of shown) {
        const day = romeParts(p.created_at)?.date || '';
        if (day !== lastDay) { feed += `<div class="day-sep"><span>${esc(fmtDayLabel(day))}</span></div>`; lastDay = day; }
        feed += pickCard(p, user);
      }
      const composer = isAdmin ? `
        <form class="composer" method="post" enctype="multipart/form-data" action="/admin/pronostici/nuovo">${csrfField(user)}
        <input type="hidden" name="torna" value="canale">
        <input type="hidden" name="category" value="altro">
        <div class="composer-fields">
          <textarea name="note" rows="3" maxlength="2000" placeholder="Post"></textarea>
          <img class="post-photo preview photo-preview" alt="Anteprima foto" hidden>
          <label class="attach-btn">📷 Foto<input class="photo-input" type="file" name="photo" accept="image/jpeg,image/png,image/webp,image/gif" hidden></label>
        </div>
        <button class="sendbtn big" type="submit" title="Pubblica nel canale">➤</button></form>
        <p class="muted composer-hint">Post foto + descrizione · per partita, quota e stake usa <a href="/admin/pronostici/nuovo">il modulo pronostico completo</a>.</p>` : '';
      return send(res, 200, await layout(user, 'Canale Spaccabolla', `
        ${channelHeader(user, await subscriberCount())}
        <form class="searchbar" method="get" action="/pronostici">
          <input name="q" value="${esc(searchQ)}" placeholder="🔍 Cerca nel canale (partita, pronostico, analisi)…" autocomplete="off">
          <button class="btn small" type="submit">Cerca</button>
          ${searchQ ? '<a class="btn small secondary" href="/pronostici">Azzera</a>' : ''}</form>
        ${pinned.length ? `<section class="pinned-box"><h2>📌 Fissati in alto</h2>${pinned.map(p => pickCard(p, user)).join('')}</section>` : ''}
        <section class="feed">${feed || `<p class="muted empty-feed">${searchQ ? 'Nessun messaggio trovato con questi criteri.' : 'Ancora nessun pronostico nel canale.'}</p>`}</section>
        ${composer}`));
    }
    const reactionRoute = route.match(/^\/pronostici\/(\d+)\/reazione$/);
    if (reactionRoute && req.method === 'POST') {
      if (!canSeePicks) return await errPage(res, user, 403, 'Solo gli iscritti approvati possono reagire.');
      const b = await readBody(req);
      if (!checkCsrf(req, user, b)) return await errPage(res, user, 403, 'Richiesta non valida, riprova.');
      const emoji = REACTION_EMOJIS.includes(b.emoji) ? b.emoji : null;
      const pickId = Number(reactionRoute[1]);
      if (!emoji || !(await one('SELECT id FROM picks WHERE id=?', [pickId])))
        return await errPage(res, user, 400, 'Reazione non valida.');
      const existing = await one('SELECT 1 AS x FROM reactions WHERE pick_id=? AND user_id=? AND emoji=?', [pickId, user.id, emoji]);
      if (existing) await q('DELETE FROM reactions WHERE pick_id=? AND user_id=? AND emoji=?', [pickId, user.id, emoji]);
      else await q('INSERT INTO reactions(pick_id,user_id,emoji) VALUES(?,?,?)', [pickId, user.id, emoji]);
      return redirect(res, `/pronostici#post-${pickId}`);
    }
    // --- admin ---
    if (route.startsWith('/admin')) {
      if (!isAdmin) return await errPage(res, user, 403, 'Area riservata a Spacca.');
      if (route === '/admin' && req.method === 'GET') {
        const users = await all("SELECT * FROM users WHERE role='follower' ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, created_at DESC");
        const counts = { pending: 0, approved: 0, rejected: 0 };
        users.forEach(u => counts[u.status]++);
        const actionBtn = (u, action, label, cls='') =>
          `<form class="inline" method="post" action="/admin/utenti/${u.id}/${action}">${csrfField(user)}<button class="btn small ${cls}" type="submit">${label}</button></form>`;
        const rows = users.map(u => `<tr><td><strong>${esc(u.name)}</strong><br><span class="muted">${esc(u.email)}</span></td>
          <td><span class="badge ${esc(u.status)}">${esc(USER_STATUSES[u.status])}</span></td>
          <td>${esc((u.created_at || '').slice(0, 16))}</td><td>${esc((u.last_login_at || '—').slice(0, 16))}</td>
          <td><div class="row">${u.status !== 'approved' ? actionBtn(u, 'approva', 'Approva') : ''}
          ${u.status !== 'rejected' ? actionBtn(u, 'rifiuta', 'Rifiuta', 'danger') : ''}</div></td></tr>`).join('');
        return send(res, 200, await layout(user, 'Utenti', `<h1>Utenti registrati</h1>
          <p class="muted">${counts.pending} in attesa · ${counts.approved} approvati · ${counts.rejected} rifiutati</p>
          <div class="card tablewrap"><table><thead><tr><th>Utente</th><th>Stato</th><th>Registrato il</th><th>Ultimo accesso</th><th>Azioni</th></tr></thead>
          <tbody>${rows || '<tr><td colspan="5" class="muted">Nessun follower registrato per ora.</td></tr>'}</tbody></table></div>`));
      }
      const userAction = route.match(/^\/admin\/utenti\/(\d+)\/(approva|rifiuta)$/);
      if (userAction && req.method === 'POST') {
        const b = await readBody(req);
        if (!checkCsrf(req, user, b)) return await errPage(res, user, 403, 'Richiesta non valida, riprova.');
        const status = userAction[2] === 'approva' ? 'approved' : 'rejected';
        await q("UPDATE users SET status=?, approved_at=CASE WHEN ?='approved' THEN ? ELSE approved_at END WHERE id=? AND role='follower'",
          [status, status, nowUtc(), Number(userAction[1])]);
        return redirect(res, '/admin');
      }
      if (route === '/admin/pronostici' && req.method === 'GET') {
        const picks = await allPicks();
        const rows = picks.map(p => `<div class="card"><div class="row"><strong>${esc(p.match)}</strong>
          <span class="badge ${esc(p.status)}">${esc(STATUSES[p.status])}</span><span class="muted">${esc(fmtKickoff(p.kickoff_at))}</span><span class="spacer"></span>
          ${p.pinned ? '<span class="badge">📌 Fissato</span>' : ''}
          <form class="inline" method="post" action="/admin/pronostici/${p.id}/fissa">${csrfField(user)}<button class="btn small secondary" type="submit">${p.pinned ? '📌 Sfissa' : '📌 Fissa'}</button></form>
          <a class="btn small secondary" href="/admin/pronostici/${p.id}/modifica">Modifica</a>
          <form class="inline" method="post" action="/admin/pronostici/${p.id}/elimina" onsubmit="return confirm('Eliminare questo pronostico?')">${csrfField(user)}<button class="btn small danger" type="submit">Elimina</button></form></div>
          ${p.has_photo ? `<img class="post-photo preview" src="/pronostici/${p.id}/foto" alt="Foto allegata" loading="lazy">` : ''}
          <p class="pick">${esc(p.pick)} ${p.odds != null ? `<span class="odds">@ ${fmtOdds(p.odds)}</span>` : ''}</p>
          <div class="row">${Object.entries(STATUSES).map(([k, l]) =>
            `<form class="inline" method="post" action="/admin/pronostici/${p.id}/stato">${csrfField(user)}<input type="hidden" name="status" value="${k}"><button class="btn small secondary" type="submit">${l}</button></form>`).join('')}</div></div>`).join('');
        return send(res, 200, await layout(user, 'Gestione pronostici',
          `<div class="row"><h1>Pronostici pubblicati</h1><span class="spacer"></span><a class="btn" href="/admin/pronostici/nuovo">+ Nuovo pronostico</a></div>
           ${rows || '<p class="muted">Nessun pronostico pubblicato.</p>'}`));
      }
      if (route === '/admin/pronostici/nuovo' && req.method === 'GET')
        return send(res, 200, await layout(user, 'Nuovo pronostico', pickForm(user)));
      if (route === '/admin/pronostici/nuovo' && req.method === 'POST') {
        const b = await readBody(req);
        if (!checkCsrf(req, user, b)) return await errPage(res, user, 403, 'Richiesta non valida, riprova.');
        const { p, photo, error } = parsePickForm(b);
        if (error) return send(res, 400, await layout(user, 'Nuovo pronostico', pickForm(user, b, error)));
        const info = await q(`INSERT INTO picks(match,competition,kickoff_at,category,pick,odds,stake_units,note,status,final_score,pinned,photo_data,photo_type)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) RETURNING id`,
          [p.match, p.competition, p.kickoff_at, p.category, p.pick, p.odds, p.stake_units, p.note, p.status, p.final_score, p.pinned,
          photo ? photo.data : null, photo ? photo.type : null]);
        return redirect(res, b.torna === 'canale' ? `/pronostici#post-${info.lastInsertRowid}` : '/admin/pronostici');
      }
      const edit = route.match(/^\/admin\/pronostici\/(\d+)\/modifica$/);
      if (edit && req.method === 'GET') {
        const p = await one('SELECT id,match,competition,kickoff_at,category,pick,odds,stake_units,note,status,final_score,pinned,created_at,updated_at,(photo_data IS NOT NULL) AS has_photo FROM picks WHERE id=?', [Number(edit[1])]);
        if (!p) return await errPage(res, user, 404, 'Pronostico non trovato.');
        return send(res, 200, await layout(user, 'Modifica pronostico', pickForm(user, p)));
      }
      if (edit && req.method === 'POST') {
        const b = await readBody(req);
        if (!checkCsrf(req, user, b)) return await errPage(res, user, 403, 'Richiesta non valida, riprova.');
        const { p, photo, removePhoto, error } = parsePickForm(b);
        if (error) return send(res, 400, await layout(user, 'Modifica pronostico', pickForm(user, { ...b, id: edit[1] }, error)));
        const photoSql = photo ? ',photo_data=?,photo_type=?' : (removePhoto ? ',photo_data=NULL,photo_type=NULL' : '');
        const photoArgs = photo ? [photo.data, photo.type] : [];
        await q(`UPDATE picks SET match=?,competition=?,kickoff_at=?,category=?,pick=?,odds=?,stake_units=?,note=?,status=?,final_score=?,pinned=?${photoSql},updated_at=? WHERE id=?`,
          [p.match, p.competition, p.kickoff_at, p.category, p.pick, p.odds, p.stake_units, p.note, p.status, p.final_score, p.pinned, ...photoArgs, nowUtc(), Number(edit[1])]);
        return redirect(res, '/admin/pronostici');
      }
      const delPage = route.match(/^\/admin\/pronostici\/(\d+)\/elimina$/);
      if (delPage && req.method === 'GET') {
        return send(res, 200, await layout(user, 'Elimina post',
          `<section class="card"><h1>Eliminare questo post?</h1><p>La foto e il post spariscono dal canale per tutti.</p>
           <form method="post" action="/admin/pronostici/${delPage[1]}/elimina">${csrfField(user)}<input type="hidden" name="torna" value="canale">
           <button class="btn danger big" type="submit">🗑 Sì, elimina</button> <a class="btn secondary" href="/pronostici">Annulla</a></form></section>`));
      }
      const quick = route.match(/^\/admin\/pronostici\/(\d+)\/(stato|elimina|fissa)$/);
      if (quick && req.method === 'POST') {
        const b = await readBody(req);
        if (!checkCsrf(req, user, b)) return await errPage(res, user, 403, 'Richiesta non valida, riprova.');
        if (quick[2] === 'elimina') await q('DELETE FROM picks WHERE id=?', [Number(quick[1])]);
        else if (quick[2] === 'fissa') await q('UPDATE picks SET pinned=1-pinned WHERE id=?', [Number(quick[1])]);
        else if (STATUSES[b.status]) await q('UPDATE picks SET status=?,updated_at=? WHERE id=?', [b.status, nowUtc(), Number(quick[1])]);
        return redirect(res, b.torna === 'canale' ? `/pronostici#post-${quick[1]}` : '/admin/pronostici');
      }
    }
    return await errPage(res, user, 404, 'Pagina non trovata.');
  } catch (e) {
    if (e && e.code === 'TOO_LARGE')
      return await errPage(res, await currentUser(req).catch(() => null), 413, 'Foto troppo grande: massimo 5 MB.');
    console.error(e);
    if (!res.headersSent) send(res, 500, '<h1>Errore interno</h1><p>Riprova tra poco.</p>');
  }
});
if (require.main === module) {
  initDb().then(seedAdmin).then(() =>
    server.listen(PORT, HOST, () => console.log(`[spaccabolla] http://${HOST}:${PORT}`))
  ).catch(e => { console.error('[spaccabolla] Avvio fallito:', e.message); process.exit(1); });
}
module.exports = { server };
