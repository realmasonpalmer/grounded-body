// Grounded Body site server
// Zero dependencies: Node 22.13+ (node:http + built-in node:sqlite).
// Serves the site, stores Request Info submissions, gates the PDF,
// and provides a password-protected /admin dashboard.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, 'public');
const DATA = path.join(ROOT, 'data');
const GUIDE_PDF = path.join(ROOT, 'private', 'guide.pdf');

const PORT = Number(process.env.PORT) || 3000;
const ADMIN_USER = process.env.ADMIN_USER || 'Mason';
const ADMIN_PASS = process.env.ADMIN_PASS || 'password123';
const USING_DEFAULT_PASS = !process.env.ADMIN_PASS;
const SECURE_COOKIES = process.env.NODE_ENV === 'production';

// ---------- Database ----------
fs.mkdirSync(DATA, { recursive: true });
const db = new DatabaseSync(path.join(DATA, 'grounded-body.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS submissions (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    phone      TEXT NOT NULL,
    email      TEXT NOT NULL,
    interest   TEXT,
    source     TEXT,
    user_agent TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  );
  CREATE INDEX IF NOT EXISTS idx_submissions_created ON submissions (created_at);
  CREATE INDEX IF NOT EXISTS idx_submissions_email ON submissions (email);
`);
const q = {
  insert: db.prepare('INSERT INTO submissions (name, phone, email, interest, source, user_agent) VALUES (?, ?, ?, ?, ?, ?)'),
  all: db.prepare('SELECT * FROM submissions ORDER BY id DESC LIMIT 1000'),
  search: db.prepare(`SELECT * FROM submissions
    WHERE name LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\' OR phone LIKE ?1 ESCAPE '\\'
    ORDER BY id DESC LIMIT 1000`),
  stats: db.prepare(`SELECT
      COUNT(*) AS total,
      SUM(created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')) AS week,
      SUM(created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')) AS day
    FROM submissions`),
  exportAll: db.prepare('SELECT * FROM submissions ORDER BY id ASC'),
};

// Signing secret for the guide-download cookie, persisted across restarts
const secretFile = path.join(DATA, '.secret');
if (!fs.existsSync(secretFile)) fs.writeFileSync(secretFile, crypto.randomBytes(32).toString('hex'), { mode: 0o600 });
const SECRET = fs.readFileSync(secretFile, 'utf8').trim();

// ---------- Helpers ----------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.pdf': 'application/pdf', '.txt': 'text/plain; charset=utf-8',
};
const PAGES = {
  '/': 'index.html', '/programs': 'programs.html', '/about': 'about.html',
  '/request-info': 'request-info.html', '/brand-kit': 'brand-kit.html',
};
const INTERESTS = { massage: 'Massage Therapy', meditation: 'Meditation', coaching: 'Somatic Coaching & Education' };

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);

function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
}
function send(res, status, body, type = 'text/html; charset=utf-8', extra = {}) {
  res.writeHead(status, { 'Content-Type': type, ...extra });
  res.end(body);
}
function json(res, status, obj, extra = {}) {
  send(res, status, JSON.stringify(obj), 'application/json; charset=utf-8', { 'Cache-Control': 'no-store', ...extra });
}
function redirect(res, location, extra = {}) {
  res.writeHead(303, { Location: location, ...extra });
  res.end();
}
function parseCookies(req) {
  const out = {};
  (req.headers.cookie || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function cookie(name, value, { maxAge, path: p = '/', sameSite = 'Lax' } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=${p}; HttpOnly; SameSite=${sameSite}`;
  if (maxAge !== undefined) c += `; Max-Age=${maxAge}`;
  if (SECURE_COOKIES) c += '; Secure';
  return c;
}
function readBody(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
const safeEqual = (a, b) => {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
};
const ipOf = (req) => req.socket.remoteAddress || 'unknown';

// Simple in-memory rate limiter
function limiter(max, windowMs) {
  const hits = new Map();
  return (key) => {
    const now = Date.now();
    const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
    list.push(now);
    hits.set(key, list);
    return list.length > max;
  };
}
const submitLimited = limiter(10, 60 * 60 * 1000);
const loginLimited = limiter(8, 15 * 60 * 1000);

// ---------- Guide download token ----------
const sign = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function guideToken() {
  const exp = String(Date.now() + 30 * 24 * 60 * 60 * 1000);
  return `${exp}.${sign(exp)}`;
}
function validGuideToken(token) {
  if (!token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, sign(exp));
}

// ---------- Admin sessions ----------
const sessions = new Map(); // token -> expiresAt
const SESSION_MS = 12 * 60 * 60 * 1000;
function isAdmin(req) {
  const t = parseCookies(req).gb_admin;
  const exp = t && sessions.get(t);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(t); return false; }
  return true;
}

// ---------- Page rendering ----------
const partial = (name) => fs.readFileSync(path.join(PUBLIC, 'partials', `${name}.html`), 'utf8');
// Stamp asset URLs with file mtimes so browsers always load the latest CSS/JS
const ver = (rel) => Math.floor(fs.statSync(path.join(PUBLIC, rel)).mtimeMs).toString(36);
const versionAssets = (html) => html
  .replace('href="/css/styles.css"', `href="/css/styles.css?v=${ver('css/styles.css')}"`)
  .replace('src="/js/main.js"', `src="/js/main.js?v=${ver('js/main.js')}"`);
function renderPage(file) {
  return versionAssets(fs.readFileSync(path.join(PUBLIC, file), 'utf8')
    .replace('{{header}}', () => partial('header'))
    .replace('{{footer}}', () => partial('footer')));
}

const MARK = `<svg class="brand-mark" viewBox="215 205 1081 632" fill="none" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M215 825 L542 407 L628 515 L858 217 L1296 825 Z M407 822 L714 552 L865 273 L794 580 L595 822 Z"/></svg>`;
const adminHead = (title) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${title} | Grounded Body Admin</title><link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500;1,600&family=Figtree:wght@400;500;600;700&display=swap" rel="stylesheet"><link rel="stylesheet" href="/css/styles.css?v=${ver('css/styles.css')}"></head>`;

function loginPage(error = '') {
  return `${adminHead('Sign in')}<body>
  <main class="login-wrap">
    <svg class="ridges" viewBox="0 0 1440 260" preserveAspectRatio="none" aria-hidden="true"><path fill="#C9A67F" d="M0 150 C110 118 190 70 300 92 C420 116 470 40 590 34 C700 28 760 96 860 110 C980 126 1040 70 1150 66 C1260 62 1350 104 1440 90 V260 H0Z"/><path fill="#6E4B2A" d="M0 190 C140 150 230 150 340 168 C470 188 540 120 660 118 C790 116 850 190 980 196 C1100 200 1200 150 1320 156 C1370 158 1410 168 1440 176 V260 H0Z"/></svg>
    <div class="form-card login-card">
      <span class="brand">${MARK}<span class="brand-text"><span class="brand-name">Grounded Body</span><span class="brand-sub">Admin</span></span></span>
      <h1 class="h3" style="font-size:2rem">Sign in</h1>
      <p class="form-intro">View Request Info submissions.</p>
      <form class="form" method="post" action="/admin/login">
        <div class="field${error ? ' has-error' : ''}"><label for="u">Username</label><input id="u" name="username" autocomplete="username" required autofocus></div>
        <div class="field${error ? ' has-error' : ''}"><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required></div>
        ${error ? `<p class="form-status" role="alert">${esc(error)}</p>` : ''}
        <button class="btn btn-dark btn-lg" type="submit">Sign in</button>
      </form>
    </div>
  </main></body></html>`;
}

function dashboard(search) {
  const rows = search ? q.search.all(`%${search.replace(/[\\%_]/g, (c) => '\\' + c)}%`) : q.all.all();
  const s = q.stats.get();
  const tr = rows.map((r) => `<tr>
      <td>${r.id}</td>
      <td><time datetime="${esc(r.created_at)}">${esc(r.created_at.replace('T', ' ').slice(0, 16))} UTC</time></td>
      <td><strong>${esc(r.name)}</strong></td>
      <td><a href="tel:${esc(r.phone.replace(/[^\d+]/g, ''))}">${esc(r.phone)}</a></td>
      <td><a href="mailto:${esc(r.email)}">${esc(r.email)}</a></td>
      <td>${r.interest ? `<span class="tag ${esc(r.interest)}">${esc(INTERESTS[r.interest] || r.interest)}</span>` : '<span class="tag none">General</span>'}</td>
      <td>${esc(r.source || 'website')}</td>
    </tr>`).join('');

  return `${adminHead('Submissions')}<body class="admin-body">
  <header class="admin-bar"><div class="container">
    <a class="brand" href="/admin">${MARK}<span class="brand-text"><span class="brand-name">Grounded Body</span><span class="brand-sub">Admin</span></span></a>
    <form method="post" action="/admin/logout"><button class="btn btn-outline-ivory btn-sm" type="submit">Log out</button></form>
  </div></header>
  <main class="admin-main container">
    <div class="admin-title">
      <div><span class="eyebrow">Leads</span><h1 style="margin-top:.6rem">Request Info submissions</h1></div>
      <a class="btn btn-ginger btn-sm" href="/admin/export.csv">Export CSV</a>
    </div>
    ${USING_DEFAULT_PASS ? '<p class="admin-warning"><strong>Heads up:</strong> you are using the default admin password. Set <code>ADMIN_PASS</code> before this site goes live.</p>' : ''}
    <div class="stats">
      <div class="stat"><div class="stat-num">${s.total || 0}</div><div class="stat-label">Total leads</div></div>
      <div class="stat"><div class="stat-num">${s.week || 0}</div><div class="stat-label">Last 7 days</div></div>
      <div class="stat"><div class="stat-num">${s.day || 0}</div><div class="stat-label">Last 24 hours</div></div>
    </div>
    <div class="admin-tools">
      <form class="admin-search" method="get" action="/admin" role="search">
        <input name="q" value="${esc(search)}" placeholder="Search name, email or phone" aria-label="Search submissions">
        <button class="btn btn-dark btn-sm" type="submit">Search</button>
        ${search ? '<a class="btn btn-outline btn-sm" href="/admin">Clear</a>' : ''}
      </form>
      <span class="small muted">${rows.length} ${rows.length === 1 ? 'result' : 'results'}</span>
    </div>
    <div class="admin-table-wrap">
      ${rows.length ? `<table class="admin-table">
        <thead><tr><th>#</th><th>Received</th><th>Name</th><th>Phone</th><th>Email</th><th>Interest</th><th>Source</th></tr></thead>
        <tbody>${tr}</tbody></table>`
      : `<div class="admin-empty">${search ? 'No submissions match that search.' : 'No submissions yet. They will appear here as soon as someone requests info.'}</div>`}
    </div>
  </main>
  <script>
    document.querySelectorAll('time[datetime]').forEach(function (t) {
      var d = new Date(t.getAttribute('datetime'));
      if (!isNaN(d)) t.textContent = d.toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    });
  </script></body></html>`;
}

function toCsv(rows) {
  const cols = ['id', 'created_at', 'name', 'phone', 'email', 'interest', 'source'];
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`; // block spreadsheet formula injection
    return `"${s.replace(/"/g, '""')}"`;
  };
  return [cols.join(','), ...rows.map((r) => cols.map((c) => cell(r[c])).join(','))].join('\r\n');
}

