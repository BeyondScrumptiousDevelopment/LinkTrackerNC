'use strict';
const path = require('node:path');
const crypto = require('node:crypto');
const express = require('express');
const QRCode = require('qrcode');
const db = require('./db');
const { parseUA } = require('./ua');

const PORT = Number(process.env.PORT) || 3000;
const BASE_URL = (process.env.BASE_URL || 'https://links.naavcaptured.com').replace(/\/+$/, '');
const ROOT_REDIRECT = process.env.ROOT_REDIRECT || 'https://naavcaptured.com';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const VISITOR_SALT = process.env.VISITOR_SALT || crypto.randomBytes(16).toString('hex');

if (!ADMIN_PASSWORD) {
  console.warn('WARNING: ADMIN_PASSWORD is not set. The dashboard is disabled until you set it.');
}

const RESERVED = new Set(['admin', 'api', 'q', 'assets', 'health', 'favicon.ico', 'robots.txt']);
const SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const app = express();
app.set('trust proxy', true);
app.disable('x-powered-by');
app.use(express.json({ limit: '16kb' }));

// ---------- helpers ----------
const stmt = {
  bySlug: db.prepare('SELECT * FROM links WHERE slug = ?'),
  insertLink: db.prepare('INSERT INTO links (slug, destination, title) VALUES (?, ?, ?)'),
  updateLink: db.prepare('UPDATE links SET destination = ?, title = ? WHERE id = ?'),
  deleteLink: db.prepare('DELETE FROM links WHERE id = ?'),
  insertEvent: db.prepare(`INSERT INTO events (link_id, source, referrer, device, browser, os, country, visitor)
                           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`),
  listLinks: db.prepare(`
    SELECT l.*,
      COALESCE(SUM(e.source = 'link'), 0) AS clicks,
      COALESCE(SUM(e.source = 'qr'), 0)   AS scans,
      COUNT(DISTINCT e.visitor)           AS unique_visitors,
      MAX(e.ts)                           AS last_event
    FROM links l LEFT JOIN events e ON e.link_id = l.id
    GROUP BY l.id ORDER BY l.created_at DESC`),
};

function randomSlug(len = 6) {
  const chars = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let s = '';
  for (const b of crypto.randomBytes(len)) s += chars[b % chars.length];
  return s;
}

function normalizeUrl(input) {
  let str = String(input || '').trim();
  if (!str) return null;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(str)) str = 'https://' + str;
  try {
    const u = new URL(str);
    if (!['http:', 'https:'].includes(u.protocol)) return null;
    return u.toString();
  } catch {
    return null;
  }
}

const shortUrl = (slug) => `${BASE_URL}/${slug}`;
const qrUrl = (slug) => `${BASE_URL}/q/${slug}`;

function decorate(link) {
  return { ...link, short_url: shortUrl(link.slug), qr_url: qrUrl(link.slug) };
}

function track(link, source, req) {
  try {
    const { device, os, browser } = parseUA(req.get('user-agent'));
    const ip = req.ip || '';
    const day = new Date().toISOString().slice(0, 10);
    // Daily-rotating, salted hash: counts unique visitors without storing IP addresses.
    const visitor = crypto.createHash('sha256').update(`${VISITOR_SALT}|${day}|${ip}|${req.get('user-agent') || ''}`).digest('hex').slice(0, 16);
    const country = req.get('cf-ipcountry') || req.get('x-vercel-ip-country') || req.get('x-country-code') || null;
    let referrer = req.get('referer') || null;
    if (referrer) { try { referrer = new URL(referrer).hostname; } catch { referrer = null; } }
    stmt.insertEvent.run(link.id, source, referrer, device, browser, os, country, visitor);
  } catch (err) {
    console.error('track failed', err);
  }
}

function redirectHandler(source) {
  return (req, res, next) => {
    const link = stmt.bySlug.get(req.params.slug);
    if (!link) return next();
    track(link, source, req);
    res.set('Cache-Control', 'no-store');
    res.redirect(302, link.destination);
  };
}

function requireAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).send('Set ADMIN_PASSWORD to enable the dashboard.');
  const [scheme, encoded] = (req.get('authorization') || '').split(' ');
  if (scheme === 'Basic' && encoded) {
    const [user, ...rest] = Buffer.from(encoded, 'base64').toString().split(':');
    const pass = rest.join(':');
    const ok = (a, b) => {
      const x = Buffer.from(a), y = Buffer.from(b);
      return x.length === y.length && crypto.timingSafeEqual(x, y);
    };
    if (ok(user, ADMIN_USER) && ok(pass, ADMIN_PASSWORD)) return next();
  }
  res.set('WWW-Authenticate', 'Basic realm="naavcaptured links"').status(401).send('Authentication required');
}

function getLinkOr404(req, res) {
  const link = stmt.bySlug.get(req.params.slug);
  if (!link) res.status(404).json({ error: 'Link not found' });
  return link;
}

const hexColor = (v, fallback) => (/^#?[0-9a-fA-F]{6}$/.test(v || '') ? '#' + v.replace('#', '') : fallback);

// ---------- public ----------
app.get('/health', (req, res) => res.json({ ok: true }));
app.get('/robots.txt', (req, res) => res.type('text/plain').send('User-agent: *\nDisallow: /\n'));
app.get('/', (req, res) => res.redirect(302, ROOT_REDIRECT));

// ---------- admin ----------
app.use('/admin', requireAdmin, express.static(path.join(__dirname, '..', 'public')));
app.use('/api', requireAdmin);

app.get('/api/config', (req, res) => res.json({ base_url: BASE_URL }));

app.get('/api/slug-available/:slug', (req, res) => {
  const slug = req.params.slug;
  if (!SLUG_RE.test(slug)) return res.json({ available: false, reason: 'Use letters, numbers, - and _ only.' });
  if (RESERVED.has(slug.toLowerCase())) return res.json({ available: false, reason: 'That word is reserved.' });
  if (stmt.bySlug.get(slug)) return res.json({ available: false, reason: 'Already taken.' });
  res.json({ available: true });
});

app.get('/api/random-slug', (req, res) => {
  let slug;
  do { slug = randomSlug(); } while (stmt.bySlug.get(slug));
  res.json({ slug });
});

app.get('/api/links', (req, res) => {
  res.json(stmt.listLinks.all().map(decorate));
});

app.post('/api/links', (req, res) => {
  const destination = normalizeUrl(req.body.destination);
  if (!destination) return res.status(400).json({ error: 'Enter a valid http(s) URL.' });
  const title = String(req.body.title || '').trim().slice(0, 200);
  let slug = String(req.body.slug || '').trim();

  if (slug) {
    if (!SLUG_RE.test(slug)) return res.status(400).json({ error: 'Slug may use letters, numbers, - and _ (max 64).' });
    if (RESERVED.has(slug.toLowerCase())) return res.status(400).json({ error: `"${slug}" is reserved.` });
    if (stmt.bySlug.get(slug)) return res.status(409).json({ error: `"${slug}" is already taken.` });
  } else {
    do { slug = randomSlug(); } while (stmt.bySlug.get(slug));
  }

  stmt.insertLink.run(slug, destination, title);
  res.status(201).json(decorate(stmt.bySlug.get(slug)));
});

app.patch('/api/links/:slug', (req, res) => {
  const link = getLinkOr404(req, res);
  if (!link) return;
  const destination = req.body.destination !== undefined ? normalizeUrl(req.body.destination) : link.destination;
  if (!destination) return res.status(400).json({ error: 'Enter a valid http(s) URL.' });
  const title = req.body.title !== undefined ? String(req.body.title).trim().slice(0, 200) : link.title;
  stmt.updateLink.run(destination, title, link.id);
  res.json(decorate(stmt.bySlug.get(link.slug)));
});

app.delete('/api/links/:slug', (req, res) => {
  const link = getLinkOr404(req, res);
  if (!link) return;
  stmt.deleteLink.run(link.id);
  res.status(204).end();
});

app.get('/api/links/:slug/stats', (req, res) => {
  const link = getLinkOr404(req, res);
  if (!link) return;
  const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
  const since = new Date(Date.now() - (days - 1) * 86400000).toISOString().slice(0, 10);

  const totals = db.prepare(`
    SELECT COALESCE(SUM(source='link'),0) AS clicks, COALESCE(SUM(source='qr'),0) AS scans,
           COUNT(DISTINCT visitor) AS unique_visitors
    FROM events WHERE link_id = ?`).get(link.id);

  const dailyRows = db.prepare(`
    SELECT substr(ts,1,10) AS day, COALESCE(SUM(source='link'),0) AS clicks, COALESCE(SUM(source='qr'),0) AS scans
    FROM events WHERE link_id = ? AND substr(ts,1,10) >= ? GROUP BY day`).all(link.id, since);
  const byDay = new Map(dailyRows.map((r) => [r.day, r]));
  const daily = [];
  for (let i = 0; i < days; i++) {
    const day = new Date(Date.parse(since) + i * 86400000).toISOString().slice(0, 10);
    const r = byDay.get(day);
    daily.push({ day, clicks: r ? r.clicks : 0, scans: r ? r.scans : 0 });
  }

  const breakdown = (col) => db.prepare(`
    SELECT COALESCE(${col}, 'Unknown') AS label, COUNT(*) AS count
    FROM events WHERE link_id = ? GROUP BY label ORDER BY count DESC LIMIT 10`).all(link.id);

  const recent = db.prepare(`
    SELECT ts, source, device, browser, os, country, referrer
    FROM events WHERE link_id = ? ORDER BY ts DESC LIMIT 50`).all(link.id);

  res.json({
    link: decorate(link),
    totals,
    daily,
    devices: breakdown('device'),
    browsers: breakdown('browser'),
    os: breakdown('os'),
    countries: breakdown('country'),
    referrers: breakdown('referrer'),
    recent,
  });
});

app.get('/api/links/:slug/qr.:format', async (req, res) => {
  if (!['png', 'svg'].includes(req.params.format)) return res.status(404).json({ error: 'Use .png or .svg' });
  const link = getLinkOr404(req, res);
  if (!link) return;
  const opts = {
    errorCorrectionLevel: ['L', 'M', 'Q', 'H'].includes(req.query.ecc) ? req.query.ecc : 'M',
    margin: Math.min(Math.max(Number(req.query.margin ?? 2), 0), 10),
    width: Math.min(Math.max(Number(req.query.size) || 512, 128), 2048),
    color: { dark: hexColor(req.query.fg, '#000000'), light: hexColor(req.query.bg, '#ffffff') },
  };
  const data = qrUrl(link.slug);
  if (req.query.download) {
    res.attachment(`naavcaptured-${link.slug}-qr.${req.params.format}`);
  }
  if (req.params.format === 'svg') {
    res.type('image/svg+xml').send(await QRCode.toString(data, { ...opts, type: 'svg' }));
  } else {
    res.type('image/png').send(await QRCode.toBuffer(data, { ...opts, type: 'png' }));
  }
});

// ---------- tracked redirects ----------
app.get('/q/:slug', redirectHandler('qr'));
app.get('/:slug', redirectHandler('link'));

app.use((req, res) => res.status(404).type('text/html').send(
  '<!doctype html><meta name="viewport" content="width=device-width"><title>Not found</title>' +
  '<body style="font-family:system-ui;display:grid;place-items:center;height:90vh;color:#333">' +
  '<div style="text-align:center"><h1>Link not found</h1><p>This naavcaptured link does not exist.</p></div>'));

app.listen(PORT, () => {
  console.log(`naavcaptured links running on :${PORT}  (public base ${BASE_URL})`);
  console.log(`Dashboard: http://localhost:${PORT}/admin/`);
});
