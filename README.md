# naavcaptured links

A link shortener and QR code generator for **links.naavcaptured.com**. It counts link clicks and QR scans separately.

## How tracking works

Each link has two public URLs that go to the same destination:

| URL | Use it for | Counted as |
| --- | --- | --- |
| `https://links.naavcaptured.com/<word>` | Sharing anywhere (bio, email, texts) | **Link click** |
| `https://links.naavcaptured.com/q/<word>` | Inside the generated QR code | **QR scan** |

When you create a link, you can **choose your own `/word`** (with a live availability check) or **auto-generate** a random 6-character one.

Each visit records the time, device type, browser, OS, referrer domain, and country (if your host or CDN sends a header such as Cloudflare's `CF-IPCountry`). IP addresses are not stored. Unique visitors come from a salted hash of IP + user agent that changes every day.

## Dashboard (`/admin`)

- Create links: pick your own word or auto-generate one
- See clicks, QR scans and unique visitors for every link
- Per-link page: daily chart (7/30/90/365 days), breakdowns by device, browser, OS, country and referrer, and recent activity
- QR code generator: foreground and background colour, size up to 2048px, error-correction level; download as **PNG or SVG**
- Change a link's destination later (printed QR codes keep working) or delete the link

The dashboard and API use HTTP Basic auth (`ADMIN_USER` / `ADMIN_PASSWORD`).

## Run locally

Needs Node.js 22.13 or newer (it uses the built-in `node:sqlite`, so there are no native modules).

```bash
npm install
ADMIN_PASSWORD=change-me npm start
# open http://localhost:3000/admin/
```

## Configuration

See `.env.example`:

| Variable | Default |
| --- | --- |
| `BASE_URL` | `https://links.naavcaptured.com` |
| `ROOT_REDIRECT` (where `/` goes) | `https://naavcaptured.com` |
| `ADMIN_USER` / `ADMIN_PASSWORD` | `admin` / *(required)* |
| `VISITOR_SALT` | random per start (set it to keep unique-visitor counts stable) |
| `DB_PATH` | `./data/links.db` |
| `PORT` | `3000` |

## Deploy

```bash
docker build -t naavcaptured-links .
docker run -d -p 3000:3000 -v links-data:/data \
  -e ADMIN_PASSWORD=change-me -e VISITOR_SALT=some-long-random-string naavcaptured-links
```

Point a DNS record for `links.naavcaptured.com` at the server and put HTTPS in front of it (Caddy, nginx, Cloudflare, or a platform such as Railway, Fly.io or Render). The database is a single SQLite file, so keep `/data` on a persistent volume.