// ---------- Handlers ----------
async function handleSubmit(req, res) {
  if (!String(req.headers['content-type'] || '').includes('application/json')) return json(res, 415, { error: 'Unsupported content type.' });
  let body;
  try { body = JSON.parse(await readBody(req)); } catch { return json(res, 400, { error: 'Invalid request.' }); }

  // Honeypot: bots fill hidden fields. Pretend success, store nothing.
  if (body.website) return json(res, 200, { ok: true, downloadUrl: '/download/guide' });
  if (submitLimited(ipOf(req))) return json(res, 429, { error: 'Too many requests. Please try again later.' });

  const name = clean(body.name, 100);
  const phone = clean(body.phone, 25).replace(/[^\d+()\-.\s]/g, '');
  const email = clean(body.email, 160).toLowerCase();
  const interest = INTERESTS[body.interest] ? body.interest : null;
  const source = clean(body.source, 80) || null;

  const errors = {};
  if (name.length < 2) errors.name = 'Please enter your name.';
  const digits = phone.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) errors.phone = 'Please enter a valid phone number.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) errors.email = 'Please enter a valid email address.';
  if (Object.keys(errors).length) return json(res, 422, { error: 'Please fix the highlighted fields.', errors });

  q.insert.run(name, phone, email, interest, source, clean(req.headers['user-agent'], 300));
  return json(res, 200, { ok: true, downloadUrl: '/download/guide' }, {
    'Set-Cookie': cookie('gb_guide', guideToken(), { maxAge: 30 * 24 * 60 * 60 }),
  });
}

