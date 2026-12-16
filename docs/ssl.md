# SSL Certificate Guide

TLS is handled by **Traefik v3** with **Let's Encrypt** (ACME). The panel never claims HTTPS is active until a matching certificate actually exists in Traefik's ACME storage.

## How issuance works

1. A domain is added and verified (TXT + routing record for manual DNS; Cloudflare API records for Cloudflare mode).
2. Verifying an active project queues a zero-downtime container replacement carrying Traefik router labels with TLS enabled.
3. Traefik sees the router and requests a certificate:
   - **Public domains** → `letsencrypt` resolver, HTTP-01 challenge on the `web` (:80) entrypoint. Requires DNS pointing at the node, ports 80 + 443 reachable from the internet, and no proxy interfering with `/.well-known/acme-challenge/`.
   - **Wildcard domains** (`*.example.com`) → `cloudflare` resolver, DNS-01 challenge. Requires `CF_DNS_API_TOKEN` with `Zone:Read` + `DNS:Edit` for that zone in Traefik's environment.
4. Traefik stores the certificate in `/letsencrypt/acme.json` (volume `traefik_letsencrypt`, file mode 600). Automatic renewal happens before expiry (Traefik default ~30 days remaining).
5. The scheduler runs `php artisan cloud:sync-certificates` every 10 minutes. On each online node, the agent reads `acme.json` from `AGENT_TRAEFIK_CONTAINER` (default `cp-traefik`) and returns **public certificate metadata only** (domains, subject, issuer, valid_from, valid_to, serial). Private keys never leave the Traefik container.
6. The API matches certificates to domains (exact SANs and single-label wildcards), parses issuer/expiry, updates `ssl_certificates` and raises/resolves alerts.

You can trigger a check immediately from **Domains → Check certificate status** (`POST /api/domains/{id}/ssl`). For domains already marked active in the past, a periodic check is also done by the scheduler.

## What the dashboard shows

| Certificate status | Meaning |
|---|---|
| `pending` | Domain verified, labels applied, but Traefik has not issued/been read yet. **HTTPS is not yet active.** |
| `active` | A certificate covering the domain exists and is valid beyond the warning window. Shows issuer, expiry date, renewal status, covered domains. |
| `expiring` | Valid but expiring within `ssl_expiry_warning_days` (default 14). An `ssl_expiring` alert is raised. |
| `expired` | Past `valid_to`. A critical `ssl_expired` alert is raised. |
| `internal` | Internal development host (`*.test`, `*.localhost`, `*.internal`, …) served over HTTP only; no public certificate is requested. |

If a public certificate is still `pending` 15 minutes after the domain became active, an `ssl_pending` warning alert is raised to help catch DNS/firewall/DNS-01 problems.

## Enabling wildcard certificates

`.env`:

```env
CF_DNS_API_TOKEN=<scoped token with Zone:Read + DNS:Edit>
ACME_EMAIL=admin@your-real-domain.com   # optional; leave empty to omit the ACME contact address
```

Do not use a reserved `@example.com`, `@example.org` or `@example.net` address for
`ACME_EMAIL`: Let's Encrypt rejects those with ACME `invalidContact` and Traefik
can then never issue any certificate (the domain stays **SSL pending**). Leaving
`ACME_EMAIL` empty is supported and registers the ACME account without a contact
email.

Compose passes `CF_DNS_API_TOKEN` to Traefik and configures the `cloudflare` ACME resolver (`--certificatesresolvers.cloudflare.acme.dnschallenge.provider=cloudflare`). For non-Compose Traefik installations, see `infrastructure/traefik/traefik.yml`.

Then add a domain like `*.example.com` with HTTPS enabled. The generated labels:

```
traefik.http.routers.<router>.tls.certresolver=cloudflare
traefik.http.routers.<router>.tls.domains[0].main=example.com
traefik.http.routers.<router>.tls.domains[0].sans=*.example.com
```

A wildcard certificate covers exactly one label (`app.example.com`), not `a.b.example.com`; add a second wildcard or explicit domain if needed.

## Internal development domains (no public certificate)

Hosts matching `.localhost`, `.test`, `.local`, `.internal`, `.lan`, `.home.arpa`, or the **internal development domain** configured in Settings are:

- verified immediately
- routed on the HTTP `web` entrypoint only
- never sent to ACME; the UI shows “Internal HTTP” / “HTTP only”

This keeps development hosts separate from publicly trusted HTTPS.

## Troubleshooting issuance

| Symptom | Checks |
|---|---|
| Certificate stays `pending` | DNS resolves to the node; ports 80/443 open; Traefik sees the container labels (`docker inspect` / Traefik logs); domain is verified and project running; Traefik ACME storage path is `/letsencrypt/acme.json`; container name matches `AGENT_TRAEFIK_CONTAINER` |
| Traefik log says `invalidContact` / `contact email has forbidden domain "example.com"` | `ACME_EMAIL` uses a reserved `example.com`/`example.org`/`example.net` address. Set it to a real address or leave it empty, then `docker compose up -d traefik`. Traefik cannot register the ACME account until this is fixed, so every certificate stays pending |
| `acme.json` errors | The file must exist before Traefik starts and be mode 600 (Compose `traefik-init` handles this) |
| Wildcard fails | `CF_DNS_API_TOKEN` set in the **Traefik** container, token can edit DNS for that zone, resolver named `cloudflare` |
| Cloudflare proxy enabled | HTTP-01 may fail depending on Cloudflare settings; use DNS-only while issuing, or rely on Cloudflare's Origin CA / Full (strict) with a valid origin certificate |
| Certificate shows active but browser warns | Verify the certificate covers the exact hostname (wildcards cover one label only) and is issued by a publicly trusted CA (`issuer` shown in the UI) |
| Agent warning “Traefik container cp-traefik was not found” | Set `AGENT_TRAEFIK_CONTAINER` to your Traefik container name on that node |
| No renewal updates after 60 days | Traefik renews automatically; verify the `acme.json` volume is persistent and writable, and Traefik is running |

## Certificate storage and privacy

- Private keys remain in Traefik's `acme.json` on the node. The agent endpoint `/v1/traefik/certificates` uses Node's `X509Certificate` to parse the public certificate DER and returns only metadata.
- Certificate metadata is stored in `ssl_certificates` (domain, primary domain, SANs, issuer, issued/expires dates, status, renewal status, error).
- Alerts: `ssl_pending`, `ssl_expiring`, `ssl_expired`.
