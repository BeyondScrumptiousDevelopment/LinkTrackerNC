import QRCode from 'qrcode/lib/browser.js';
import { parseUA } from './ua.js';

const RESERVED = new Set(['admin', 'api', 'q', 'assets', 'health', 'favicon.ico', 'robots.txt']);
const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

// ---------- helpers ----------
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
const err = (message, status = 400) => json({ error: message }, status);

const baseUrl = (env) => (env.BASE_URL || 'https://links.naavcaptured.com').replace(/\/+$/, '');
const decorate = (env, link) => ({ ...link, short_url: `${baseUrl(env)}/${link.slug}`, qr_url: `${baseUrl(env)}/q/${link.slug}` });
const bySlug = (env, slug) => env.DB.prepare('SELECT * FROM links WHERE slug = ?').bind(slug).first();

function randomSlug(len = 6) {
  const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (const b of crypto.getRandomValues(new Uint8Array(len))) s += chars[b % chars.length];
  return s;
}

async function uniqueRandomSlug(env) {
  for (;;) {
    const slug = randomSlug();
    if (!(await bySlug(env, slug))) return slug;
  }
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

function slugProblem(slug) {
  if (!SLUG_RE.test(slug)) return 'Use letters, numbers, - and _ only (max 64).';
  if (RESERVED.has(slug.toLowerCase())) return `"${slug}" is reserved.`;
  return null;
}

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function track(env, link, source, request) {
  const ua = request.headers.get('user-agent') || '';
  const { device, os, browser } = parseUA(ua);
  const ip = request.headers.get('cf-connecting-ip') || '';
  const day = new Date().toISOString().slice(0, 10);
  // Daily-rotating salted hash: counts unique visitors without storing IP addresses.
  const visitor = (await sha256(`${env.VISITOR_SALT || ''}|${day}|${ip}|${ua}`)).slice(0, 16);
  let referrer = request.headers.get('referer');
  if (referrer) { try { referrer = new URL(referrer).hostname; } catch { referrer = null; } }
  const cf = request.cf || {};
  const country = cf.country && cf.country !== 'XX' ? cf.country : null;
  await env.DB.prepare(
    `INSERT INTO events (link_id, source, referrer, device, browser, os, country, city, visitor)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(link.id, source, referrer || null, device, browser, os, country, cf.city || null, visitor).run();
}

function timingSafeEqual(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function authorized(request, env) {
  const [scheme, encoded] = (request.headers.get('authorization') || '').split(' ');
  if (scheme !== 'Basic' || !encoded) return false;
  let decoded;
  try { decoded = atob(encoded); } catch { return false; }
  const i = decoded.indexOf(':');
  const user = decoded.slice(0, i), pass = decoded.slice(i + 1);
  return timingSafeEqual(user, env.ADMIN_USER || 'admin') & timingSafeEqual(pass, env.ADMIN_PASSWORD);
}

const notFoundPage = () => new Response(
  '<!doctype html><meta name="viewport" content="width=device-width"><title>Not found</title>' +
  '<body style="font-family:system-ui;display:grid;place-items:center;height:90vh;color:#333">' +
  '<div style="text-align:center"><h1>Link not found</h1><p>This naavcaptured link does not exist.</p></div>',
  { status: 404, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
);

const hexColor = (v, fallback) => (/^#?[0-9a-fA-F]{6}$/.test(v || '') ? '#' + v.replace('#', '') : fallback);

// ---------- API ----------
async function handleApi(request, env, path, url) {
  const method = request.method;
  const body = async () => { try { return await request.json(); } catch { return {}; } };
  let m;

  if (path === '/api/config') return json({ base_url: baseUrl(env) });

  if ((m = path.match(/^\/api\/slug-available\/([^/]+)$/))) {
    const slug = decodeURIComponent(m[1]);
    const problem = slugProblem(slug);
    if (problem) return json({ available: false, reason: problem });
    if (await bySlug(env, slug)) return json({ available: false, reason: 'Already taken.' });
    return json({ available: true });
  }

  if (path === '/api/random-slug') return json({ slug: await uniqueRandomSlug(env) });

  if (path === '/api/links' && method === 'GET') {
    const { results } = await env.DB.prepare(`
      SELECT l.*,
        COALESCE(SUM(e.source = 'link'), 0) AS clicks,
        COALESCE(SUM(e.source = 'qr'), 0)   AS scans,
        COUNT(DISTINCT e.visitor)           AS unique_visitors,
        MAX(e.ts)                           AS last_event
      FROM links l LEFT JOIN events e ON e.link_id = l.id
      GROUP BY l.id ORDER BY l.created_at DESC`).all();
    return json(results.map((l) => decorate(env, l)));
  }

  if (path === '/api/links' && method === 'POST') {
    const b = await body();
    const destination = normalizeUrl(b.destination);
    if (!destination) return err('Enter a valid http(s) URL.');
    const title = String(b.title || '').trim().slice(0, 200);
    let slug = String(b.slug || '').trim().replace(/^\/+/, '');
    if (slug) {
      const problem = slugProblem(slug);
      if (problem) return err(problem);
      if (await bySlug(env, slug)) return err(`"${slug}" is already taken.`, 409);
    } else {
      slug = await uniqueRandomSlug(env);
    }
    try {
      await env.DB.prepare('INSERT INTO links (slug, destination, title) VALUES (?, ?, ?)').bind(slug, destination, title).run();
    } catch (e) {
      if (String(e).includes('UNIQUE')) return err(`"${slug}" is already taken.`, 409);
      throw e;
    }
    return json(decorate(env, await bySlug(env, slug)), 201);
  }

  if ((m = path.match(/^\/api\/links\/([^/]+)(\/stats|\/qr\.svg)?$/))) {
    const link = await bySlug(env, decodeURIComponent(m[1]));
    if (!link) return err('Link not found', 404);
    const sub = m[2] || '';

    if (!sub && method === 'PATCH') {
      const b = await body();
      const destination = b.destination !== undefined ? normalizeUrl(b.destination) : link.destination;
      if (!destination) return err('Enter a valid http(s) URL.');
      const title = b.title !== undefined ? String(b.title).trim().slice(0, 200) : link.title;
      await env.DB.prepare('UPDATE links SET destination = ?, title = ? WHERE id = ?').bind(destination, title, link.id).run();
      return json(decorate(env, await bySlug(env, link.slug)));
    }

    if (!sub && method === 'DELETE') {
      // Delete events explicitly (D1 foreign-key cascades are not guaranteed to be on).
      await env.DB.batch([
        env.DB.prepare('DELETE FROM events WHERE link_id = ?').bind(link.id),
        env.DB.prepare('DELETE FROM links WHERE id = ?').bind(link.id),
      ]);
      return new Response(null, { status: 204 });
    }

    if (sub === '/stats') return json(await stats(env, link, url));

    if (sub === '/qr.svg') {
      const q = url.searchParams;
      const svg = await QRCode.toString(`${baseUrl(env)}/q/${link.slug}`, {
        type: 'svg',
        errorCorrectionLevel: ['L', 'M', 'Q', 'H'].includes(q.get('ecc')) ? q.get('ecc') : 'M',
        margin: Math.min(Math.max(Number(q.get('margin') ?? 2), 0), 10),
        width: Math.min(Math.max(Number(q.get('size')) || 512, 128), 4096),
        color: { dark: hexColor(q.get('fg'), '#000000'), light: hexColor(q.get('bg'), '#ffffff') },
      });
      const headers = { 'Content-Type': 'image/svg+xml' };
      if (q.get('download')) headers['Content-Disposition'] = `attachment; filename="naavcaptured-${link.slug}-qr.svg"`;
      return new Response(svg, { headers });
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
    link: decorate(env, link),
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

    if (path === '/health') return json({ ok: true });
    if (path === '/robots.txt') return new Response('User-agent: *\nDisallow: /\n', { headers: { 'Content-Type': 'text/plain' } });
    if (path === '/') return Response.redirect(env.ROOT_REDIRECT || 'https://naavcaptured.com', 302);

    // Admin dashboard + API (password protected)
    if (path === '/admin' || path.startsWith('/admin/') || path.startsWith('/api/')) {
      if (!env.ADMIN_PASSWORD) return new Response('Set the ADMIN_PASSWORD secret to enable the dashboard.', { status: 503 });
      if (!authorized(request, env)) {
        return new Response('Authentication required', { status: 401, headers: { 'WWW-Authenticate': 'Basic realm="naavcaptured links"' } });
      }
      if (path.startsWith('/api/')) {
        try { return await handleApi(request, env, path, url); }
        catch (e) { console.error(e); return err('Server error', 500); }
      }
      if (path === '/admin') return Response.redirect(`${url.origin}/admin/`, 301);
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
    const link = await bySlug(env, slug);
    if (!link) return notFoundPage();

    if (request.method === 'GET') {
      ctx.waitUntil(track(env, link, source, request).catch((e) => console.error('track failed', e)));
    }
    return new Response(null, { status: 302, headers: { Location: link.destination, 'Cache-Control': 'no-store' } });
  },
};
