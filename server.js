// My Desk server. No dependencies, Node 18+.
// Storage: Upstash Redis (REST) when UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN are set,
// otherwise a local ./data folder (fine for testing, but Render free wipes it on restart).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public'); // used while developing; the uploaded version serves flat files next to server.js
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const MAX_BODY = 1_200_000;      // bytes per request
const MAX_DOC = 950_000;         // characters per stored doc
const MAX_DOCS = 600;            // docs per account
const SESSION_DAYS = 30;

/* ---------- storage ---------- */
const mem = new Map();
const DATA_DIR = path.join(__dirname, 'data');
const fileKey = k => path.join(DATA_DIR, crypto.createHash('sha1').update(k).digest('hex') + '.json');

async function redis(cmd) {
  const r = await fetch(REDIS_URL, {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + REDIS_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify(cmd),
  });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
const PFX = 'qd:'; // keeps this app's keys separate if the database is shared with something else
const kv = {
  async mget(keys) {
    if (!keys.length) return [];
    if (REDIS_URL && REDIS_TOKEN) return redis(['MGET', ...keys.map(k => PFX + k)]);
    return Promise.all(keys.map(k => kv.get(k)));
  },
  async get(k) {
    k = PFX + k;
    if (REDIS_URL && REDIS_TOKEN) return redis(['GET', k]);
    try { return fs.readFileSync(fileKey(k), 'utf8'); } catch { return null; }
  },
  async set(k, v, ttlSec) {
    k = PFX + k;
    if (REDIS_URL && REDIS_TOKEN) return redis(ttlSec ? ['SET', k, v, 'EX', ttlSec] : ['SET', k, v]);
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(fileKey(k), v);
  },
  async del(k) {
    k = PFX + k;
    if (REDIS_URL && REDIS_TOKEN) return redis(['DEL', k]);
    try { fs.unlinkSync(fileKey(k)); } catch {}
  },
};
const getJSON = async k => { const v = await kv.get(k); try { return v ? JSON.parse(v) : null; } catch { return null; } };

/* ---------- helpers ---------- */
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{1,23}$/;
const DOC_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const lower = s => String(s).trim().toLowerCase();

function hashPw(pw, salt) {
  return crypto.scryptSync(pw, salt, 64).toString('hex');
}
function safeEq(a, b) {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('too big'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function send(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(body);
}
function cookieOf(req, name) {
  const m = (req.headers.cookie || '').split(/;\s*/).find(c => c.startsWith(name + '='));
  return m ? decodeURIComponent(m.slice(name.length + 1)) : null;
}
function sessionCookie(req, token, maxAge) {
  const secure = (req.headers['x-forwarded-proto'] || '').includes('https') ? '; Secure' : '';
  return `desk_sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

/* ---------- rate limit (in memory) ---------- */
const hits = new Map();
function limited(key, max, windowMs) {
  const now = Date.now();
  const arr = (hits.get(key) || []).filter(t => now - t < windowMs);
  arr.push(now); hits.set(key, arr);
  if (hits.size > 5000) for (const [k, v] of hits) if (!v.length || now - v[v.length - 1] > windowMs) hits.delete(k);
  return arr.length > max;
}
const ipOf = req => (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

/* ---------- auth ---------- */
async function userFromReq(req) {
  const tok = cookieOf(req, 'desk_sid');
  if (!tok || !/^[a-f0-9]{64}$/.test(tok)) return null;
  const s = await getJSON('s:' + tok);
  if (!s) return null;
  const u = await getJSON('u:' + s.u);
  return u ? { key: s.u, name: u.name, tok } : null;
}
async function startSession(req, res, key, name, status = 200) {
  const tok = crypto.randomBytes(32).toString('hex');
  await kv.set('s:' + tok, JSON.stringify({ u: key }), SESSION_DAYS * 86400);
  send(res, status, { ok: true, name }, { 'Set-Cookie': sessionCookie(req, tok, SESSION_DAYS * 86400) });
}

/* ---------- api ---------- */
async function api(req, res, url) {
  const route = url.pathname.slice(5); // after /api/
  const ip = ipOf(req);

  if (route === 'signup' && req.method === 'POST') {
    if (limited('su:' + ip, 8, 3600_000)) return send(res, 429, { error: 'Too many sign-ups from here. Try later.' });
    const b = await readBody(req);
    const name = String(b.name || '').trim(), pw = String(b.password || '');
    if (!NAME_RE.test(name)) return send(res, 400, { error: 'Name: 2 to 24 letters, numbers, spaces, . _ -' });
    if (pw.length < 6 || pw.length > 100) return send(res, 400, { error: 'Password must be 6 to 100 characters.' });
    const key = lower(name);
    if (await kv.get('u:' + key)) return send(res, 409, { error: 'That name is taken.' });
    const salt = crypto.randomBytes(16).toString('hex');
    await kv.set('u:' + key, JSON.stringify({ name, salt, hash: hashPw(pw, salt), created: Date.now() }));
    return startSession(req, res, key, name, 201);
  }

  if (route === 'login' && req.method === 'POST') {
    const b = await readBody(req);
    const name = String(b.name || '').trim(), pw = String(b.password || '');
    const key = lower(name);
    if (limited('li:' + ip + ':' + key, 8, 600_000)) return send(res, 429, { error: 'Too many tries. Wait a few minutes.' });
    const u = await getJSON('u:' + key);
    // run the hash either way so timing does not reveal which names exist
    const salt = u ? u.salt : 'x'.repeat(32);
    const h = hashPw(pw.slice(0, 100), salt);
    if (!u || !safeEq(h, u.hash)) return send(res, 401, { error: 'Wrong name or password.' });
    return startSession(req, res, key, u.name);
  }

  if (route === 'logout' && req.method === 'POST') {
    const tok = cookieOf(req, 'desk_sid');
    if (tok && /^[a-f0-9]{64}$/.test(tok)) await kv.del('s:' + tok);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  const me = await userFromReq(req);
  if (route === 'me') return send(res, 200, me ? { name: me.name } : { name: null });
  if (!me) return send(res, 401, { error: 'Please sign in.' });

  const idxKey = 'i:' + me.key;
  const getIdx = async () => (await getJSON(idxKey)) || {};   // { docId: updatedAt }

  // everything small, in one request. Heavy docs start with "big-" and load on demand.
  if (route === 'bootstrap' && req.method === 'GET') {
    const idx = await getIdx();
    const docs = {};
    const ids = Object.keys(idx).filter(id => !id.startsWith('big-'));
    const vals = await kv.mget(ids.map(id => 'd:' + me.key + ':' + id));
    ids.forEach((id, i) => { try { if (vals[i] != null) docs[id] = JSON.parse(vals[i]); } catch {} });
    return send(res, 200, { name: me.name, docs, big: Object.keys(idx).filter(id => id.startsWith('big-')) });
  }

  const m = route.match(/^doc\/([^/]+)$/);
  if (m) {
    const id = m[1];
    if (!DOC_RE.test(id)) return send(res, 400, { error: 'Bad doc id.' });
    if (req.method === 'GET') {
      const v = await getJSON('d:' + me.key + ':' + id);
      return v === null ? send(res, 404, { error: 'Not found.' }) : send(res, 200, v);
    }
    if (req.method === 'PUT') {
      if (limited('w:' + me.key, 240, 60_000)) return send(res, 429, { error: 'Saving too fast. Slow down a moment.' });
      const b = await readBody(req);
      const text = JSON.stringify(b.v === undefined ? null : b.v);
      if (text.length > MAX_DOC) return send(res, 413, { error: 'That item is too large to save.' });
      const idx = await getIdx();
      if (!idx[id] && Object.keys(idx).length >= MAX_DOCS) return send(res, 409, { error: 'Desk is full. Delete something first.' });
      await kv.set('d:' + me.key + ':' + id, text);
      idx[id] = Date.now();
      await kv.set(idxKey, JSON.stringify(idx));
      return send(res, 200, { ok: true, at: idx[id] });
    }
    if (req.method === 'DELETE') {
      const idx = await getIdx();
      await kv.del('d:' + me.key + ':' + id);
      delete idx[id];
      await kv.set(idxKey, JSON.stringify(idx));
      return send(res, 200, { ok: true });
    }
  }

  if (route === 'password' && req.method === 'POST') {
    const b = await readBody(req);
    const u = await getJSON('u:' + me.key);
    if (!safeEq(hashPw(String(b.current || '').slice(0, 100), u.salt), u.hash)) return send(res, 401, { error: 'Current password is wrong.' });
    const np = String(b.next || '');
    if (np.length < 6 || np.length > 100) return send(res, 400, { error: 'New password must be 6 to 100 characters.' });
    u.salt = crypto.randomBytes(16).toString('hex'); u.hash = hashPw(np, u.salt);
    await kv.set('u:' + me.key, JSON.stringify(u));
    return send(res, 200, { ok: true });
  }

  if (route === 'account' && req.method === 'DELETE') {
    const b = await readBody(req);
    const u = await getJSON('u:' + me.key);
    if (!safeEq(hashPw(String(b.password || '').slice(0, 100), u.salt), u.hash)) return send(res, 401, { error: 'Password is wrong.' });
    const idx = await getIdx();
    for (const id of Object.keys(idx)) await kv.del('d:' + me.key + ':' + id);
    await kv.del(idxKey); await kv.del('u:' + me.key); await kv.del('s:' + me.tok);
    return send(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(req, '', 0) });
  }

  return send(res, 404, { error: 'Not found.' });
}

/* ---------- static ---------- */
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.json': 'application/json',
};
const SEC = {
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data: blob:; media-src 'self' blob: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};
const FLAT_OK = new Set(['index.html', 'style.css', 'app.js']);
function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p === '/') p = '/index.html';
  const hasPublic = fs.existsSync(PUBLIC);
  const base = hasPublic ? PUBLIC : __dirname;
  const file = path.normalize(path.join(base, p));
  if (!file.startsWith(base + path.sep) || (!hasPublic && !FLAT_OK.has(path.relative(base, file)))) {
    res.writeHead(404, { 'Content-Type': 'text/plain', ...SEC }); return res.end('Not found');
  }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404, { 'Content-Type': 'text/plain', ...SEC }); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache', ...SEC });
    res.end(data);
  });
}

/* ---------- server ---------- */
http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://x');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); return res.end(); }
    serveStatic(req, res, url);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) console.error(e);
    if (!res.headersSent) send(res, status, { error: status === 413 ? 'Too large.' : status === 400 ? 'Bad request.' : 'Server hiccup. Try again.' });
  }
}).listen(PORT, () => {
  console.log('My Desk running on port ' + PORT + ' | storage: ' + (REDIS_URL && REDIS_TOKEN ? 'Upstash Redis' : 'local files (temporary)'));
});
