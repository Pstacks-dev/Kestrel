import crypto from 'node:crypto';
import { createVercelSandboxClient, makeSandboxName, SandboxProviderError } from './vercel-sandbox.mjs';
import { decryptSecret, redactSecrets } from './security.mjs';
import { createGitHubInstallationToken } from './github-app.mjs';

const ROOT = '/vercel/sandbox/kestrel-project';
const MAX_LOG_BYTES_PER_JOB = 10 * 1024 * 1024;
const UPLOAD_LIMITS = { files: 500, bytes: 250 * 1024 * 1024 };

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function safeRelative(value) {
  const raw = String(value || '').replace(/\\/g, '/');
  if (!raw || raw.startsWith('/') || /[\u0000-\u001f\u007f]/.test(raw)) return null;
  const parts = raw.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return null;
  return raw;
}

function sandboxCredentialsConfigured(env = process.env) {
  return Boolean(env.VERCEL_TOKEN && env.VERCEL_PROJECT_ID && (env.VERCEL_TEAM_ID || env.VERCEL_ORG_ID));
}

export function sandboxPipelineConfigured(env = process.env) {
  return sandboxCredentialsConfigured(env);
}

// Supabase Storage helpers mirror server/routes/project-files.mjs so upload-only
// projects stage exactly like the legacy worker path, but inside the sandbox.
function storageConfig(env = process.env) {
  const url = env.SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('Project file storage is not configured');
  return { url: url.replace(/\/$/, ''), key };
}

async function storageRequest(path, options = {}, env = process.env, fetchImpl = fetch) {
  const { url, key } = storageConfig(env);
  const response = await fetchImpl(`${url}/storage/v1${path}`, {
    ...options,
    headers: { apikey: key, Authorization: `Bearer ${key}`, ...(options.headers || {}) },
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!response.ok) {
    const error = new Error(data?.message || data?.error || 'Storage operation failed');
    error.status = response.status;
    throw error;
  }
  return data;
}

async function listUploadFiles({ organizationId, projectId }, env, fetchImpl, bucket = 'kestrel-project-files') {
  const root = [organizationId, projectId].join('/');
  const files = [];
  let total = 0;
  async function walk(prefix, relative, depth = 0) {
    if (depth > 20) throw Object.assign(new Error('Uploaded source folder nesting is too deep'), { status: 413 });
    const entries = await storageRequest(`/object/list/${bucket}`, {
      method: 'POST',
      body: JSON.stringify({ prefix, limit: 500, offset: 0, sortBy: { column: 'name', order: 'asc' } }),
    }, env, fetchImpl);
    for (const entry of entries || []) {
      const rel = safeRelative([relative, entry.name].filter(Boolean).join('/'));
      if (!rel) continue;
      if (!entry.id && !entry.metadata) { await walk(`${prefix}/${entry.name}`, rel, depth + 1); continue; }
      const sizeBytes = Number(entry.metadata?.size || 0);
      total += sizeBytes;
      if (files.length >= UPLOAD_LIMITS.files || total > UPLOAD_LIMITS.bytes) {
        throw Object.assign(new Error('Uploaded source exceeds the 500-file or 250 MiB execution limit'), { status: 413 });
      }
      const objectKey = `${root}/${rel}`;
      const signed = await storageRequest(`/object/sign/${bucket}/${objectKey.split('/').map(encodeURIComponent).join('/')}`, {
        method: 'POST', body: JSON.stringify({ expiresIn: 600 }),
      }, env, fetchImpl);
      const { url } = storageConfig(env);
      const signedUrl = signed?.signedURL || signed?.signedUrl;
      if (!signedUrl) throw new Error('Storage did not return a source download URL');
      files.push({ path: rel, sizeBytes, url: signedUrl.startsWith('http') ? signedUrl : `${url}/storage/v1${signedUrl.startsWith('/') ? '' : '/'}${signedUrl}` });
    }
  }
  await walk(root, '');
  return { files, totalBytes: total };
}

function buildJobScript({ job, project, sourceToken, uploadFiles }) {
  const lines = ['set -eu'];
  if (project.source_type === 'upload') {
    lines.push(`mkdir -p ${shellQuote(ROOT)}`);
    for (const file of uploadFiles || []) {
      const dest = `${ROOT}/${file.path}`;
      const dir = dest.slice(0, dest.lastIndexOf('/'));
      lines.push(`mkdir -p ${shellQuote(dir)}`);
      lines.push(`curl -fsSL ${shellQuote(file.url)} -o ${shellQuote(dest)}`);
    }
    if (!uploadFiles?.length) lines.push(`echo 'This uploaded project contains no files' >&2; exit 1`);
  } else {
    const repo = String(project.repository_url || '');
    const branch = String(job.branch || project.default_branch || 'main');
    // The installation token travels via the GIT_CONFIG_* env vars (see
    // commandEnvForJob), never in the script text or process argv.
    lines.push(`git clone --depth 1 --single-branch --branch ${shellQuote(branch)} -- ${shellQuote(repo)} ${shellQuote(ROOT)}`);
    if (job.commit_sha) {
      lines.push(`git -C ${shellQuote(ROOT)} fetch --depth 1 origin ${shellQuote(job.commit_sha)}`);
      lines.push(`git -C ${shellQuote(ROOT)} checkout --detach ${shellQuote(job.commit_sha)}`);
    }
  }
  const wd = job.working_directory && job.working_directory !== '.' ? `${ROOT}/${job.working_directory}` : ROOT;
  lines.push(`cd ${shellQuote(wd)}`);
  // Project secrets are passed through the sandbox command env, not exports in
  // the script, so they never appear in the command payload or echoed logs.
  lines.push(job.command);
  return lines.join('\n');
}

export function commandEnvForJob({ secrets = {}, sourceToken = null } = {}) {
  const env = { CI: 'true', KESTREL: 'true' };
  for (const [name, value] of Object.entries(secrets || {})) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && typeof value === 'string') env[name] = value;
  }
  if (sourceToken) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.extraheader';
    env.GIT_CONFIG_VALUE_0 = 'AUTHORIZATION: basic ' + Buffer.from(`x-access-token:${sourceToken}`).toString('base64');
  }
  return env;
}

