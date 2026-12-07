// Grounded Body · Cloudflare Worker
// Static pages come from /public (Workers Static Assets). This Worker adds:
//   - header/footer includes for the HTML pages
//   - POST /api/request-info  -> saves a lead
//   - GET  /download/guide    -> the PDF, only after a submission
//   - /admin                  -> password-protected leads dashboard + CSV export
// Leads live in a SQLite-backed Durable Object (LeadStore). No database IDs to set up.
//
// Secrets / vars (Cloudflare dashboard > Worker > Settings > Variables and Secrets):
//   ADMIN_PASS (secret, required for /admin)   ADMIN_USER (var, default "Mason")

import { DurableObject } from 'cloudflare:workers';
import GUIDE_PDF from '../private/guide.pdf';

const PAGES = {
  '/': 'index.html', '/programs': 'programs.html', '/about': 'about.html',
  '/request-info': 'request-info.html', '/brand-kit': 'brand-kit.html',
};
const INTERESTS = { massage: 'Massage Therapy', meditation: 'Meditation', coaching: 'Somatic Coaching & Education' };
const SESSION_SECS = 12 * 60 * 60;
const GUIDE_SECS = 30 * 24 * 60 * 60;

// ---------------------------------------------------------------------------
// Durable Object: the leads database
// ---------------------------------------------------------------------------
export class LeadStore extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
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
      CREATE TABLE IF NOT EXISTS hits (key TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS idx_hits ON hits (key, at);
    `);
  }

  addLead({ name, phone, email, interest, source, userAgent }) {
    this.sql.exec('INSERT INTO submissions (name, phone, email, interest, source, user_agent) VALUES (?, ?, ?, ?, ?, ?)',
      name, phone, email, interest, source, userAgent);
  }

  list(search = '') {
    if (search) {
      const like = `%${search.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      return this.sql.exec(`SELECT * FROM submissions
        WHERE name LIKE ?1 ESCAPE '\\' OR email LIKE ?1 ESCAPE '\\' OR phone LIKE ?1 ESCAPE '\\'
        ORDER BY id DESC LIMIT 1000`, like).toArray();
    }
    return this.sql.exec('SELECT * FROM submissions ORDER BY id DESC LIMIT 1000').toArray();
  }

  all() {
    return this.sql.exec('SELECT * FROM submissions ORDER BY id ASC').toArray();
  }

  stats() {
    return this.sql.exec(`SELECT
        COUNT(*) AS total,
        COALESCE(SUM(created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-7 days')), 0) AS week,
        COALESCE(SUM(created_at >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')), 0) AS day
      FROM submissions`).one();
  }

  // Sliding-window rate limit. Returns true when the key is over its limit.
  limited(key, max, windowMs) {
    const now = Date.now();
    this.sql.exec('DELETE FROM hits WHERE at < ?', now - 24 * 60 * 60 * 1000);
    this.sql.exec('INSERT INTO hits (key, at) VALUES (?, ?)', key, now);
    const { n } = this.sql.exec('SELECT COUNT(*) AS n FROM hits WHERE key = ? AND at >= ?', key, now - windowMs).one();
    return n > max;
  }
}

const store = (env) => env.LEADS.get(env.LEADS.idFromName('main'));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
const enc = new TextEncoder();

const SECURITY = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Frame-Options': 'DENY',
};
function html(body, status = 200, headers = {}) {
  return new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY, ...headers } });
}
function json(obj, status = 200, headers = {}) {
  return new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY, ...headers } });
}
function redirect(location, headers = {}) {
  return new Response(null, { status: 303, headers: { Location: location, ...headers } });
}
function parseCookies(request) {
  const out = {};
  (request.headers.get('Cookie') || '').split(';').forEach((part) => {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  });
  return out;
}
function cookie(name, value, { maxAge, path = '/', sameSite = 'Lax' } = {}) {
  let c = `${name}=${encodeURIComponent(value)}; Path=${path}; HttpOnly; Secure; SameSite=${sameSite}`;
  if (maxAge !== undefined) c += `; Max-Age=${maxAge}`;
  return c;
}

async function hmac(secret, message) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return btoa(String.fromCharCode(...new Uint8Array(sig))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
async function safeEqual(a, b) {
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(String(a))),
    crypto.subtle.digest('SHA-256', enc.encode(String(b))),
  ]);
  return crypto.subtle.timingSafeEqual(ha, hb);
}
// Signing keys are derived from ADMIN_PASS, so there is only one secret to manage.
// Changing the password signs everyone out.
const signingSecret = (env, purpose) => `grounded-body:${purpose}:${env.ADMIN_PASS || 'no-admin-pass-set'}`;

async function makeToken(env, purpose, maxAgeSecs) {
  const exp = String(Date.now() + maxAgeSecs * 1000);
  return `${exp}.${await hmac(signingSecret(env, purpose), exp)}`;
}
async function validToken(env, purpose, token) {
  if (!token) return false;
  const [exp, sig] = token.split('.');
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  return safeEqual(sig, await hmac(signingSecret(env, purpose), exp));
}
const isAdmin = (env, request) => env.ADMIN_PASS ? validToken(env, 'admin', parseCookies(request).gb_admin) : Promise.resolve(false);
const ipOf = (request) => request.headers.get('CF-Connecting-IP') || 'unknown';

