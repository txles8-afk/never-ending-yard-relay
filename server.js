// Relay backend for the TikTok LIVE destruction simulator.
//
//   TikFinity (streamer's PC) -> companion page/app -> THIS SERVER -> Roblox game server (long-poll)
//
// No dependencies: run with Node 18+.   GAME_KEY=<long random secret> PORT=8787 node server.js
// Put it behind HTTPS (Render, Railway, Fly.io, a VPS with Caddy/nginx - anything that gives you https://).
//
// Who can call what:
//   Roblox server  : POST /v1/sessions (needs x-game-key), POST /v1/sessions/:id/poll, DELETE /v1/sessions/:id (need the session token)
//   Companion      : POST /v1/pair (6-letter code), POST /v1/companion/events (needs the companion token)
// The game key never leaves the Roblox server and this backend. Streamers only ever see a one-time pairing code.

'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT || 8787);
const GAME_KEY = process.env.GAME_KEY || '';
const TRUST_PROXY = process.env.TRUST_PROXY === '1';      // set to 1 when a reverse proxy sets x-forwarded-for
if (GAME_KEY.length < 24) {
  console.error('Set GAME_KEY to a random secret of at least 24 characters, e.g.\n  node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"');
  process.exit(1);
}

const LIMITS = {
  body: 256 * 1024,          // bytes per request
  eventsPerPost: 200,
  queue: 5000,               // undelivered gifts kept per session
  seenIds: 20000,            // duplicate-protection window per session
  results: 1000,             // processed results kept for the companion to display
  sessionIdleMs: 15 * 60 * 1000,
  codeMs: 10 * 60 * 1000,
  pairPerMinute: 10,         // pairing attempts per IP
  sessionsPerMinute: 60,     // new sessions per IP (Roblox servers)
  eventsPerSecond: 150,      // per companion, burst 600
  eventsBurst: 600,
  maxWaitSec: 25,
};