async function resolveSourceToken(job, project, { query, fetchImpl }) {
  if (!project.github_installation_id || project.source_type !== 'git') return null;
  const parsed = new URL(project.repository_url);
  const parts = parsed.pathname.replace(/\.git$/i, '').split('/').filter(Boolean);
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'github.com' || parts.length !== 2) {
    throw new Error('Private GitHub repository URL is invalid');
  }
  const linked = await query(
    'select installation_id from public.github_app_installations where organization_id = $1 and installation_id = $2 and suspended_at is null',
    [project.organization_id, project.github_installation_id],
  );
  if (!linked.rowCount) throw new Error('The GitHub App installation for this project is no longer connected');
  const issued = await createGitHubInstallationToken(project.github_installation_id, {
    repository: `${parts[0]}/${parts[1]}`,
    permissions: { contents: 'read' },
    fetchImpl,
  });
  return issued.token;
}

async function loadProjectSecrets(query, projectId) {
  const result = await query('select name, encrypted_value, iv, auth_tag from public.project_secrets where project_id = $1', [projectId]);
  const secrets = {};
  for (const row of result.rows) {
    try { secrets[row.name] = decryptSecret(row.encrypted_value, row.iv, row.auth_tag); } catch { /* skip corrupt secret */ }
  }
  return secrets;
}

async function insertLogs(query, jobId, entries, secretValues) {
  for (const entry of entries) {
    const message = redactSecrets(String(entry.message || ''), secretValues).slice(0, 8000);
    if (message) await query('insert into public.job_logs(job_id, stream, message) values($1,$2,$3)', [jobId, entry.stream, message]);
  }
}

function splitLog(text, stream) {
  return String(text || '').split(/\r?\n/).filter((l) => l.length).map((message) => ({ stream, message }));
}

async function heartbeat(query, lastResult) {
  const result = lastResult === 'sandbox_dispatched' ? 'sandbox_dispatched' : 'sandbox_polled';
  await query(
    `insert into public.execution_backend_heartbeats(backend, last_seen_at, last_result, updated_at)
     values('vercel-sandbox', now(), $1, now())
     on conflict (backend) do update set last_seen_at = now(), last_result = excluded.last_result, updated_at = now()`,
    [result],
  ).catch(() => {});
}