function handleGuide(req, res) {
  if (!validGuideToken(parseCookies(req).gb_guide)) return redirect(res, '/request-info');
  if (!fs.existsSync(GUIDE_PDF)) return send(res, 404, 'Guide not found. Add it at private/guide.pdf.', 'text/plain; charset=utf-8');
  const stat = fs.statSync(GUIDE_PDF);
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Length': stat.size,
    'Content-Disposition': 'attachment; filename="Grounded-Body-Guide.pdf"',
    'Cache-Control': 'private, no-store',
  });
  fs.createReadStream(GUIDE_PDF).pipe(res);
}

async function handleLogin(req, res) {
  if (loginLimited(ipOf(req))) return send(res, 429, loginPage('Too many attempts. Try again in 15 minutes.'));
  let form;
  try { form = new URLSearchParams(await readBody(req, 4096)); } catch { return send(res, 400, loginPage('Invalid request.')); }
  const userOk = safeEqual(String(form.get('username') || '').trim().toLowerCase(), ADMIN_USER.toLowerCase());
  const passOk = safeEqual(form.get('password') || '', ADMIN_PASS);
  if (!(userOk && passOk)) return send(res, 401, loginPage('That username and password did not match.'));
  const token = crypto.randomBytes(32).toString('base64url');
  sessions.set(token, Date.now() + SESSION_MS);
  return redirect(res, '/admin', { 'Set-Cookie': cookie('gb_admin', token, { maxAge: SESSION_MS / 1000, path: '/admin', sameSite: 'Strict' }) });
}

