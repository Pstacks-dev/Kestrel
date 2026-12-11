-- Sandboxed CI execution and zero-credential instant deployments.
--
-- Kestrel pipeline jobs run exclusively inside ephemeral Vercel Sandbox
-- microVMs. The tables below let the stateless control plane drive those
-- sandboxes durably across serverless invocations:
--
-- * sandbox_runs claims one queued job per ephemeral sandbox, records the
--   provider command id, and preserves the exact tenant it belongs to so a
--   later cron poll can finish the job without any persistent worker.
-- * instant_deployments is the operator-pooled deployment ledger. A row is
--   written only after a real provider deployment has been created with a
--   platform-managed credential (or with a verified tenant credential).
--   The stored handoff contains a short-lived claim token hash and a signed
--   "claim to your own account" URL, so the tenant never pastes a provider
--   API key into Kestrel.

create table if not exists public.sandbox_runs (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null unique references public.jobs(id) on delete cascade,
  run_id uuid not null references public.pipeline_runs(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  provider text not null default 'vercel' check (provider in ('vercel')),
  provider_name text not null unique,
  provider_session_id text,
  provider_command_id text,
  region text not null default 'iad1',
  vcpus integer not null default 2 check (vcpus between 1 and 4),
  status text not null default 'provisioning'
    check (status in ('provisioning','running','succeeded','failed','timed_out','canceled','cleanup')),
  exit_code integer,
  duration_ms bigint,
  error_message text,
  claimed_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  lease_expires_at timestamptz not null default (now() + interval '20 minutes'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_sandbox_runs_poll
  on public.sandbox_runs(status, lease_expires_at, created_at)
  where status in ('provisioning','running');
create index if not exists idx_sandbox_runs_org_created
  on public.sandbox_runs(organization_id, created_at desc);
create index if not exists idx_sandbox_runs_project_created
  on public.sandbox_runs(project_id, created_at desc);

alter table public.sandbox_runs enable row level security;
-- Sandbox execution state is server-only. Browser clients use the control-plane API.
revoke all on public.sandbox_runs from anon, authenticated;
grant all on public.sandbox_runs to service_role;

create table if not exists public.instant_deployments (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  project_id uuid not null references public.projects(id) on delete cascade,
  provider_id text not null check (length(provider_id) between 1 and 64),
  status text not null default 'deploying'
    check (status in ('deploying','live','failed','claimable','claimed','expired')),
  branch text not null default 'main',
  commit_sha text,
  provider_url text,
  claim_url text,
  claim_token_hash text,
  claim_expires_at timestamptz,
  claimed_at timestamptz,
  resource_metadata jsonb not null default '{}'::jsonb,
  error_message text,
  created_by uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_instant_deployments_project
  on public.instant_deployments(project_id, created_at desc);
create index if not exists idx_instant_deployments_org
  on public.instant_deployments(organization_id, created_at desc);
create index if not exists idx_instant_deployments_claim
  on public.instant_deployments(claim_token_hash)
  where claim_token_hash is not null;

alter table public.instant_deployments enable row level security;
revoke all on public.instant_deployments from anon, authenticated;
grant all on public.instant_deployments to service_role;

-- The sandbox poller is the source of truth for job completion. Extend the
-- heartbeat table so /api/ready can report sandbox dispatch health exactly
-- like it does for ephemeral GitHub-hosted runners.
alter table public.execution_backend_heartbeats
  drop constraint if exists execution_backend_heartbeats_backend_check;
alter table public.execution_backend_heartbeats
  add constraint execution_backend_heartbeats_backend_check
  check (backend in ('github-actions','vercel-sandbox'));
alter table public.execution_backend_heartbeats
  drop constraint if exists execution_backend_heartbeats_last_result_check;
alter table public.execution_backend_heartbeats
  add constraint execution_backend_heartbeats_last_result_check
  check (last_result in ('polling','queue_empty','worker_provisioned','sandbox_dispatched','sandbox_polled'));