async function dispatchOne({ query, transaction, provider, env, fetchImpl }) {
  const claimed = await transaction(async (c) => {
    // Skip downstream jobs whose dependencies failed (mirrors recover_stale_leases).
    for (let pass = 0; pass < 100; pass += 1) {
      const skipped = await c.query(
        `update public.jobs j set status='skipped', finished_at=now(), exit_code=125
         where j.status='queued' and exists (
           select 1 from public.jobs d where d.run_id=j.run_id and d.external_id=any(j.needs)
             and d.status in ('failed','canceled','skipped'))`,
      );
      if (!skipped.rowCount) break;
    }
    const candidate = await c.query(
      `select j.id, j.run_id, j.external_id, j.name, j.command, j.timeout_seconds, j.max_retries, j.attempt,
              j.working_directory, j.cpu_millicores, j.memory_limit_mb, j.job_type,
              r.branch, r.commit_sha, p.id as project_id, p.organization_id,
              p.repository_url, p.source_type, p.default_branch, p.github_installation_id
       from public.jobs j
       join public.pipeline_runs r on r.id = j.run_id
       join public.projects p on p.id = r.project_id
       where j.status='queued' and j.available_at <= now() and j.job_type='build'
         and not exists (
           select 1 from unnest(j.needs) d(id)
           join public.jobs dep on dep.run_id=j.run_id and dep.external_id=d.id
           where dep.status not in ('succeeded'))
       order by j.created_at
       limit 1 for update of j skip locked`,
    );
    if (!candidate.rowCount) return null;
    const job = candidate.rows[0];
    const leaseSeconds = Math.min(2700, Math.max(120, Number(job.timeout_seconds || 1800) + 300));
    const updated = await c.query(
      `update public.jobs set status='running', attempt=attempt+1, started_at=now(),
         lease_expires_at = now() + make_interval(secs => $2::int)
       where id=$1 returning attempt`,
      [job.id, leaseSeconds],
    );
    const providerName = makeSandboxName();
    await c.query(
      `insert into public.sandbox_runs(job_id, run_id, organization_id, project_id, provider_name, region, vcpus, status, lease_expires_at)
       values($1,$2,$3,$4,$5,$6,$7,'provisioning', now() + make_interval(secs => $8::int))`,
      [job.id, job.run_id, job.organization_id, job.project_id, providerName,
        env.KESTREL_SANDBOX_REGION || 'iad1', 2, leaseSeconds],
    );
    await c.query("update public.pipeline_runs set status='running' where id=$1 and status='queued'", [job.run_id]);
    return { ...job, attempt: updated.rows[0].attempt, providerName, leaseSeconds };
  });
  if (!claimed) return null;

  const { job, providerName, leaseSeconds } = claimed;
  const project = {
    id: job.project_id, organization_id: job.organization_id, repository_url: job.repository_url,
    source_type: job.source_type, default_branch: job.default_branch, github_installation_id: job.github_installation_id,
  };
  let sandboxRow;
  try {
    const secrets = await loadProjectSecrets(query, job.project_id);
    const secretValues = Object.values(secrets).filter(Boolean);
    let sourceToken = null;
    let uploadFiles = null;
    if (project.source_type === 'upload') {
      const listed = await listUploadFiles(
        { organizationId: project.organization_id, projectId: project.id }, env, fetchImpl,
      );
      uploadFiles = listed.files;
    } else {
      sourceToken = await resolveSourceToken(job, project, { query, fetchImpl });
      if (sourceToken) secretValues.push(sourceToken);
    }
    const created = await provider.create({
      name: providerName,
      vcpus: 2,
      timeoutMs: leaseSeconds * 1000,
      region: env.KESTREL_SANDBOX_REGION || 'iad1',
      tags: { managedBy: 'kestrel', jobId: String(job.id).slice(0, 32) },
    });
    const sessionId = created?.session?.id || created?.sandbox?.currentSessionId;
    if (!sessionId) throw new SandboxProviderError('Sandbox provider did not return a session');
    const script = buildJobScript({ job, project, sourceToken, uploadFiles });
    const commandEnv = commandEnvForJob({ secrets, sourceToken });
    const command = await provider.startCommand(sessionId, {
      command: 'bash', args: ['-lc', script], cwd: '/vercel/sandbox',
      timeoutMs: Math.min(5 * 3600 * 1000, leaseSeconds * 1000), env: commandEnv,
    });
    await query(
      `update public.sandbox_runs set provider_session_id=$2, provider_command_id=$3, status='running', started_at=now(), updated_at=now()
       where job_id=$1`,
      [job.id, sessionId, command.id],
    );
    await insertLogs(query, job.id, [{ stream: 'system', message: `Sandbox ${providerName} started (command ${command.id})` }], secretValues);
    await heartbeat(query, 'sandbox_dispatched');
    sandboxRow = { jobId: job.id, providerName, sessionId, commandId: command.id };
    return sandboxRow;
  } catch (error) {
    const message = redactSecrets(String(error?.message || 'Sandbox dispatch failed')).slice(0, 500);
    await query(
      `update public.sandbox_runs set status='failed', error_message=$2, finished_at=now(), updated_at=now() where job_id=$1`,
      [job.id, message],
    ).catch(() => {});
    await finishJob(query, transaction, job, 1, 0, message).catch(() => {});
    try { await provider.delete(providerName); } catch { /* best effort */ }
    return { jobId: job.id, providerName, error: message };
  }
}

