import QRCode from 'qrcode/lib/browser.js';
import { parseUA } from './ua.js';

const RESERVED = new Set(['admin', 'api', 'q', 'assets', 'health', 'favicon.ico', 'robots.txt']);
const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const HOST_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
const SESSION_COOKIE = 'lt_session';
const SESSION_DAYS = 30;
// Kept modest so a login stays within the Workers free-plan CPU budget. Stored per hash, so it can be raised later.
const PBKDF2_ITERATIONS = 30000;
const MAX_LOGIN_FAILURES = 10; // per username per 15 minutes

// ---------- small helpers ----------
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
const err = (message, status = 400) => json({ error: message }, status);
const nowIso = () => new Date().toISOString();
const hexColor = (v, fallback) => (/^#?[0-9a-fA-F]{6}$/.test(v || '') ? '#' + v.replace('#', '') : fallback);
const intOrNull = (v) => (v === null || v === undefined || v === '' ? null : Number.isInteger(Number(v)) ? Number(v) : NaN);

const primaryHost = (env) => new URL(env.BASE_URL || 'https://links.naavcaptured.com').hostname.toLowerCase();
const isDevHost = (host) => host === 'localhost' || host === '127.0.0.1' || host.endsWith('.workers.dev');

function randomSlug(len = 6) {
  const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (const b of crypto.getRandomValues(new Uint8Array(len))) s += chars[b % chars.length];
  return s;
}

function normalizeUrl(input) {
  let str = String(input || '').trim();
  if (!str) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(str)) str = 'https://' + str;
  try {
    const u = new URL(str);
    return ['http:', 'https:'].includes(u.protocol) ? u.toString() : null;
  } catch {
    return null;
  }
}

function normalizeHost(input) {
  let s = String(input || '').trim().toLowerCase();
  s = s.replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/\.$/, '');
  return HOST_RE.test(s) ? s : null;
}

function slugProblem(slug) {
  if (!SLUG_RE.test(slug)) return 'Use letters, numbers, - and _ only (max 64).';
  if (RESERVED.has(slug.toLowerCase())) return `"${slug}" is reserved.`;
  return null;
}

const b64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function timingSafeEqual(a, b) {
  const x = typeof a === 'string' ? new TextEncoder().encode(a) : a;
  const y = typeof b === 'string' ? new TextEncoder().encode(b) : b;
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

async function pbkdf2(password, salt, iterations) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256));
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return `pbkdf2$${PBKDF2_ITERATIONS}$${b64(salt)}$${b64(await pbkdf2(password, salt, PBKDF2_ITERATIONS))}`;
}

async function verifyPassword(password, stored) {
  const [scheme, iter, salt, hash] = String(stored || '').split('$');
  if (scheme !== 'pbkdf2') return false;
  return timingSafeEqual(await pbkdf2(password, unb64(salt), Number(iter)), unb64(hash));
}

