# naavcaptured links

A link shortener and QR code generator for **links.naavcaptured.com**. It counts link clicks and QR scans separately.

## How tracking works

Each link has two public URLs that go to the same destination:

| URL | Use it for | Counted as |
| --- | --- | --- |
| `https://links.naavcaptured.com/<word>` | Sharing anywhere (bio, email, texts) | **Link click** |
| `https://links.naavcaptured.com/q/<word>` | Inside the generated QR code | **QR scan** |

When you create a link, you can **choose your own `/word`** (with a live availability check) or **auto-generate** a random 6-character one.

Each visit records the time, device type, browser, OS, referrer domain, and the country and city that Cloudflare provides. IP addresses are not stored. Unique visitors come from a salted hash of IP + user agent that changes every day.

## Dashboard (`/admin`)

- Create links: pick your own word or auto-generate one
- See clicks, QR scans and unique visitors for every link
- Per-link page: daily chart (7/30/90/365 days), breakdowns by device, browser, OS, country and referrer, and recent activity
- QR code generator: foreground and background colour, size up to 2048px, error-correction level; download as **PNG or SVG**
- Change a link's destination later (printed QR codes keep working) or delete the link

The dashboard and API use HTTP Basic auth (`ADMIN_USER` / `ADMIN_PASSWORD`).

## Deploy to Cloudflare

This runs on **Cloudflare Workers** with a **D1** database. The free plan is enough. `naavcaptured.com` must be a zone in your Cloudflare account.

```bash
npm install
npx wrangler login
```

The D1 database is already created and its id is in `wrangler.jsonc`. For a fresh setup, create one and put its id there:

```bash
npx wrangler d1 create naavcaptured-links
```

Create the tables:

```bash
npm run db:migrate
```

Set the dashboard password, and a random salt for counting unique visitors:

```bash
npx wrangler secret put ADMIN_PASSWORD
```

```bash
npx wrangler secret put VISITOR_SALT
```

Deploy:

```bash
npm run deploy
```

`wrangler.jsonc` already binds the Worker to the custom domain `links.naavcaptured.com`, so Cloudflare creates the DNS record and certificate on the first deploy. Then open **https://links.naavcaptured.com/admin/**. The username is `admin`; you can change it with `ADMIN_USER` in `wrangler.jsonc`.

Optional: put Cloudflare Access (Zero Trust) in front of `/admin/*` and `/api/*` for a real login page. Basic auth still applies behind it.

## Run locally

```bash
printf 'ADMIN_PASSWORD=secret\nVISITOR_SALT=dev\n' > .dev.vars
npm run db:migrate:local
npm run dev
# open http://localhost:8787/admin/  (admin / secret)
```

## Configuration

`vars` in `wrangler.jsonc`:

| Variable | Default |
| --- | --- |
| `BASE_URL` | `https://links.naavcaptured.com` |
| `ROOT_REDIRECT` (where `/` goes) | `https://naavcaptured.com` |
| `ADMIN_USER` | `admin` |

Secrets: `ADMIN_PASSWORD` (required) and `VISITOR_SALT`.
