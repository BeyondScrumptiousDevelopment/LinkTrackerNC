-- Multi-domain + client accounts.
-- Existing links move to the primary domain (links.naavcaptured.com); no tracking data is lost.

CREATE TABLE clients (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  name       TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE domains (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  hostname      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  client_id     INTEGER REFERENCES clients(id),
  root_redirect TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('admin','client')),
  client_id     INTEGER REFERENCES clients(id),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL,          -- 0 = built-in agency admin (ADMIN_USER / ADMIN_PASSWORD)
  expires_at TEXT NOT NULL
);

CREATE TABLE login_failures (
  username TEXT NOT NULL COLLATE NOCASE,
  ts       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX idx_login_failures ON login_failures(username, ts);

INSERT INTO domains (id, hostname) VALUES (1, 'links.naavcaptured.com');

-- Rebuild links (slug becomes unique per domain) and events, keeping all rows and ids.
CREATE TABLE links_new (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  domain_id   INTEGER NOT NULL REFERENCES domains(id),
  slug        TEXT NOT NULL,
  destination TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (domain_id, slug)
);
CREATE TABLE events_new (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  link_id   INTEGER NOT NULL REFERENCES links_new(id) ON DELETE CASCADE,
  source    TEXT NOT NULL CHECK (source IN ('link','qr')),
  ts        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  referrer  TEXT,
  device    TEXT,
  browser   TEXT,
  os        TEXT,
  country   TEXT,
  city      TEXT,
  visitor   TEXT
);

INSERT INTO links_new (id, domain_id, slug, destination, title, created_at)
  SELECT id, 1, slug, destination, title, created_at FROM links;
INSERT INTO events_new (id, link_id, source, ts, referrer, device, browser, os, country, city, visitor)
  SELECT id, link_id, source, ts, referrer, device, browser, os, country, city, visitor FROM events;

-- Drop events before links so no cascade can fire.
DROP TABLE events;
DROP TABLE links;
ALTER TABLE links_new RENAME TO links;
ALTER TABLE events_new RENAME TO events;

CREATE INDEX idx_events_link_ts ON events(link_id, ts);
CREATE INDEX idx_links_domain ON links(domain_id);
