# Sandbox-only CI/CD and zero-credential deploys

## Feasibility verdict

Yes — with one honest boundary.

**100% sandbox CI: yes.** Every pipeline job (install, lint, test, build) can run
inside an ephemeral Vercel Sandbox microVM. The control plane stays stateless:
a cron tick claims one queued job per sandbox, starts the command detached,
polls it to completion, streams bounded logs into `job_logs`, finalizes the job
(and its retries/skips/downstream run status) exactly like the old worker path,
then deletes the sandbox. No Docker daemon, no VM pool, no persistent worker
host, and no Kestrel-owned hardware is involved at any point
(`server/lib/sandbox-pipeline.mjs`, `/api/cron/sandbox-pipeline`, pg_cron
schedule in migration 044, standalone poller in `server/control-plane.mjs`).

**Zero-credential permanent deploys into a user's own provider account: no —
and no provider offers it.** Every free host requires *some* account-bound
auth (an API token, or an OAuth/email-link sign-in) before it will create a
site in your name. Anonymous, keyless account creation would be an abuse
magnet and every host blocks it.

**Zero-credential *for the user*: yes.** The tenant never pastes a key.
Kestrel resolves credentials in this order:

1. **Tenant connection** — if the workspace already connected a provider
   (verified, encrypted at rest), use it.
2. **Operator pool** — the platform operator configures their own free-tier
   provider accounts once via env vars (`RENDER_API_KEY`, `VERCEL_TOKEN`,
   `NETLIFY_AUTH_TOKEN`, `CLOUDFLARE_API_TOKEN`, `KOYEB_API_TOKEN`,
   `DENO_DEPLOY_TOKEN`, `SURGE_TOKEN`, `HF_TOKEN`/`HF_USERNAME`,
   `RAILWAY_API_TOKEN`, …). Kestrel deploys instantly on the pool and records
   an `instant_deployments` row with a **claim token** (only its SHA-256 hash
   is stored) so the site can be claimed into the user's own account later.
3. **Claim handoff** — when no pool exists, Kestrel returns a one-click URL
   into the provider's own "create project" flow, pre-filled with the repo
   (`ZERO_CREDENTIAL_HANDOFFS` in `server/lib/hosting-providers.mjs`). The
   user signs in with the provider (OAuth / email link) and confirms once.
   No key ever touches Kestrel.

This is the cleanest safe architecture: pooled accounts are rate-limited and
revocable by the operator, claim links expire (7 days), and tenants keep full
ownership of sites they claim.

## Providers (15 adapters, ≥10 free-tier)

Tenant-key, pooled, or claimable: Render, Railway, Vercel, Netlify, Cloudflare
Pages, Koyeb, Deno Deploy, Surge, GitHub Pages, Hugging Face Spaces (+ Fly.io,
Google Cloud Run, AWS ECS Express, DigitalOcean, Heroku via tenant keys).
Framework/runtime detection reuses `detectProjectProfile` /
`rankHostingProviders`; zero-credential providers get a ranking bonus and the
UI defaults to "Automatic — best free host, no key needed".

## Enabling sandbox CI

1. Set `KESTREL_EXECUTION_MODE=sandbox` plus `VERCEL_TOKEN`,
   `VERCEL_PROJECT_ID`, `VERCEL_TEAM_ID` (the same vars the sandbox client
   already required).
2. Apply migrations 042–044 (`npm run migrate`).
3. Ensure a scheduler hits `GET /api/cron/sandbox-pipeline` every minute with
   the cron bearer secret — Supabase pg_cron (migration 044, needs the
   `kestrel_api_url` / `kestrel_cron_secret` Vault secrets from migration 030),
   Vercel Cron (already in `vercel.json`), or standalone mode (the poller
   starts automatically with `node server/control-plane.mjs`).
4. `GET /api/ready` now reports `execution.mode: "vercel-sandbox"` and gates
   readiness on sandbox credentials + a fresh `vercel-sandbox` heartbeat
   instead of online workers.

Legacy Docker/worker/compute paths remain in the codebase for existing
deployments but are no longer required; new sandbox runs never touch them.
`deployment` jobs (host-bound container releases) are intentionally **not**
dispatched to sandboxes — they stay on the worker claim path.

## Claim flow

- `POST /api/projects/:projectId/managed-deployments` returns
  `{ mode: 'claim', claimUrl, claimToken }` or
  `{ mode: 'pooled', claimUrl, claimToken }` (202) instead of a 409 when no
  tenant key exists. The UI opens the claim URL for the user.
- `GET /api/projects/:projectId/instant-deployments` lists ledger rows.
- `POST /api/instant-deployments/:claimId/claim` with `{ claimToken }`
  marks a pooled deployment claimed (single-use; hash cleared).