async function readBody(request, limit) {
  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > limit) throw new Error('too_large');
  const text = await request.text();
  if (text.length > limit) throw new Error('too_large');
  return text;
}

// ---------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------
async function asset(env, request, path) {
  const res = await env.ASSETS.fetch(new Request(new URL(path, request.url), { method: 'GET' }));
  if (!res.ok) throw new Error(`Missing asset ${path} (${res.status})`);
  return res.text();
}
async function renderPage(env, request, file) {
  const [page, header, footer] = await Promise.all([
    asset(env, request, `/${file}`),
    asset(env, request, '/partials/header.html'),
    asset(env, request, '/partials/footer.html'),
  ]);
  return page.replace('{{header}}', () => header).replace('{{footer}}', () => footer);
}
async function notFound(env, request) {
  const page = (await renderPage(env, request, 'index.html'))
    .replace(/<title>.*?<\/title>/, '<title>Page not found | Grounded Body</title>')
    .replace(/<main id="main">[\s\S]*<\/main>/, `<main id="main"><section class="hero page-hero"><div class="container hero-content"><span class="eyebrow">404</span><h1 class="h1">This path <em>leads nowhere.</em></h1><p class="lede">The page you're looking for has moved or never existed.</p><div class="hero-actions"><a class="btn btn-dark btn-lg" href="/">Back home</a><a class="btn btn-outline-ivory btn-lg" href="/programs">See programs</a></div></div></section></main>`);
  return html(page, 404);
}

const MARK = `<svg class="brand-mark" viewBox="215 205 1081 632" fill="none" aria-hidden="true"><path fill="currentColor" fill-rule="evenodd" d="M215 825 L542 407 L628 515 L858 217 L1296 825 Z M407 822 L714 552 L865 273 L794 580 L595 822 Z"/></svg>`;
const adminHead = (title) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${title} | Grounded Body Admin</title><link rel="icon" href="/assets/favicon.svg" type="image/svg+xml"><link rel="preconnect" href="https://fonts.googleapis.com"><link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,400;0,500;0,600;0,700;1,400;1,500;1,600&family=Figtree:wght@400;500;600;700&display=swap" rel="stylesheet"><link rel="stylesheet" href="/css/styles.css"></head>`;

function loginPage(error = '', notConfigured = false) {
  return `${adminHead('Sign in')}<body>
  <main class="login-wrap">
    <svg class="ridges" viewBox="0 0 1440 260" preserveAspectRatio="none" aria-hidden="true"><path fill="#C9A67F" d="M0 150 C110 118 190 70 300 92 C420 116 470 40 590 34 C700 28 760 96 860 110 C980 126 1040 70 1150 66 C1260 62 1350 104 1440 90 V260 H0Z"/><path fill="#6E4B2A" d="M0 190 C140 150 230 150 340 168 C470 188 540 120 660 118 C790 116 850 190 980 196 C1100 200 1200 150 1320 156 C1370 158 1410 168 1440 176 V260 H0Z"/></svg>
    <div class="form-card login-card">
      <span class="brand">${MARK}<span class="brand-text"><span class="brand-name">Grounded Body</span><span class="brand-sub">Admin</span></span></span>
      <h1 class="h3" style="font-size:2rem">Sign in</h1>
      ${notConfigured
        ? '<p class="admin-warning">Admin sign-in is turned off until an <code>ADMIN_PASS</code> secret is added in Cloudflare (Worker &gt; Settings &gt; Variables and Secrets).</p>'
        : `<p class="form-intro">View Request Info submissions.</p>
      <form class="form" method="post" action="/admin/login">
        <div class="field${error ? ' has-error' : ''}"><label for="u">Username</label><input id="u" name="username" autocomplete="username" required autofocus></div>
        <div class="field${error ? ' has-error' : ''}"><label for="p">Password</label><input id="p" name="password" type="password" autocomplete="current-password" required></div>
        ${error ? `<p class="form-status" role="alert">${esc(error)}</p>` : ''}
        <button class="btn btn-dark btn-lg" type="submit">Sign in</button>
      </form>`}
    </div>
  </main></body></html>`;
}