function serveStatic(pathname, res) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return false; }
  if (decoded.includes('\0')) return false;
  const file = path.normalize(path.join(PUBLIC, decoded));
  if (!file.startsWith(PUBLIC + path.sep)) return false;
  if (file.startsWith(path.join(PUBLIC, 'partials'))) return false;
  const ext = path.extname(file).toLowerCase();
  if (!MIME[ext] || ext === '.html') return false;
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return false;
  res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
  return true;
}

function notFound(res) {
  const html = renderPage('index.html')
    .replace(/<title>.*?<\/title>/, '<title>Page not found | Grounded Body</title>')
    .replace(/<main id="main">[\s\S]*<\/main>/, `<main id="main"><section class="hero page-hero"><div class="container hero-content"><span class="eyebrow">404</span><h1 class="h1">This path <em>leads nowhere.</em></h1><p class="lede">The page you're looking for has moved or never existed.</p><div class="hero-actions"><a class="btn btn-dark btn-lg" href="/">Back home</a><a class="btn btn-outline-ivory btn-lg" href="/programs">See programs</a></div></div></section></main>`);
  send(res, 404, html);
}

// ---------- Router ----------
const server = http.createServer(async (req, res) => {
  securityHeaders(res);
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;

  try {
    if (req.method === 'POST' && p === '/api/request-info') return await handleSubmit(req, res);
    if (req.method === 'GET' && p === '/download/guide') return handleGuide(req, res);

    if (p === '/admin' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      return send(res, 200, isAdmin(req) ? dashboard(clean(url.searchParams.get('q'), 100)) : loginPage());
    }
    if (p === '/admin/login' && req.method === 'POST') return await handleLogin(req, res);
    if (p === '/admin/logout' && req.method === 'POST') {
      sessions.delete(parseCookies(req).gb_admin);
      return redirect(res, '/admin', { 'Set-Cookie': cookie('gb_admin', '', { maxAge: 0, path: '/admin', sameSite: 'Strict' }) });
    }
    if (p === '/admin/export.csv' && req.method === 'GET') {
      if (!isAdmin(req)) return redirect(res, '/admin');
      const stamp = new Date().toISOString().slice(0, 10);
      return send(res, 200, '﻿' + toCsv(q.exportAll.all()), 'text/csv; charset=utf-8', {
        'Content-Disposition': `attachment; filename="grounded-body-leads-${stamp}.csv"`, 'Cache-Control': 'no-store',
      });
    }

    if (req.method === 'GET' || req.method === 'HEAD') {
      const page = PAGES[p] || (p.endsWith('.html') && PAGES['/' + p.slice(1, -5)] ? PAGES['/' + p.slice(1, -5)] : null);
      if (page) return send(res, 200, renderPage(page));
      if (serveStatic(p, res)) return;
      return notFound(res);
    }
    send(res, 405, 'Method not allowed', 'text/plain; charset=utf-8');
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: 'Something went wrong. Please try again.' });
  }
});

server.listen(PORT, () => {
  console.log(`Grounded Body running at http://localhost:${PORT}`);
  console.log(`Admin: http://localhost:${PORT}/admin (user: ${ADMIN_USER})`);
  if (USING_DEFAULT_PASS) console.warn('WARNING: default admin password in use. Set ADMIN_PASS before deploying.');
  if (!fs.existsSync(GUIDE_PDF)) console.warn('WARNING: private/guide.pdf is missing. Downloads will 404 until it is added.');
});