async function finishJob(query, transaction, job, exitCode, durationMs, errorMessage) {
  const finalFailed = Number(exitCode) !== 0;
  await transaction(async (c) => {
    const current = await c.query('select id, status, attempt, max_retries, run_id from public.jobs where id=$1 for update', [job.id]);
    if (!current.rowCount || current.rows[0].status !== 'running') return;
    const row = current.rows[0];
    const retry = finalFailed && row.attempt <= row.max_retries;
    if (retry) {
      await c.query(
        `update public.jobs set status='queued', worker_id=null, lease_token=null, lease_expires_at=null,
           available_at = now() + make_interval(secs => (least(300, 10 * power(2, least(attempt - 1, 5))))::int),
           exit_code=null, finished_at=null, started_at=null where id=$1`,
        [job.id],
      );
      await c.query('insert into public.job_logs(job_id, stream, message) values($1,$2,$3)',
        [job.id, 'system', 'Job failed; retry scheduled because attempts remain']);
    } else {
      await c.query(
        `update public.jobs set status=$2, exit_code=$3, duration_ms=$4, finished_at=now(),
           lease_token=null, lease_expires_at=null where id=$1`,
        [job.id, finalFailed ? 'failed' : 'succeeded', Number(exitCode), Math.max(0, Number(durationMs || 0))],
      );
    }
    for (let pass = 0; pass < 100; pass += 1) {
      const skipped = await c.query(
        `update public.jobs j set status='skipped', finished_at=now(), exit_code=125
         where j.run_id=$1 and j.status='queued' and exists (
           select 1 from public.jobs d where d.run_id=j.run_id and d.external_id=any(j.needs)
             and d.status in ('failed','canceled','skipped'))`,
        [row.run_id],
      );
      if (!skipped.rowCount) break;
    }
    await c.query(
      `update public.pipeline_runs r set
         status = case
           when exists(select 1 from public.jobs j where j.run_id=r.id and j.status='failed')
             and not exists(select 1 from public.jobs j where j.run_id=r.id and j.status in ('queued','running')) then 'failed'
           when exists(select 1 from public.jobs j where j.run_id=r.id and j.status='canceled')
             and not exists(select 1 from public.jobs j where j.run_id=r.id and j.status in ('queued','running')) then 'canceled'
           when not exists(select 1 from public.jobs j where j.run_id=r.id and j.status in ('queued','running')) then 'succeeded'
           else 'running' end,
         finished_at = case when not exists(select 1 from public.jobs j where j.run_id=r.id and j.status in ('queued','running')) then now() else null end
       where r.id=$1`,
      [row.run_id],
    );
    await c.query(
      `insert into public.managed_hosting_automation_queue(pipeline_run_id, organization_id, project_id, branch, commit_sha)
       select r.id, p.organization_id, p.id, r.branch, r.commit_sha
       from public.pipeline_runs r join public.projects p on p.id=r.project_id
       where r.id=$1 and r.status='succeeded' and r.commit_sha is not null
       on conflict (pipeline_run_id) do nothing`,
      [row.run_id],
    );
    if (errorMessage) {
      await c.query('insert into public.job_logs(job_id, stream, message) values($1,$2,$3)', [job.id, 'system', String(errorMessage).slice(0, 500)]);
    }
  });
}

