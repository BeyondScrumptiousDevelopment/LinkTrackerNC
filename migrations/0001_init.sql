CREATE TABLE IF NOT EXISTS links (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  slug        TEXT NOT NULL UNIQUE,
  destination TEXT NOT NULL,
  title       TEXT NOT NULL DEFAULT '',
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS events (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  link_id   INTEGER NOT NULL REFERENCES links(id) ON DELETE CASCADE,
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
CREATE INDEX IF NOT EXISTS idx_events_link_ts ON events(link_id, ts);