const sessions = new Map();   // id -> session
const codes = new Map();      // pairing code -> session id
const companions = new Map(); // sha256(companion token) -> session id
const ipHits = new Map();     // "kind:ip" -> [timestamps]

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const token = (bytes) => crypto.randomBytes(bytes).toString('base64url');
const safeEqual = (a, b) => {
  const x = Buffer.from(sha(a)), y = Buffer.from(sha(b));
  return crypto.timingSafeEqual(x, y);
};
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
function newCode() {
  for (;;) {
    let c = '';
    for (const b of crypto.randomBytes(6)) c += CODE_ALPHABET[b % CODE_ALPHABET.length];
    if (!codes.has(c)) return c;
  }
}
function allow(kind, ip, perMinute) {
  const key = kind + ':' + ip, now = Date.now();
  const list = (ipHits.get(key) || []).filter((t) => now - t < 60000);
  if (list.length >= perMinute) { ipHits.set(key, list); return false; }
  list.push(now); ipHits.set(key, list); return true;
}
function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}
function send(res, status, obj, cors) {
  const body = JSON.stringify(obj);
  const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store' };
  if (cors) Object.assign(headers, CORS);
  res.writeHead(status, headers); res.end(body);
}
const CORS = {
  'Access-Control-Allow-Origin': '*',           // tokens are sent in headers, never cookies, so * is safe here
  'Access-Control-Allow-Headers': 'content-type, authorization',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > LIMITS.body) { reject(Object.assign(new Error('too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(Object.assign(new Error('bad json'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
const bearer = (req) => { const m = /^Bearer (.+)$/.exec(req.headers.authorization || ''); return m ? m[1] : ''; };
const text = (v, max) => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max) : '');
const int = (v, min, max, dflt) => { const n = Math.floor(Number(v)); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt; };

function companionState(s) {
  const online = !!s.companionSeen && Date.now() - s.companionSeen < 15000;
  return { paired: !!s.companionHash, online, tikfinity: online && !!s.tikfinity };
}
function wake(s) {
  if (!s.waiter) return;
  const w = s.waiter; s.waiter = null; clearTimeout(w.timer);
  respondPoll(s, w.res, w.after);
}
function respondPoll(s, res, after) {
  const events = s.events.filter((e) => e.seq > after).slice(0, 200);
  const cursor = events.length ? events[events.length - 1].seq : after;
  send(res, 200, { events, cursor, companion: companionState(s) });
}
function endSession(s) {
  if (s.waiter) { clearTimeout(s.waiter.timer); try { send(s.waiter.res, 404, { error: 'session ended' }); } catch {} s.waiter = null; }
  sessions.delete(s.id); codes.delete(s.code);
  if (s.companionHash) companions.delete(s.companionHash);
}

// ---- Roblox server endpoints -----------------------------------------------------------------
async function createSession(req, res) {
  const ip = clientIp(req);
  if (!safeEqual(req.headers['x-game-key'] || '', GAME_KEY)) return send(res, 401, { error: 'bad game key' });
  if (!allow('session', ip, LIMITS.sessionsPerMinute)) return send(res, 429, { error: 'slow down' });
  const body = await readJson(req);
  const sessionToken = token(32);
  const s = {
    id: token(12), tokenHash: sha(sessionToken), code: newCode(), codeExpires: Date.now() + LIMITS.codeMs,
    companionHash: null, companionSeen: 0, tikfinity: false, statusKey: '',
    events: [], seq: 0, seen: new Set(), seenOrder: [], results: [],
    waiter: null, lastPoll: Date.now(), bucket: LIMITS.eventsBurst, bucketAt: Date.now(),
    host: int(body.hostUserId, 0, 1e15, 0), jobId: text(body.jobId, 64),
  };
  sessions.set(s.id, s); codes.set(s.code, s.id);
  send(res, 200, { sessionId: s.id, sessionToken, pairingCode: s.code, expiresIn: LIMITS.codeMs / 1000 });
}
function authSession(req, res, id) {
  const s = sessions.get(id);
  if (!s) { send(res, 404, { error: 'no such session' }); return null; }
  if (!safeEqual(sha(bearer(req)), s.tokenHash)) { send(res, 401, { error: 'bad session token' }); return null; }
  return s;
}
async function poll(req, res, id) {
  const s = authSession(req, res, id); if (!s) return;
  const body = await readJson(req);
  s.lastPoll = Date.now();
  const after = int(body.after, 0, Number.MAX_SAFE_INTEGER, 0);
  s.events = s.events.filter((e) => e.seq > after);                 // everything up to the cursor was received
  if (Array.isArray(body.acks)) {
    for (const a of body.acks.slice(0, 500)) {
      if (!a || typeof a !== 'object') continue;
      s.results.push({ id: text(a.id, 96), ok: a.ok === true, result: text(a.result, 80) });
    }
    if (s.results.length > LIMITS.results) s.results.splice(0, s.results.length - LIMITS.results);
  }
  if (s.waiter) { const old = s.waiter; s.waiter = null; clearTimeout(old.timer); respondPoll(s, old.res, old.after); }
  if (s.events.length) return respondPoll(s, res, after);
  const waitMs = int(body.wait, 0, LIMITS.maxWaitSec, 20) * 1000;
  const key = JSON.stringify(companionState(s));
  if (waitMs === 0 || key !== s.statusKey) { s.statusKey = key; return respondPoll(s, res, after); }
  const waiter = { res, after, timer: setTimeout(() => { if (s.waiter === waiter) { s.waiter = null; respondPoll(s, res, after); } }, waitMs) };
  s.waiter = waiter;
  req.on('close', () => { if (s.waiter === waiter) { clearTimeout(waiter.timer); s.waiter = null; } });
}
function closeSession(req, res, id) {
  const s = authSession(req, res, id); if (!s) return;
  endSession(s); send(res, 200, { ok: true });
}

// ---- Companion endpoints -----------------------------------------------------------------------
async function pair(req, res) {
  const ip = clientIp(req);
  if (!allow('pair', ip, LIMITS.pairPerMinute)) return send(res, 429, { error: 'Too many tries. Wait a minute.' }, true);
  const body = await readJson(req);
  const code = text(body.code, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const s = sessions.get(codes.get(code));
  if (!s || s.companionHash || Date.now() > s.codeExpires) return send(res, 404, { error: 'That code is not valid. Press CONNECT in the game for a new one.' }, true);
  const companionToken = token(32);
  s.companionHash = sha(companionToken); s.companionSeen = Date.now();
  companions.set(s.companionHash, s.id); codes.delete(s.code);       // one use only
  wake(s);
  send(res, 200, { companionToken }, true);
}
async function companionEvents(req, res) {
  const s = sessions.get(companions.get(sha(bearer(req))));
  if (!s) return send(res, 401, { error: 'Not paired (the game session ended). Get a new code in the game.' }, true);
  const body = await readJson(req);
  const now = Date.now();
  s.companionSeen = now; s.tikfinity = body.tikfinity === true;
  s.bucket = Math.min(LIMITS.eventsBurst, s.bucket + ((now - s.bucketAt) / 1000) * LIMITS.eventsPerSecond); s.bucketAt = now;
  let accepted = 0, duplicates = 0, rejected = 0;
  const list = Array.isArray(body.events) ? body.events.slice(0, LIMITS.eventsPerPost) : [];
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') { rejected++; continue; }
    const id = text(raw.id, 96), gift = text(raw.gift, 40);
    if (!id || !gift) { rejected++; continue; }
    if (s.seen.has(id)) { duplicates++; continue; }
    if (s.bucket < 1 || s.events.length >= LIMITS.queue) { rejected++; continue; }
    s.bucket -= 1;
    s.seen.add(id); s.seenOrder.push(id);
    if (s.seenOrder.length > LIMITS.seenIds) s.seen.delete(s.seenOrder.shift());
    const user = text(raw.user, 40) || 'viewer';
    s.events.push({ seq: ++s.seq, id, gift, giftId: int(raw.giftId, 0, 1e12, 0), user, nick: text(raw.nick, 40) || user,
      coins: int(raw.coins, 0, 1e6, 0), count: int(raw.count, 1, 10000, 1), ts: now });
    accepted++;
  }
  const results = s.results.splice(0, 300);
  if (accepted || JSON.stringify(companionState(s)) !== s.statusKey) wake(s);
  send(res, 200, { accepted, duplicates, rejected, results, game: { online: now - s.lastPoll < 40000 } }, true);
}

// ---- static companion page ------------------------------------------------------------------------
const STATIC = { '/': ['companion.html', 'text/html; charset=utf-8'], '/normalize.js': ['normalize.js', 'text/javascript; charset=utf-8'] };
function serveStatic(res, entry) {
  fs.readFile(path.join(__dirname, entry[0]), (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': entry[1], 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
    res.end(data);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const fail = (e) => { if (!res.headersSent) send(res, e.status || 500, { error: e.status ? e.message : 'server error' }, true); if (!e.status) console.error(e); };
  try {
    if (req.method === 'OPTIONS') { res.writeHead(204, CORS); return res.end(); }
    if (req.method === 'GET' && STATIC[p]) return serveStatic(res, STATIC[p]);
    if (req.method === 'GET' && p === '/healthz') return send(res, 200, { ok: true, sessions: sessions.size });
    if (req.method === 'POST' && p === '/v1/sessions') return createSession(req, res).catch(fail);
    if (req.method === 'POST' && p === '/v1/pair') return pair(req, res).catch(fail);
    if (req.method === 'POST' && p === '/v1/companion/events') return companionEvents(req, res).catch(fail);
    const m = /^\/v1\/sessions\/([\w-]{8,40})(\/poll)?$/.exec(p);
    if (m && req.method === 'POST' && m[2]) return poll(req, res, m[1]).catch(fail);
    if (m && req.method === 'DELETE' && !m[2]) return closeSession(req, res, m[1]);
    send(res, 404, { error: 'not found' });
  } catch (e) { fail(e); }
});
server.keepAliveTimeout = 65000;
server.requestTimeout = 60000;

setInterval(() => {
  const now = Date.now();
  for (const s of sessions.values()) if (now - s.lastPoll > LIMITS.sessionIdleMs) endSession(s);
  for (const [k, list] of ipHits) { const keep = list.filter((t) => now - t < 60000); if (keep.length) ipHits.set(k, keep); else ipHits.delete(k); }
}, 30000).unref();

server.listen(PORT, () => console.log('relay listening on :' + PORT));
