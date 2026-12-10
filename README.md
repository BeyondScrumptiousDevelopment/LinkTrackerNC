# naavcaptured links

An agency link shortener and QR code generator running on Cloudflare Workers + D1. It tracks **link clicks** and **QR scans** separately, and works across **many domains and clients**.

- **Agency admin:** manages clients, domains and logins, and sees every link's stats.
- **Clients:** sign in, create links and QR codes on their own domains, and see only their own stats.

## How tracking works

Each link has two public URLs that go to the same destination:

| URL | Use it for | Counted as |
| --- | --- | --- |
| `https://<domain>/<word>` | Sharing anywhere (bio, email, texts) | **Link click** |
| `https://<domain>/q/<word>` | Inside the generated QR code | **QR scan** |

When creating a link you either **choose your own `/word`** (checked live for availability) or **auto-generate** one. Words are unique per domain, so `links.naavcaptured.com/menu` and `go.clientbrand.com/menu` can both exist.

Each visit records the time, device, browser, OS, referrer domain, and the country and city Cloudflare provides. IP addresses are never stored. Unique visitors come from a salted hash that changes every day (`VISITOR_SALT`).

## Dashboard (`/admin/`)

- **Links:** create links on any domain you can access, filter by client and domain, view per-link stats, edit the destination (printed QR codes keep working), and download QR codes as PNG or SVG.
- **Clients** (admin): add clients and see each client's domains, logins, links, clicks and scans.
- **Domains:** the admin adds domains and assigns them to a client. Each domain has an optional homepage redirect, a **Check** button for its connection, and setup steps.
- **Logins** (admin): create client logins (or extra agency admins), reset passwords, delete logins.

The built-in agency admin signs in with `ADMIN_USER` (default `admin`) and the `ADMIN_PASSWORD` secret. Every other login is created in the dashboard. Logins lock for 15 minutes after 10 failed attempts.

## Setup (Cloudflare dashboard)

1. **D1 database:** Storage & Databases → D1 → `naavcaptured-links`. Open its **Console** and run each file in `migrations/` in order (`0001_…`, then `0002_…`) if not already done. Its id is in `wrangler.jsonc`.
2. **Worker:** Workers & Pages → Create → Import a repository → this repo, branch `main`. The Worker must be named `linktrackernc`, matching `wrangler.jsonc`.
3. **Secrets:** Worker → Settings → Variables and Secrets → add `ADMIN_PASSWORD` and `VISITOR_SALT` (type: Secret).
4. Open `https://links.naavcaptured.com/admin/`.

## Connecting client domains

First add the domain in **Domains → Add a domain**. Then connect it in one of two ways. The **Setup steps** button shows the same instructions.

### Option A: the domain is in your Cloudflare account

Worker `linktrackernc` → Settings → Domains & Routes → Add → **Custom domain** → `go.clientbrand.com`. Cloudflare creates the DNS record and certificate. This costs nothing extra.

### Option B: the client keeps their own DNS (Cloudflare for SaaS)

The client adds one CNAME record at whatever DNS provider they use. The first 100 hostnames are free, then $0.10 per hostname per month. Cloudflare asks for a payment method to enable it.

**One-time agency setup, all in the `naavcaptured.com` zone:**

1. **DNS:** add an `AAAA` record named `customers` with value `100::`, **Proxied** (orange cloud).
2. **SSL/TLS → Custom Hostnames:** enable Cloudflare for SaaS and set the **Fallback Origin** to `customers.naavcaptured.com`.
3. **Workers Routes**, in the zone's menu:
   - Add route `*/*` → Worker `linktrackernc`.
   - Add route `naavcaptured.com/*` → Worker **None**.
   - Add route `www.naavcaptured.com/*` → Worker **None**.

   The two "None" routes keep your main website away from the Worker. As a safety net, the Worker also passes any hostname it doesn't know straight through to its origin.

**For each client domain:**

1. SSL/TLS → Custom Hostnames → **Add Custom Hostname** → `go.clientbrand.com`.
2. The client adds `CNAME go.clientbrand.com → customers.naavcaptured.com`, plus any TXT verification records Cloudflare shows.
3. Once Cloudflare shows the hostname as **Active**, click **Check** in the dashboard.

To use a target other than `customers.naavcaptured.com`, change `SAAS_CNAME_TARGET` in `wrangler.jsonc`.

## Configuration

`vars` in `wrangler.jsonc`:

| Variable | Purpose |
| --- | --- |
| `BASE_URL` | Primary domain (`https://links.naavcaptured.com`) |
| `ROOT_REDIRECT` | Where the primary domain's `/` goes |
| `ADMIN_USER` | Built-in admin username |
| `SAAS_CNAME_TARGET` | CNAME target shown to clients (Option B) |

Secrets: `ADMIN_PASSWORD` (required) and `VISITOR_SALT`.

## Run locally

```bash
npm install
printf 'ADMIN_PASSWORD=secret\nVISITOR_SALT=dev\n' > .dev.vars
npm run db:migrate:local
npm run dev
# open http://localhost:8787/admin/  (admin / secret)
```

Locally, `localhost` behaves as the primary domain. To test a client domain, run `npx wrangler dev --local-upstream go.clientbrand.com`.
