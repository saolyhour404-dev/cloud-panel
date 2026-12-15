# Cloudflare Setup Guide

Cloud Panel integrates with Cloudflare using **scoped API tokens only**. The Global API Key is never requested, accepted or stored.

## 1. Create a scoped API token

1. Log in to the Cloudflare dashboard → **My Profile → API Tokens → Create Token**.
2. Use the **Edit zone DNS** template or create a custom token with:
   - Permissions: `Zone → Zone → Read`
   - Permissions: `Zone → DNS → Edit`
   - Zone Resources: include only the zones you want Cloud Panel to manage (least privilege)
3. Create the token and copy it once. Cloudflare only shows it once.
4. For **wildcard certificates** through DNS-01, Traefik also needs a token. Either reuse the same scoped token for `CF_DNS_API_TOKEN` in `.env` (Compose) or create a separate token limited to the relevant zones.

There are two separate uses of Cloudflare tokens:

| Where | Purpose |
|---|---|
| Cloud Panel → Domains → Cloudflare DNS | CRUD DNS records for domains/projects from the panel |
| Traefik environment `CF_DNS_API_TOKEN` | ACME DNS-01 challenge for wildcard domains (`cloudflare` resolver) |

## 2. Connect the account in the panel

**Domains → Cloudflare DNS → Connect account**:

- Account label (e.g. “Personal Cloudflare”)
- Optional account email (for display only)
- Scoped API token

The panel immediately calls `GET /user/tokens/verify`. Status becomes `active` on success or `error` with a readable message (e.g. missing Zone:Read scope). Tokens are encrypted at rest; only the last 4 characters are returned to the browser.

## 3. Manage DNS records

After connecting:

1. Select an account. The panel lists zones accessible to the token.
2. Select a zone. Existing remote records are fetched, synced into the local `dns_records` table and displayed.
3. **Add record** creates an A, AAAA, CNAME or TXT record through the Cloudflare API:
   - Name accepts `@` (zone apex), relative names (`www`, `api`), full names inside the zone, and wildcards (`*`, `*.app`).
   - Content is validated by type (IPv4, IPv6, hostname, text).
   - TTL: Auto (1) or 60–86400 s.
   - Proxied toggle applies to A/AAAA/CNAME only (TXT can never be proxied).
4. Edit updates the record via the Cloudflare API (`PATCH`); Delete removes it remotely and locally.

Propagation: proxied records resolve to Cloudflare anycast IPs, not your origin. Use grey-cloud (DNS only) records while validating origin Let's Encrypt HTTP-01.

## 4. Use Cloudflare DNS for a project domain

1. **Domains → Add domain**, select the project and hostname inside the selected zone.
2. Choose **Cloudflare API**, pick account + zone.
3. Set the DNS target (origin public IP or hostname). Leave proxy off unless you intentionally want Cloudflare in front.
4. On save the panel creates:
   - Routing record: `<host> A/AAAA/CNAME <target>` (wildcards supported)
   - Verification record: `_cloud-panel-verify.<host> TXT cloud-panel-verify=<token>`
5. Click **Verify & activate routing**. For Cloudflare mode, verification checks that the records synced successfully and marks the domain active; the zero-downtime routing sync and certificate request follow.

If the target is missing, the API tries (in order): domain `dns_target`, node label `public_ip`, Settings **Default DNS origin target**. If none is configured, the panel reports a clear error and does not create broken records.

## 5. Wildcard domains and certificates

Wildcard hosts (e.g. `*.example.com`) cannot use HTTP-01 validation. The panel generates:

```
traefik.http.routers.<router>.tls.certresolver=cloudflare
traefik.http.routers.<router>.tls.domains[0].main=example.com
traefik.http.routers.<router>.tls.domains[0].sans=*.example.com
```

Traefik then uses the `cloudflare` DNS-01 resolver. Requirements:

- `CF_DNS_API_TOKEN` set in Traefik's environment (the bundled Compose passes it from `.env`).
- The token may edit DNS records in that zone (`Zone:Read`, `DNS:Edit`).
- The `cloudflare` resolver is configured in Traefik (see `docker-compose.yml` / `infrastructure/traefik/traefik.yml`).

## 6. Manual DNS instead

If you prefer not to use Cloudflare's API (or use another DNS provider), choose **Manual DNS** when adding a domain. The panel shows the exact A/AAAA/CNAME + TXT records to create and verifies them through public DNS lookups. No API token is needed.

## 7. Security notes

- Tokens are encrypted with `APP_KEY` via Laravel encrypted casts and hidden from JSON.
- Never use a Global API Key: it grants account-wide access and cannot be scoped.
- Rotate tokens in Cloudflare, then use **Verify token** / reconnect in the panel.
- Webhook URLs configured for alert notifications are validated by an SSRF guard; DNS API calls always target `CLOUDFLARE_API_BASE` (default `https://api.cloudflare.com/client/v4`).
- Removing a Cloudflare account is blocked while domains still reference it.

## API quick reference

| Method | Path | Purpose |
|---|---|---|
| GET | `/api/cloudflare/accounts` | List stored accounts (tokens hidden) |
| POST | `/api/cloudflare/accounts` | Connect + verify token |
| POST | `/api/cloudflare/accounts/{account}/verify` | Re-verify token |
| DELETE | `/api/cloudflare/accounts/{account}` | Remove account |
| GET | `/api/cloudflare/accounts/{account}/zones` | List accessible zones |
| GET | `/api/cloudflare/accounts/{account}/zones/{zone}/records` | Sync + list records |
| POST | `/api/cloudflare/accounts/{account}/records` | Create record |
| PATCH | `/api/cloudflare/records/{record}` | Update record |
| DELETE | `/api/cloudflare/records/{record}` | Delete record |