function getCookie(request, name) {
  for (const part of (request.headers.get('cookie') || '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return null;
}

const sessionCookie = (token, maxAge) =>
  `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;

const notFoundPage = (message = 'This link does not exist.') => new Response(
  '<!doctype html><meta name="viewport" content="width=device-width"><title>Not found</title>' +
  '<body style="font-family:system-ui;display:grid;place-items:center;height:90vh;color:#333">' +
  `<div style="text-align:center"><h1>Link not found</h1><p>${message}</p></div>`,
  { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
);

// ---------- auth ----------
const builtinAdmin = (env) => ({ id: 0, username: env.ADMIN_USER || 'admin', role: 'admin', client_id: null, builtin: true });

async function currentUser(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const s = await env.DB.prepare('SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(await sha256Hex(token), nowIso()).first();
  if (!s) return null;
  if (s.user_id === 0) return env.ADMIN_PASSWORD ? builtinAdmin(env) : null;
  return env.DB.prepare('SELECT id, username, role, client_id FROM users WHERE id = ?').bind(s.user_id).first();
}

async function login(request, env) {
  const b = await readJson(request);
  const username = String(b.username || '').trim();
  const password = String(b.password || '');
  if (!username || !password) return err('Enter your username and password.');

  const since = new Date(Date.now() - 15 * 60000).toISOString();
  const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM login_failures WHERE username = ? AND ts > ?').bind(username, since).first();
  if (n >= MAX_LOGIN_FAILURES) return err('Too many failed attempts. Try again in 15 minutes.', 429);

  let userId = null;
  const adminUser = env.ADMIN_USER || 'admin';
  if (env.ADMIN_PASSWORD && username.toLowerCase() === adminUser.toLowerCase()) {
    if (timingSafeEqual(password, env.ADMIN_PASSWORD)) userId = 0;
  } else {
    const u = await env.DB.prepare('SELECT id, password_hash FROM users WHERE username = ?').bind(username).first();
    if (u && (await verifyPassword(password, u.password_hash))) userId = u.id;
  }

  if (userId === null) {
    await env.DB.prepare('INSERT INTO login_failures (username) VALUES (?)').bind(username).run();
    return err('Wrong username or password.', 401);
  }

  const token = b64(crypto.getRandomValues(new Uint8Array(32))).replace(/[+/=]/g, (c) => ({ '+': '-', '/': '_', '=': '' }[c]));
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000).toISOString();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM login_failures WHERE username = ? OR ts < ?').bind(username, since),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(nowIso()),
    env.DB.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)').bind(await sha256Hex(token), userId, expires),
  ]);
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(token, SESSION_DAYS * 86400) });
}

async function logout(request, env) {
  const token = getCookie(request, SESSION_COOKIE);
  if (token) await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await sha256Hex(token)).run();
  return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0) });
}

async function readJson(request) {
  try { return await request.json(); } catch { return {}; }
}

// ---------- tenancy ----------
async function visibleDomains(env, user) {
  const sql = `SELECT d.*, c.name AS client_name FROM domains d LEFT JOIN clients c ON c.id = d.client_id`;
  const res = user.role === 'admin'
    ? await env.DB.prepare(`${sql} ORDER BY d.hostname`).all()
    : await env.DB.prepare(`${sql} WHERE d.client_id = ? ORDER BY d.hostname`).bind(user.client_id).all();
  return res.results;
}

const decorateLink = (l) => ({ ...l, short_url: `https://${l.hostname}/${l.slug}`, qr_url: `https://${l.hostname}/q/${l.slug}` });

async function getLinkForUser(env, user, id) {
  const link = await env.DB.prepare(`
    SELECT l.*, d.hostname, d.client_id, c.name AS client_name
    FROM links l JOIN domains d ON d.id = l.domain_id LEFT JOIN clients c ON c.id = d.client_id
    WHERE l.id = ?`).bind(id).first();
  if (!link) return null;
  if (user.role !== 'admin' && link.client_id !== user.client_id) return null;
  return link;
}

async function uniqueRandomSlug(env, domainId) {
  for (;;) {
    const slug = randomSlug();
    if (!(await env.DB.prepare('SELECT 1 FROM links WHERE domain_id = ? AND slug = ?').bind(domainId, slug).first())) return slug;
  }
}

// ---------- tracking ----------
async function track(env, link, source, request) {
  const ua = request.headers.get('user-agent') || '';
  const { device, os, browser } = parseUA(ua);
  const ip = request.headers.get('cf-connecting-ip') || '';
  const day = new Date().toISOString().slice(0, 10);
  // Daily-rotating salted hash: counts unique visitors without storing IP addresses.
  const visitor = (await sha256Hex(`${env.VISITOR_SALT || ''}|${day}|${ip}|${ua}`)).slice(0, 16);
  let referrer = request.headers.get('referer');
  if (referrer) { try { referrer = new URL(referrer).hostname; } catch { referrer = null; } }
  const cf = request.cf || {};
  const country = cf.country && cf.country !== 'XX' ? cf.country : null;
  await env.DB.prepare(
    `INSERT INTO events (link_id, source, referrer, device, browser, os, country, city, visitor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(link.id, source, referrer || null, device, browser, os, country, cf.city || null, visitor).run();
}

// ---------- API ----------
async function handleApi(request, env, path, url) {
  const method = request.method;

  if (path === '/api/login' && method === 'POST') return login(request, env);
  if (path === '/api/logout' && method === 'POST') return logout(request, env);

  const user = await currentUser(request, env);
  if (!user) return err('Not signed in', 401);
  const isAdmin = user.role === 'admin';
  const adminOnly = () => (isAdmin ? null : err('Only the agency admin can do that.', 403));
  let m;

  // ----- me -----
  if (path === '/api/me' && method === 'GET') {
    const client = user.client_id ? await env.DB.prepare('SELECT id, name FROM clients WHERE id = ?').bind(user.client_id).first() : null;
    return json({ user, client, domains: await visibleDomains(env, user), primary_host: primaryHost(env), cname_target: env.SAAS_CNAME_TARGET || 'customers.naavcaptured.com' });
  }
  if (path === '/api/me/password' && method === 'POST') {
    if (user.builtin) return err('The agency admin password is the ADMIN_PASSWORD secret. Change it in Cloudflare.');
    const b = await readJson(request);
    const row = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(user.id).first();
    if (!(await verifyPassword(String(b.current || ''), row.password_hash))) return err('Current password is wrong.');
    if (String(b.password || '').length < 8) return err('New password must be at least 8 characters.');
    await env.DB.batch([
      env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(b.password), user.id),
      env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(user.id),
    ]);
    return logout(request, env);
  }

  // ----- slugs -----
  if (path === '/api/slug-available' || path === '/api/random-slug') {
    const domainId = Number(url.searchParams.get('domain_id'));
    const domains = await visibleDomains(env, user);
    if (!domains.some((d) => d.id === domainId)) return err('Pick a domain.', 400);
    if (path === '/api/random-slug') return json({ slug: await uniqueRandomSlug(env, domainId) });
    const slug = url.searchParams.get('slug') || '';
    const problem = slugProblem(slug);
    if (problem) return json({ available: false, reason: problem });
    const taken = await env.DB.prepare('SELECT 1 FROM links WHERE domain_id = ? AND slug = ?').bind(domainId, slug).first();
    return json(taken ? { available: false, reason: 'Already taken on this domain.' } : { available: true });
  }

  // ----- links -----
  if (path === '/api/links' && method === 'GET') {
    const where = [], binds = [];
    if (!isAdmin) { where.push('d.client_id = ?'); binds.push(user.client_id); }
    const clientFilter = url.searchParams.get('client_id');
    if (isAdmin && clientFilter === 'agency') where.push('d.client_id IS NULL');
    else if (isAdmin && clientFilter) { where.push('d.client_id = ?'); binds.push(Number(clientFilter)); }
    const domainFilter = url.searchParams.get('domain_id');
    if (domainFilter) { where.push('l.domain_id = ?'); binds.push(Number(domainFilter)); }
    const { results } = await env.DB.prepare(`
      SELECT l.*, d.hostname, d.client_id, c.name AS client_name,
        COALESCE(SUM(e.source = 'link'), 0) AS clicks,
        COALESCE(SUM(e.source = 'qr'), 0)   AS scans,
        COUNT(DISTINCT e.visitor)           AS unique_visitors,
        MAX(e.ts)                           AS last_event
      FROM links l
      JOIN domains d ON d.id = l.domain_id
      LEFT JOIN clients c ON c.id = d.client_id
      LEFT JOIN events e ON e.link_id = l.id
      ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
      GROUP BY l.id ORDER BY l.created_at DESC`).bind(...binds).all();
    return json(results.map(decorateLink));
  }

  if (path === '/api/links' && method === 'POST') {
    const b = await readJson(request);
    const domains = await visibleDomains(env, user);
    const domain = domains.find((d) => d.id === Number(b.domain_id)) || (domains.length === 1 && !b.domain_id ? domains[0] : null);
    if (!domain) return err('Pick a domain for this link.');
    const destination = normalizeUrl(b.destination);
    if (!destination) return err('Enter a valid http(s) URL.');
    const title = String(b.title || '').trim().slice(0, 200);
    let slug = String(b.slug || '').trim().replace(/^\/+/, '');
    if (slug) {
      const problem = slugProblem(slug);
      if (problem) return err(problem);
    } else {
      slug = await uniqueRandomSlug(env, domain.id);
    }
    let row;
    try {
      row = await env.DB.prepare('INSERT INTO links (domain_id, slug, destination, title) VALUES (?, ?, ?, ?) RETURNING id')
        .bind(domain.id, slug, destination, title).first();
    } catch (e) {
      if (String(e).includes('UNIQUE')) return err(`"${slug}" is already taken on ${domain.hostname}.`, 409);
      throw e;
    }
    return json(decorateLink(await getLinkForUser(env, user, row.id)), 201);
  }

  if ((m = path.match(/^\/api\/links\/(\d+)(\/stats|\/qr\.svg)?$/))) {
    const link = await getLinkForUser(env, user, Number(m[1]));
    if (!link) return err('Link not found', 404);
    const sub = m[2] || '';

    if (!sub && method === 'PATCH') {
      const b = await readJson(request);
      const destination = b.destination !== undefined ? normalizeUrl(b.destination) : link.destination;
      if (!destination) return err('Enter a valid http(s) URL.');
      const title = b.title !== undefined ? String(b.title).trim().slice(0, 200) : link.title;
      await env.DB.prepare('UPDATE links SET destination = ?, title = ? WHERE id = ?').bind(destination, title, link.id).run();
      return json(decorateLink(await getLinkForUser(env, user, link.id)));
    }
    if (!sub && method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM events WHERE link_id = ?').bind(link.id),
        env.DB.prepare('DELETE FROM links WHERE id = ?').bind(link.id),
      ]);
      return new Response(null, { status: 204 });
    }
    if (sub === '/stats') return json(await stats(env, link, url));
    if (sub === '/qr.svg') {
      const q = url.searchParams;
      const svg = await QRCode.toString(decorateLink(link).qr_url, {
        type: 'svg',
        errorCorrectionLevel: ['L', 'M', 'Q', 'H'].includes(q.get('ecc')) ? q.get('ecc') : 'M',
        margin: Math.min(Math.max(Number(q.get('margin') ?? 2), 0), 10),
        width: Math.min(Math.max(Number(q.get('size')) || 512, 128), 4096),
        color: { dark: hexColor(q.get('fg'), '#000000'), light: hexColor(q.get('bg'), '#ffffff') },
      });
      const headers = { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' };
      if (q.get('download')) headers['Content-Disposition'] = `attachment; filename="${link.hostname}-${link.slug}-qr.svg"`;
      return new Response(svg, { headers });
    }
  }

  // ----- domains -----
  if (path === '/api/domains' && method === 'GET') {
    const domains = await visibleDomains(env, user);
    const counts = await env.DB.prepare('SELECT domain_id, COUNT(*) AS n FROM links GROUP BY domain_id').all();
    const byId = new Map(counts.results.map((r) => [r.domain_id, r.n]));
    return json(domains.map((d) => ({ ...d, links: byId.get(d.id) || 0, primary: d.hostname === primaryHost(env) })));
  }
  if (path === '/api/domains' && method === 'POST') {
    const deny = adminOnly(); if (deny) return deny;
    const b = await readJson(request);
    const hostname = normalizeHost(b.hostname);
    if (!hostname) return err('Enter a hostname like go.clientbrand.com');
    const clientId = intOrNull(b.client_id);
    if (Number.isNaN(clientId)) return err('Invalid client.');
    if (clientId && !(await env.DB.prepare('SELECT 1 FROM clients WHERE id = ?').bind(clientId).first())) return err('Client not found.');
    const rootRedirect = b.root_redirect ? normalizeUrl(b.root_redirect) : null;
    if (b.root_redirect && !rootRedirect) return err('Homepage redirect must be a valid URL.');
    try {
      await env.DB.prepare('INSERT INTO domains (hostname, client_id, root_redirect) VALUES (?, ?, ?)').bind(hostname, clientId, rootRedirect).run();
    } catch (e) {
      if (String(e).includes('UNIQUE')) return err(`${hostname} is already added.`, 409);
      throw e;
    }
    return json({ ok: true, hostname }, 201);
  }
  if ((m = path.match(/^\/api\/domains\/(\d+)$/))) {
    const deny = adminOnly(); if (deny) return deny;
    const domain = await env.DB.prepare('SELECT * FROM domains WHERE id = ?').bind(Number(m[1])).first();
    if (!domain) return err('Domain not found', 404);
    if (method === 'PATCH') {
      const b = await readJson(request);
      let clientId = domain.client_id, rootRedirect = domain.root_redirect;
      if (b.client_id !== undefined) {
        clientId = intOrNull(b.client_id);
        if (Number.isNaN(clientId)) return err('Invalid client.');
        if (clientId && !(await env.DB.prepare('SELECT 1 FROM clients WHERE id = ?').bind(clientId).first())) return err('Client not found.');
      }
      if (b.root_redirect !== undefined) {
        rootRedirect = b.root_redirect ? normalizeUrl(b.root_redirect) : null;
        if (b.root_redirect && !rootRedirect) return err('Homepage redirect must be a valid URL.');
      }
      await env.DB.prepare('UPDATE domains SET client_id = ?, root_redirect = ? WHERE id = ?').bind(clientId, rootRedirect, domain.id).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      if (domain.hostname === primaryHost(env)) return err('The primary domain cannot be removed.');
      const { n } = await env.DB.prepare('SELECT COUNT(*) AS n FROM links WHERE domain_id = ?').bind(domain.id).first();
      if (n) return err(`Delete the ${n} link(s) on ${domain.hostname} first.`);
      await env.DB.prepare('DELETE FROM domains WHERE id = ?').bind(domain.id).run();
      return new Response(null, { status: 204 });
    }
  }

  // ----- clients -----
  if (path === '/api/clients' && method === 'GET') {
    const deny = adminOnly(); if (deny) return deny;
    const { results } = await env.DB.prepare(`
      SELECT c.*,
        (SELECT COUNT(*) FROM domains d WHERE d.client_id = c.id) AS domains,
        (SELECT COUNT(*) FROM users u WHERE u.client_id = c.id) AS users,
        (SELECT COUNT(*) FROM links l JOIN domains d ON d.id = l.domain_id WHERE d.client_id = c.id) AS links,
        (SELECT COUNT(*) FROM events e JOIN links l ON l.id = e.link_id JOIN domains d ON d.id = l.domain_id
          WHERE d.client_id = c.id AND e.source = 'link') AS clicks,
        (SELECT COUNT(*) FROM events e JOIN links l ON l.id = e.link_id JOIN domains d ON d.id = l.domain_id
          WHERE d.client_id = c.id AND e.source = 'qr') AS scans
      FROM clients c ORDER BY c.name COLLATE NOCASE`).all();
    return json(results);
  }
  if (path === '/api/clients' && method === 'POST') {
    const deny = adminOnly(); if (deny) return deny;
    const name = String((await readJson(request)).name || '').trim().slice(0, 100);
    if (!name) return err('Enter a client name.');
    const row = await env.DB.prepare('INSERT INTO clients (name) VALUES (?) RETURNING *').bind(name).first();
    return json(row, 201);
  }
  if ((m = path.match(/^\/api\/clients\/(\d+)$/))) {
    const deny = adminOnly(); if (deny) return deny;
    const id = Number(m[1]);
    if (!(await env.DB.prepare('SELECT 1 FROM clients WHERE id = ?').bind(id).first())) return err('Client not found', 404);
    if (method === 'PATCH') {
      const name = String((await readJson(request)).name || '').trim().slice(0, 100);
      if (!name) return err('Enter a client name.');
      await env.DB.prepare('UPDATE clients SET name = ? WHERE id = ?').bind(name, id).run();
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      const r = await env.DB.prepare(`SELECT (SELECT COUNT(*) FROM domains WHERE client_id = ?) AS d, (SELECT COUNT(*) FROM users WHERE client_id = ?) AS u`).bind(id, id).first();
      if (r.d || r.u) return err('Remove or reassign this client\'s domains and logins first.');
      await env.DB.prepare('DELETE FROM clients WHERE id = ?').bind(id).run();
      return new Response(null, { status: 204 });
    }
  }

  // ----- users -----
  if (path === '/api/users' && method === 'GET') {
    const deny = adminOnly(); if (deny) return deny;
    const { results } = await env.DB.prepare(`
      SELECT u.id, u.username, u.role, u.client_id, u.created_at, c.name AS client_name
      FROM users u LEFT JOIN clients c ON c.id = u.client_id ORDER BY u.username COLLATE NOCASE`).all();
    return json(results);
  }
  if (path === '/api/users' && method === 'POST') {
    const deny = adminOnly(); if (deny) return deny;
    const b = await readJson(request);
    const username = String(b.username || '').trim();
    if (!/^[a-zA-Z0-9._@-]{3,64}$/.test(username)) return err('Username: 3–64 letters, numbers, . _ @ or -');
    if (username.toLowerCase() === (env.ADMIN_USER || 'admin').toLowerCase()) return err('That username is reserved for the agency admin.');
    if (String(b.password || '').length < 8) return err('Password must be at least 8 characters.');
    const role = b.role === 'admin' ? 'admin' : 'client';
    const clientId = role === 'client' ? intOrNull(b.client_id) : null;
    if (role === 'client' && (!clientId || !(await env.DB.prepare('SELECT 1 FROM clients WHERE id = ?').bind(clientId).first()))) {
      return err('Pick which client this login belongs to.');
    }
    try {
      await env.DB.prepare('INSERT INTO users (username, password_hash, role, client_id) VALUES (?, ?, ?, ?)')
        .bind(username, await hashPassword(b.password), role, clientId).run();
    } catch (e) {
      if (String(e).includes('UNIQUE')) return err(`"${username}" already exists.`, 409);
      throw e;
    }
    return json({ ok: true }, 201);
  }
  if ((m = path.match(/^\/api\/users\/(\d+)$/))) {
    const deny = adminOnly(); if (deny) return deny;
    const id = Number(m[1]);
    if (!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ?').bind(id).first())) return err('User not found', 404);
    if (method === 'PATCH') {
      const b = await readJson(request);
      if (String(b.password || '').length < 8) return err('Password must be at least 8 characters.');
      await env.DB.batch([
        env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(b.password), id),
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
      ]);
      return json({ ok: true });
    }
    if (method === 'DELETE') {
      await env.DB.batch([
        env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(id),
        env.DB.prepare('DELETE FROM users WHERE id = ?').bind(id),
      ]);
      return new Response(null, { status: 204 });
    }
  }

  return err('Not found', 404);
}

async function stats(env, link, url) {
  const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 30, 1), 365);
  const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);
  const id = link.id;
  const breakdown = (col) => env.DB.prepare(`
    SELECT COALESCE(${col}, 'Unknown') AS label, COUNT(*) AS count
    FROM events WHERE link_id = ? GROUP BY label ORDER BY count DESC LIMIT 10`).bind(id);

  const [totals, daily, devices, browsers, os, countries, cities, referrers, recent] = await env.DB.batch([
    env.DB.prepare(`SELECT COALESCE(SUM(source='link'),0) AS clicks, COALESCE(SUM(source='qr'),0) AS scans,
                    COUNT(DISTINCT visitor) AS unique_visitors FROM events WHERE link_id = ?`).bind(id),
    env.DB.prepare(`SELECT substr(ts,1,10) AS day, COALESCE(SUM(source='link'),0) AS clicks, COALESCE(SUM(source='qr'),0) AS scans
                    FROM events WHERE link_id = ? AND substr(ts,1,10) >= ? GROUP BY day`).bind(id, since),
    breakdown('device'), breakdown('browser'), breakdown('os'), breakdown('country'), breakdown('city'), breakdown('referrer'),
    env.DB.prepare(`SELECT ts, source, device, browser, os, country, city, referrer
                    FROM events WHERE link_id = ? ORDER BY ts DESC LIMIT 50`).bind(id),
  ]);

  const byDay = new Map(daily.results.map((r) => [r.day, r]));
  const series = [];
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.parse(since) + i * 86400000).toISOString().slice(0, 10);
    const r = byDay.get(day);
    series.push({ day, clicks: r ? r.clicks : 0, scans: r ? r.scans : 0 });
  }

  return {
    link: decorateLink(link),
    totals: totals.results[0],
    daily: series,
    devices: devices.results,
    browsers: browsers.results,
    os: os.results,
    countries: countries.results,
    cities: cities.results,
    referrers: referrers.results,
    recent: recent.results,
  };
}

// ---------- entry ----------
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;
    const host = url.hostname.toLowerCase();

    // Which of our domains is this request for?
    let domain = await env.DB.prepare('SELECT * FROM domains WHERE hostname = ?').bind(host).first();
    if (!domain && isDevHost(host)) {
      domain = await env.DB.prepare('SELECT * FROM domains WHERE hostname = ?').bind(primaryHost(env)).first();
    }
    if (!domain) {
      // Not one of our domains (e.g. traffic from a wildcard route for Cloudflare for SaaS):
      // pass it through to the origin untouched, once.
      if (request.headers.get('x-linktracker-pass')) return notFoundPage('This domain is not set up yet.');
      const fwd = new Request(request);
      fwd.headers.set('x-linktracker-pass', '1');
      try { return await fetch(fwd); } catch { return notFoundPage('This domain is not set up yet.'); }
    }

    if (path === '/health') {
      return json({ ok: true, app: 'linktracker', host }, 200, { 'Access-Control-Allow-Origin': '*' });
    }
    if (path === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain' } });
    if (path === '/') {
      const target = domain.root_redirect || (domain.hostname === primaryHost(env) ? env.ROOT_REDIRECT : null);
      return target ? Response.redirect(target, 302) : notFoundPage();
    }

    // Dashboard + API
    if (path.startsWith('/api/')) {
      // Block cross-site requests that change data.
      const origin = request.headers.get('origin');
      if (request.method !== 'GET' && origin && new URL(origin).host !== url.host) return err('Bad origin', 403);
      try { return await handleApi(request, env, path, url); }
      catch (e) { console.error(e); return err('Server error', 500); }
    }
    if (path === '/admin') return Response.redirect(`${url.origin}/admin/`, 301);
    if (path.startsWith('/admin/')) {
      const res = await env.ASSETS.fetch(request);
      const out = new Response(res.body, res);
      out.headers.set('Cache-Control', 'no-store');
      return out;
    }

    // Tracked redirects: /<slug> = link click, /q/<slug> = QR scan
    let m = path.match(/^\/q\/([^/]+)\/?$/);
    const source = m ? 'qr' : 'link';
    if (!m) m = path.match(/^\/([^/]+)\/?$/);
    if (!m) return notFoundPage();
    let slug;
    try { slug = decodeURIComponent(m[1]); } catch { return notFoundPage(); }

    const link = await env.DB.prepare('SELECT * FROM links WHERE domain_id = ? AND slug = ?').bind(domain.id, slug).first();
    if (!link) return notFoundPage();
    if (request.method === 'GET') {
      ctx.waitUntil(track(env, link, source, request).catch((e) => console.error('track failed', e)));
    }
    return new Response(null, { status: 302, headers: { Location: link.destination, 'Cache-Control': 'no-store' } });
  },
};