async function pollRunning({ query, transaction, provider, env, logger }) {
  const rows = await query(
    `select sr.job_id, sr.provider_name, sr.provider_session_id, sr.provider_command_id, sr.started_at,
            j.timeout_seconds, j.max_retries, j.attempt, j.run_id
     from public.sandbox_runs sr join public.jobs j on j.id = sr.job_id
     where sr.status='running' and j.status='running'
     order by sr.created_at limit 20`,
  );
  let polled = 0;
  let finished = 0;
  for (const row of rows.rows) {
    polled += 1;
    try {
      if (!row.provider_session_id || !row.provider_command_id) continue;
      const command = await provider.getCommand(row.provider_session_id, row.provider_command_id);
      const exitCode = command.exitCode === null || command.exitCode === undefined ? null : Number(command.exitCode);
      if (exitCode === null) {
        // Still running: only refresh the lease. Logs are written once at
        // completion (below) — re-streaming the cumulative buffer each poll
        // would duplicate every line in job_logs.
        await query("update public.sandbox_runs set lease_expires_at = now() + interval '20 minutes', updated_at=now() where job_id=$1", [row.job_id]);
        continue;
      }
      const logs = await provider.getCommandLogs(row.provider_session_id, row.provider_command_id, { maxBytes: MAX_LOG_BYTES_PER_JOB });
      const entries = [...splitLog(logs.stdout, 'stdout'), ...splitLog(logs.stderr, 'stderr')].slice(0, 2000);
      await insertLogs(query, row.job_id, entries, []);
      const durationMs = command.durationMs ? Number(command.durationMs) : (row.started_at ? Date.now() - new Date(row.started_at).getTime() : 0);
      await query(
        `update public.sandbox_runs set status=$2, exit_code=$3, duration_ms=$4, finished_at=now(), updated_at=now() where job_id=$1`,
        [row.job_id, exitCode === 0 ? 'succeeded' : 'failed', exitCode, durationMs],
      );
      await finishJob(query, transaction, { id: row.job_id }, exitCode, durationMs, exitCode === 0 ? null : `Sandbox command exited with code ${exitCode}`);
      try { await provider.delete(row.provider_name); } catch { /* best effort cleanup */ }
      finished += 1;
    } catch (error) {
      logger?.error?.('Sandbox poll failed', { jobId: row.job_id, message: redactSecrets(String(error?.message || '')) });
    }
  }
  await heartbeat(query, 'sandbox_polled');
  return { polled, finished };
}

async function reapExpired({ query, transaction, provider, logger }) {
  const rows = await query(
    `select sr.job_id, sr.provider_name, j.run_id, j.attempt, j.max_retries
     from public.sandbox_runs sr join public.jobs j on j.id = sr.job_id
     where sr.status in ('provisioning','running') and sr.lease_expires_at <= now()
     order by sr.created_at limit 20`,
  );
  let reaped = 0;
  for (const row of rows.rows) {
    await query(
      `update public.sandbox_runs set status='timed_out', error_message='Sandbox lease expired', finished_at=now(), updated_at=now() where job_id=$1`,
      [row.job_id],
    );
    await finishJob(query, transaction, { id: row.job_id }, 124, 0, 'Sandbox lease expired; job will be retried if attempts remain');
    try { await provider.delete(row.provider_name); } catch { /* best effort */ }
    reaped += 1;
  }
  return { reaped };
}

export async function processSandboxPipeline({ query, transaction, provider, env = process.env, fetchImpl = fetch, logger = console, maxDispatch = 3 }) {
  if (!sandboxPipelineConfigured(env)) return { skipped: 'sandbox_not_configured', dispatched: 0, polled: 0, finished: 0, reaped: 0 };
  const activeProvider = provider || createVercelSandboxClient({ env, fetchImpl });
  const deps = { query, transaction, provider: activeProvider, env, fetchImpl, logger };
  let dispatched = 0;
  for (let i = 0; i < Math.max(0, Math.min(10, Number(maxDispatch) || 3)); i += 1) {
    const one = await dispatchOne(deps);
    if (!one) break;
    dispatched += 1;
  }
  const { polled, finished } = await pollRunning(deps);
  const { reaped } = await reapExpired(deps);
  if (!dispatched && !polled) await heartbeat(query, 'sandbox_polled');
  return { dispatched, polled, finished, reaped };
}

export function startSandboxPipelinePoller(deps, intervalMs = 15000) {
  let stopped = false;
  let inFlight = null;
  const tick = () => {
    if (stopped || inFlight) return inFlight;
    inFlight = processSandboxPipeline(deps).catch((error) => {
      deps.logger?.error?.('Sandbox pipeline poll failed', { message: redactSecrets(String(error?.message || '')) });
    }).finally(() => { inFlight = null; });
    return inFlight;
  };
  const timer = setInterval(() => { void tick(); }, intervalMs);
  timer.unref?.();
  void tick();
  return async () => { stopped = true; clearInterval(timer); await inFlight; };
}

export { buildJobScript, shellQuote };