function dashboard(rows, s, search, weakPassword) {
  const tr = rows.map((r) => `<tr>
      <td>${r.id}</td>
      <td><time datetime="${esc(r.created_at)}">${esc(String(r.created_at).replace('T', ' ').slice(0, 16))} UTC</time></td>
      <td><strong>${esc(r.name)}</strong></td>
      <td><a href="tel:${esc(String(r.phone).replace(/[^\d+]/g, ''))}">${esc(r.phone)}</a></td>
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
    ${weakPassword ? '<p class="admin-warning"><strong>Heads up:</strong> your admin password is short or easy to guess. Set a stronger <code>ADMIN_PASS</code> secret in Cloudflare.</p>' : ''}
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

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------
async function handleSubmit(request, env) {
  if (!String(request.headers.get('Content-Type') || '').includes('application/json')) return json({ error: 'Unsupported content type.' }, 415);
  let body;
  try { body = JSON.parse(await readBody(request, 16 * 1024)); } catch { return json({ error: 'Invalid request.' }, 400); }

  // Honeypot: bots fill hidden fields. Pretend success, store nothing.
  if (body.website) return json({ ok: true, downloadUrl: '/download/guide' });

  const db = store(env);
  if (await db.limited(`submit:${ipOf(request)}`, 10, 60 * 60 * 1000)) return json({ error: 'Too many requests. Please try again later.' }, 429);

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
  if (Object.keys(errors).length) return json({ error: 'Please fix the highlighted fields.', errors }, 422);

  await db.addLead({ name, phone, email, interest, source, userAgent: clean(request.headers.get('User-Agent'), 300) });
  return json({ ok: true, downloadUrl: '/download/guide' }, 200, {
    'Set-Cookie': cookie('gb_guide', await makeToken(env, 'guide', GUIDE_SECS), { maxAge: GUIDE_SECS }),
  });
}

async function handleGuide(request, env) {
  if (!(await validToken(env, 'guide', parseCookies(request).gb_guide))) return redirect('/request-info');
  return new Response(GUIDE_PDF, {
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="Grounded-Body-Guide.pdf"',
      'Cache-Control': 'private, no-store',
      ...SECURITY,
    },
  });
}

async function handleLogin(request, env) {
  if (!env.ADMIN_PASS) return html(loginPage('', true), 503);
  if (await store(env).limited(`login:${ipOf(request)}`, 8, 15 * 60 * 1000)) return html(loginPage('Too many attempts. Try again in 15 minutes.'), 429);
  let form;
  try { form = new URLSearchParams(await readBody(request, 4096)); } catch { return html(loginPage('Invalid request.'), 400); }
  const user = (env.ADMIN_USER || 'Mason').toLowerCase();
  const [userOk, passOk] = await Promise.all([
    safeEqual(String(form.get('username') || '').trim().toLowerCase(), user),
    safeEqual(form.get('password') || '', env.ADMIN_PASS),
  ]);
  if (!(userOk && passOk)) return html(loginPage('That username and password did not match.'), 401);
  return redirect('/admin', { 'Set-Cookie': cookie('gb_admin', await makeToken(env, 'admin', SESSION_SECS), { maxAge: SESSION_SECS, path: '/admin', sameSite: 'Strict' }) });
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const p = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    const method = request.method;

    try {
      if (method === 'POST' && p === '/api/request-info') return handleSubmit(request, env);
      if (method === 'GET' && p === '/download/guide') return handleGuide(request, env);

      if (p === '/admin' && method === 'GET') {
        if (!env.ADMIN_PASS) return html(loginPage('', true), 503, { 'Cache-Control': 'no-store' });
        if (!(await isAdmin(env, request))) return html(loginPage(), 200, { 'Cache-Control': 'no-store' });
        const search = clean(url.searchParams.get('q'), 100);
        const db = store(env);
        const [rows, stats] = await Promise.all([db.list(search), db.stats()]);
        const weak = env.ADMIN_PASS.length < 12 || /^password/i.test(env.ADMIN_PASS);
        return html(dashboard(rows, stats, search, weak), 200, { 'Cache-Control': 'no-store' });
      }
      if (p === '/admin/login' && method === 'POST') return handleLogin(request, env);
      if (p === '/admin/logout' && method === 'POST') {
        return redirect('/admin', { 'Set-Cookie': cookie('gb_admin', '', { maxAge: 0, path: '/admin', sameSite: 'Strict' }) });
      }
      if (p === '/admin/export.csv' && method === 'GET') {
        if (!(await isAdmin(env, request))) return redirect('/admin');
        const stamp = new Date().toISOString().slice(0, 10);
        return new Response('﻿' + toCsv(await store(env).all()), {
          headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="grounded-body-leads-${stamp}.csv"`, 'Cache-Control': 'no-store', ...SECURITY },
        });
      }

      if (method === 'GET' || method === 'HEAD') {
        const pageKey = PAGES[p] ? p : (p.endsWith('.html') && PAGES['/' + p.slice(1, -5).replace(/^index$/, '')] ? '/' + p.slice(1, -5).replace(/^index$/, '') : null);
        if (pageKey) return html(await renderPage(env, request, PAGES[pageKey]));
        if (p.startsWith('/partials')) return notFound(env, request);
        const res = await env.ASSETS.fetch(request);
        if (res.status === 404) return notFound(env, request);
        return res;
      }
      return new Response('Method not allowed', { status: 405, headers: SECURITY });
    } catch (err) {
      console.error(err);
      if (p.startsWith('/api/')) return json({ error: 'Something went wrong. Please try again.' }, 500);
      return new Response('Something went wrong.', { status: 500, headers: SECURITY });
    }
  },
};
