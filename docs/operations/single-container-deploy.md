# Single-container deployment (Fly.io / Railway)

One image serves UI + API: `server/control-plane.mjs` serves the built
frontend from `dist/` (`KESTREL_SERVE_FRONTEND=true`) and the API from the
same process. The build file is **`Dockerfile.app`** (canonical for both
platforms — `fly.toml` and `railway.json` point at it).

## Architecture

- **Database:** external Postgres via `DATABASE_URL` (Neon recommended).
  Use the **direct (non-pooled)** connection string: migrations/DDL and the
  long-running pollers work best on direct connections, and the app caps
  its pool at `DB_POOL_MAX=5`.
- **Auth:** built-in JWT (`/api/auth/*` on the control plane). No Supabase
  browser keys are baked into the image; `src/lib-supabase.ts` falls back
  to the built-in endpoints when `VITE_SUPABASE_URL`/`VITE_SUPABASE_ANON_KEY`
  are absent at build time.
- **Storage:** `KESTREL_STORAGE=disabled` — no Supabase object storage.
  Artifact and project-file uploads are unavailable in this profile; Git-
  backed projects and persistent workers are the execution path.
- **Execution:** `KESTREL_EXECUTION_MODE=persistent-workers`,
  `KESTREL_MIN_READY_WORKERS=0` (sandbox/Vercel credentials are out of scope
  for this deploy). `/api/ready` reports `ok:false` until a worker registers
  and keeps heartbeating — that is an honest readiness signal, not a bug.
  Platform health checks use `/api/health` (liveness).

## Required secrets (each ≥ 32 chars unless noted)

| Secret | Purpose |
| --- | --- |
| `DATABASE_URL` | Neon direct Postgres URL; schema must already be migrated (`npm run migrate`) |
| `KESTREL_ENCRYPTION_KEY` | Encrypts project secrets + provider/registry credentials (AES-256-GCM) |
| `JWT_SECRET` | Signs built-in JWTs; server refuses in production without it |
| `KESTREL_CRON_SECRET` | Authenticates `/api/cron/*` lease-recovery and queue endpoints |

Preflight (`scripts/check-env.mjs` → `server/lib/production-preflight.mjs`)
rejects `DB_SSL=disable` and `DB_SSL_REJECT_UNAUTHORIZED=false` in
production — leave both unset so the platform TLS to Neon is verified.

Optional later: `GITHUB_APP_ID` + `GITHUB_APP_PRIVATE_KEY` (and
`GITHUB_APP_WEBHOOK_SECRET`) enable GitHub App installation import/webhooks.

## Fly.io

```bash
fly launch --no-deploy          # creates app; keep the name/region from fly.toml
fly secrets set DATABASE_URL=... KESTREL_ENCRYPTION_KEY=... JWT_SECRET=... \
  KESTREL_CRON_SECRET=...
fly deploy
fly logs                        # then curl https://kestrel-ci.fly.dev/api/health
```

Fly sets `PORT=8080`; non-secret env lives in `fly.toml` `[env]` (mirrors the
Dockerfile defaults).

## Railway

```bash
railway init                    # or connect the repo in the dashboard
railway variables --set DATABASE_URL=...
railway variables --set KESTREL_ENCRYPTION_KEY=...
railway variables --set JWT_SECRET=...
railway variables --set KESTREL_CRON_SECRET=...
railway up                      # builds ./Dockerfile.app per railway.json
```

Railway injects `PORT`; the app reads `process.env.PORT` (fallback 8080).
Generate a domain in the service settings to get the public URL, then check
`/api/health`.

## Notes

- **First user** registered via `/api/auth/signup` becomes `platform_admin`
  (see `server/control-plane.mjs`); register promptly after deploy.
- **Workers** run outside the container (`npm run start:worker` on your own
  host/VM). Provision one from the workspace UI, then point the worker at
  the public API URL with its one-time token.
- The in-process pollers (lease recovery, managed-hosting queue, sandbox
  pipeline) run automatically in standalone mode — no external cron needed.
