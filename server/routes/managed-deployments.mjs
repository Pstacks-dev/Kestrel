import crypto from 'node:crypto';
import { decryptSecret, redactSecrets } from '../lib/security.mjs';
import { parseGitHubRepository } from './git-import.mjs';
import { detectProjectProfile, rankHostingProviders, pooledCredentialsFor, ZERO_CREDENTIAL_HANDOFFS } from '../lib/hosting-providers.mjs';
import {
  ACTIVE_MANAGED_PROVIDERS, AUTOMATIC_MANAGED_PROVIDERS, INSTANT_PROVIDERS, createManagedProviderDeployment, deployManagedProviderService,
  getManagedProviderDeployment, getManagedProviderDeploymentLogs, rollbackManagedProviderDeployment,
} from '../lib/hosting-managed-adapters.mjs';
import { createGitHubInstallationToken } from '../lib/github-app.mjs';
import { deleteHerokuApp, resolveHerokuSourceArchiveUrl } from '../lib/hosting-heroku.mjs';
import { HEROKU_DYNO_PLANS, HEROKU_PRICING_CATALOG_VERSION, validateHerokuCostApproval } from '../lib/heroku-pricing.mjs';

const WRITE_ROLES = ['owner', 'admin', 'developer'];
const API_HEADERS = {
  Accept: 'application/vnd.github+json',
  'X-GitHub-Api-Version': '2022-11-28',
  'User-Agent': 'Kestrel-Managed-Deployments',
};

function fail(res, status, error) { return res.status(status).json({ error }); }

async function githubJson(url, fetchImpl, token = null) {
  const headers = token ? { ...API_HEADERS, Authorization: `Bearer ${token}` } : API_HEADERS;
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw Object.assign(new Error('GitHub repository inspection failed'), { status: response.status });
  return response.json();
}

function normalizeGitHubBuildContext(value) {
  const context = String(value || '.');
  if (context === '.') return '';
  if (context.startsWith('/') || /^[A-Za-z]:/.test(context) || context.includes('\\') || context.includes('\0')) {
    throw new Error('Project build context must be a repository-relative path');
  }
  const segments = context.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error('Project build context contains an unsafe path segment');
  }
  return segments.map(encodeURIComponent).join('/');
}

async function inspectProject(repository, ref, fetchImpl, token = null, buildContext = '.') {
  const base = `https://api.github.com/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}`;
  const contextPath = normalizeGitHubBuildContext(buildContext);
  const contentsPath = contextPath ? `contents/${contextPath}` : 'contents/';
  const root = await githubJson(`${base}/${contentsPath}?ref=${encodeURIComponent(ref)}`, fetchImpl, token);
  if (!Array.isArray(root)) throw new Error('GitHub project build context could not be inspected');
  const files = root.filter((item) => item.type === 'file').map((item) => item.name);
  let packageJson = null;
  if (files.some((name) => name.toLowerCase() === 'package.json')) {
    const packagePath = contextPath ? `contents/${contextPath}/package.json` : 'contents/package.json';
    const file = await githubJson(`${base}/${packagePath}?ref=${encodeURIComponent(ref)}`, fetchImpl, token);
    try { packageJson = JSON.parse(Buffer.from(file.content || '', 'base64').toString('utf8')); }
    catch { throw new Error('Repository package.json is invalid'); }
  }
  const profile = detectProjectProfile({ files, packageJson });
  profile.rootDir = String(buildContext || '.') === '.' ? '.' : String(buildContext);
  if (profile.needsContainer) {
    const dockerfile = files.find((name) => ['dockerfile', 'containerfile'].includes(String(name).toLowerCase())) || 'Dockerfile';
    profile.dockerfilePath = `./${dockerfile}`;
    profile.dockerContext = '.';
  }
  return profile;
}

async function resolveCommit(repository, branch, suppliedSha, fetchImpl, token = null) {
  const ref = suppliedSha || branch.split('/').map(encodeURIComponent).join('/');
  const base = `https://api.github.com/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.repo)}/commits/${ref}`;
  const commit = await githubJson(base, fetchImpl, token);
  const sha = commit.sha;
  if (!/^[a-fA-F0-9]{40}$/.test(sha || '')) throw new Error('GitHub did not return a valid commit SHA');
  return sha;
}

export async function loadStaticArtifactFiles(query, projectId, artifactIds, storageFetch = fetch, artifactPrefix = '', expectedCommitSha = null) {
  if (!Array.isArray(artifactIds) || artifactIds.length < 1 || artifactIds.length > 5000 ||
      artifactIds.some((id) => typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) ||
      new Set(artifactIds).size !== artifactIds.length) {
    throw Object.assign(new Error('Select between 1 and 5000 unique completed build artifacts for this static deployment'), { status: 422 });
  }
  const result = await query(
    `select a.id, a.name, a.object_key, a.size_bytes, a.sha256
     from public.artifacts a
     join public.pipeline_runs r on r.id = a.run_id
     join public.projects p on p.id = r.project_id
     where a.id = any($1::uuid[]) and p.id = $2 and r.status = 'succeeded'
       and ($3::text is null or r.commit_sha = $3)
       and a.deleted_at is null and (a.expires_at is null or a.expires_at > now())`,
    [artifactIds, projectId, expectedCommitSha],
  );
  if (result.rowCount !== artifactIds.length) throw Object.assign(new Error('One or more selected build artifacts are missing or do not belong to this project'), { status: 422 });
  const storageUrl = process.env.SUPABASE_URL?.replace(/\/$/, '');
  const storageKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!storageUrl || !storageKey) throw Object.assign(new Error('Private artifact storage is not configured'), { status: 503 });
  const names = result.rows.map((artifact) => String(artifact.name || ''));
  let prefix = String(artifactPrefix || '').replace(/^\/+|\/+$/g, '');
  if (!prefix) {
    const common = ['dist', 'build', 'out', 'public'].find((candidate) => names.every((name) => name.startsWith(`${candidate}/`)));
    if (common) prefix = common;
  }
  let total = 0;
  const files = [];
  for (const artifact of result.rows) {
    const storedName = String(artifact.name || '');
    if (prefix && !storedName.startsWith(`${prefix}/`)) throw Object.assign(new Error('A selected artifact is outside the configured static output directory'), { status: 422 });
    const name = prefix ? storedName.slice(prefix.length + 1) : storedName;
    if (!name || name.startsWith('/') || name.includes('\\') ||
        name.split('/').some((part) => !part || part === '.' || part === '..')) throw Object.assign(new Error('A build artifact contains an unsafe file path'), { status: 422 });
    const encodedKey = String(artifact.object_key).split('/').map(encodeURIComponent).join('/');
    const response = await storageFetch(`${storageUrl}/storage/v1/object/kestrel-artifacts/${encodedKey}`, {
      headers: { apikey: storageKey, Authorization: `Bearer ${storageKey}` },
      signal: AbortSignal.timeout(30000),
    });
    if (!response.ok) throw Object.assign(new Error('A selected build artifact could not be downloaded from private storage'), { status: 502 });
    const content = Buffer.from(await response.arrayBuffer());
    if (content.length !== Number(artifact.size_bytes) ||
        crypto.createHash('sha256').update(content).digest('hex') !== artifact.sha256) {
      throw Object.assign(new Error('A selected build artifact failed its size or SHA-256 integrity check'), { status: 422 });
    }
    total += content.length;
    if (total > 50 * 1024 * 1024) throw Object.assign(new Error('Static build output exceeds the 50 MiB provider upload limit'), { status: 413 });
    files.push({ path: name, content });
  }
  return files;
}

async function loadProjectEnvironment(query, projectId) {
  const result = await query(
    'select name, encrypted_value, iv, auth_tag from public.project_secrets where project_id = $1 order by name',
    [projectId],
  );
  const env = {};
  for (const row of result.rows) {
    env[row.name] = decryptSecret(row.encrypted_value, row.iv, row.auth_tag);
  }
  return env;
}

function deploymentView(row) {
  return {
    id: row.id, projectId: row.project_id, provider: row.provider_id,
    status: row.status, branch: row.branch, commitSha: row.commit_sha,
    providerUrl: row.provider_url, rollbackOf: row.rollback_of,
    healthStatus: row.health_status || 'pending', healthCheckedAt: row.health_checked_at || null,
    healthAttemptCount: Number(row.health_attempt_count || 0),
    herokuDynoSize: row.heroku_dyno_size || null,
    herokuDynoQuantity: row.heroku_dyno_quantity == null ? null : Number(row.heroku_dyno_quantity),
    estimatedMonthlyCostUsd: row.estimated_monthly_cost_usd == null ? null : Number(row.estimated_monthly_cost_usd),
    costApprovedAt: row.cost_approved_at || null,
    pricingCatalogVersion: row.pricing_catalog_version || null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

export function registerManagedDeploymentRoutes(app, {
  userAuth, query, transaction, fetchImpl = fetch, storageFetch = fetch,
  createInstallationToken = createGitHubInstallationToken, githubAppConfig,
}) {
  app.get('/api/heroku/dyno-pricing', userAuth, (_req, res) => {
    res.json({ catalogVersion: HEROKU_PRICING_CATALOG_VERSION, plans: HEROKU_DYNO_PLANS });
  });

  app.post('/api/projects/:projectId/managed-deployments', userAuth, async (req, res) => {
    try {
      const projectResult = await query(
        `select p.id, p.organization_id, p.name, p.repository_url, p.default_branch,
                p.source_type, p.github_installation_id, p.oci_build_context, m.role
         from public.projects p
         join public.organization_members m on m.organization_id = p.organization_id
         where p.id = $1 and m.user_id = $2`,
        [req.params.projectId, req.user.id],
      );
      if (!projectResult.rowCount) return fail(res, 404, 'Project not found');
      const project = projectResult.rows[0];
      if (!WRITE_ROLES.includes(project.role)) return fail(res, 403, 'Developer access is required to deploy this project');
      const repository = parseGitHubRepository(project.repository_url);
      if (project.source_type !== 'git' || !repository) {
        return fail(res, 422, 'Managed source deployments currently require a public GitHub repository');
      }

      // Public repositories remain available without a GitHub App. Private repositories
      // use a short-lived, repository-scoped installation token held only in memory.
      let sourceToken = null;
      if (project.github_installation_id) {
        const installation = await query(
          `select installation_id from public.github_app_installations
           where installation_id = $1 and organization_id = $2 and suspended_at is null`,
          [project.github_installation_id, project.organization_id],
        );
        if (!installation.rowCount) {
          return fail(res, 409, 'The GitHub App installation for this project is missing, suspended, or not connected to this workspace.');
        }
        try {
          const issued = await createInstallationToken(installation.rows[0].installation_id, {
            repository: `${repository.owner}/${repository.repo}`,
            permissions: { contents: 'read' },
            fetchImpl,
            ...(githubAppConfig ? { config: githubAppConfig } : {}),
          });
          sourceToken = issued.token;
        } catch (error) {
          if (/GitHub App is not configured/i.test(error.message || '')) {
            return fail(res, 503, 'The Kestrel GitHub App is not configured. Configure the GitHub App before deploying private repositories.');
          }
          if ([401, 403, 404].includes(error.status)) {
            return fail(res, 409, 'The Kestrel GitHub App cannot access this repository. Check the installation and repository contents permission.');
          }
          throw error;
        }
      }
      const branch = String(req.body?.branch || project.default_branch || 'main');
      const commitSha = await resolveCommit(repository, branch, req.body?.commitSha, fetchImpl, sourceToken);
      const profile = await inspectProject(repository, commitSha, fetchImpl, sourceToken, project.oci_build_context || '.');
      const compatible = rankHostingProviders(profile, {});
      const requestedProvider = String(req.body?.providerId || 'auto');
      if (requestedProvider !== 'auto' && !ACTIVE_MANAGED_PROVIDERS.includes(requestedProvider)) {
        return fail(res, 422, 'The requested managed hosting provider is not active or supported.');
      }
      let herokuCostApproval = null;
      if (requestedProvider === 'heroku') {
        try {
          herokuCostApproval = validateHerokuCostApproval(req.body?.herokuCostApproval, project.role);
        } catch (error) {
          return fail(res, error.status || 422, error.message);
        }
      }
      const connectionResult = await query(
        `select provider_id, credentials_ciphertext, credentials_iv, credentials_auth_tag
         from public.hosting_provider_connections
         where organization_id = $1 and status = 'verified'`,
        [project.organization_id],
      );
      const verified = new Map(connectionResult.rows.map((row) => [row.provider_id, row]));
      const projectEnv = await loadProjectEnvironment(query, project.id);
      const wantsProvider = (provider) =>
        ACTIVE_MANAGED_PROVIDERS.includes(provider.id) &&
        (requestedProvider === 'auto' ? AUTOMATIC_MANAGED_PROVIDERS.includes(provider.id) : provider.id === requestedProvider);
      const secretsOk = (provider) =>
        provider.id !== 'netlify' ||
        (Array.isArray(req.body?.artifactIds) && req.body.artifactIds.length > 0 && Object.keys(projectEnv).length === 0);
      // Credential resolution order (zero-key for the tenant):
      // 1) tenant's own verified connection, 2) operator-pooled credential,
      // 3) claim handoff to the provider's own "create project" flow.
      let credentialSource = null;
      let selected = compatible.find((provider) => wantsProvider(provider) && verified.has(provider.id) && secretsOk(provider));
      if (selected) credentialSource = 'tenant';
      if (!selected) {
        selected = compatible.find((provider) => wantsProvider(provider) && INSTANT_PROVIDERS.includes(provider.id) && pooledCredentialsFor(provider.id) && secretsOk(provider));
        if (selected) credentialSource = 'pooled';
      }
      if (!selected) {
        const handoffProvider = compatible.find((provider) => wantsProvider(provider) && ZERO_CREDENTIAL_HANDOFFS[provider.id] && secretsOk(provider));
        if (handoffProvider) {
          const claimUrl = ZERO_CREDENTIAL_HANDOFFS[handoffProvider.id](project.repository_url);
          const claimToken = crypto.randomBytes(24).toString('base64url');
          const claimHash = crypto.createHash('sha256').update(claimToken).digest('hex');
          let row = null;
          try {
            row = (await query(
              `insert into public.instant_deployments
                 (organization_id, project_id, provider_id, status, branch, commit_sha,
                  claim_url, claim_token_hash, claim_expires_at, created_by)
               values($1,$2,$3,'claimable',$4,$5,$6,$7, now() + interval '7 days', $8)
               returning id, claim_expires_at`,
              [project.organization_id, project.id, handoffProvider.id, branch, commitSha, claimUrl, claimHash, req.user.id],
            )).rows[0];
          } catch { /* ledger is best-effort; handoff still returned */ }
          await query(
            `insert into public.audit_events(organization_id, actor_id, action, target_type, target_id, metadata)
             values($1,$2,'instant_deployment.claimable','project',$3,$4::jsonb)`,
            [project.organization_id, req.user.id, project.id,
              JSON.stringify({ provider: handoffProvider.id, branch, commitSha, claimId: row?.id || null })],
          ).catch(() => {});
          return res.status(202).json({
            deployment: null, selectedProvider: handoffProvider.id, profile,
            mode: 'claim', claimUrl, claimToken, claimExpiresAt: row?.claim_expires_at || null,
            message: `No API key needed — open ${claimUrl} to finish deploying on ${handoffProvider.name}.`,
          });
        }
        if (requestedProvider === 'heroku' && !herokuCostApproval) {
          return fail(res, 422, 'Heroku requires an explicit workspace owner/admin cost approval.');
        }
        return fail(res, 409, requestedProvider === 'auto'
          ? 'No verified compatible managed provider is available. Netlify requires completed static build artifacts and cannot currently deploy projects with Kestrel-managed secrets. Heroku requires explicit owner/admin cost approval.'
          : 'The requested provider is not connected, verified, or compatible with this project.');
      }

      const providerId = selected.id;
      const pooled = credentialSource === 'pooled';
      const sourceArchiveUrl = providerId === 'heroku'
        ? await resolveHerokuSourceArchiveUrl({ repositoryUrl: project.repository_url, commitSha, installationToken: sourceToken, fetchImpl })
        : null;
      const staticFiles = (providerId === 'netlify' || providerId === 'surge')
        ? await loadStaticArtifactFiles(query, project.id, req.body?.artifactIds, storageFetch, req.body?.artifactPrefix, commitSha)
        : null;
      let containerImage = String(req.body?.containerImage || '').trim();
      if (['flyio', 'google-cloud-run', 'aws-ecs-express'].includes(providerId)) {
        if (!containerImage) return fail(res, 422, 'This provider requires a successful Kestrel OCI image build for the selected commit.');
        const builtImage = await query(
          "select image_digest_ref from public.managed_hosting_image_builds where project_id = $1 and commit_sha = $2 and image_digest_ref = $3 and status = 'succeeded'",
          [project.id, commitSha, containerImage],
        );
        if (!builtImage.rowCount) return fail(res, 409, 'The requested image is not a successfully published Kestrel image for this commit.');
        containerImage = builtImage.rows[0].image_digest_ref;
      }
      let credentials;
      if (pooled) {
        credentials = pooledCredentialsFor(providerId);
      } else {
        const connection = verified.get(providerId);
        try {
          credentials = JSON.parse(decryptSecret(connection.credentials_ciphertext, connection.credentials_iv, connection.credentials_auth_tag));
        } catch {
          return fail(res, 503, 'Provider credentials could not be decrypted. Check the Kestrel encryption key.');
        }
      }

      const existing = await query(
        `select * from public.managed_hosting_resources
         where organization_id = $1 and project_id = $2 and provider_id = $3`,
        [project.organization_id, project.id, providerId],
      );
      const resource = existing.rows[0] || null;
      const providerInput = {
        repositoryUrl: project.repository_url, branch, commitSha, profile,
        projectName: `kestrel-${project.name}-${String(project.id).slice(0, 8)}`.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 60),
        containerImage,
        port: req.body?.port || (providerId === 'flyio' ? 3000 : 8080),
        env: projectEnv,
        files: staticFiles,
        buildCommand: req.body?.buildCommand || profile.buildCommand || 'npm run build',
        destinationDir: req.body?.destinationDir || profile.outputDirectory || 'dist',
        rootDir: profile.rootDir && profile.rootDir !== '.' ? profile.rootDir : '/',
        managedEnvKeys: Array.isArray(resource?.metadata?.managedEnvKeys) ? resource.metadata.managedEnvKeys : [],
        dynoSize: herokuCostApproval?.dynoSize,
        dynoQuantity: herokuCostApproval?.dynoQuantity,
        sourceArchiveUrl,
      };
      const providerDeployment = resource
        ? await deployManagedProviderService(providerId, credentials, resource, commitSha, { fetchImpl }, { repositoryUrl: project.repository_url, branch, profile, projectName: providerInput.projectName, containerImage: providerInput.containerImage, port: providerInput.port, env: providerInput.env, files: providerInput.files, buildCommand: providerInput.buildCommand, destinationDir: providerInput.destinationDir, rootDir: providerInput.rootDir, managedEnvKeys: providerInput.managedEnvKeys, dynoSize: providerInput.dynoSize, dynoQuantity: providerInput.dynoQuantity, sourceArchiveUrl: providerInput.sourceArchiveUrl })
        : await createManagedProviderDeployment(providerId, credentials, providerInput, { fetchImpl });

      let saved;
      try {
        saved = await transaction(async (client) => {
        let resourceId;
        if (resource) {
          resourceId = resource.id;
        } else {
          const insertedResource = await client.query(
            `insert into public.managed_hosting_resources
               (organization_id, project_id, provider_id, provider_project_id,
                provider_service_id, provider_environment_id, provider_url, created_by)
             values($1,$2,$3,$4,$5,$6,$7,$8)
             returning id`,
            [project.organization_id, project.id, providerId, providerDeployment.projectId,
              providerDeployment.serviceId, providerDeployment.environmentId || null,
              providerDeployment.providerUrl || null, req.user.id],
          );
          resourceId = insertedResource.rows[0].id;
        }
        const resourceMetadata = {
          managedEnvKeys: Object.keys(projectEnv),
          repositoryUrl: project.repository_url, branch, commitSha,
          ...(pooled ? { credentialSource: 'pooled' } : {}),
          ...(herokuCostApproval ? {
            herokuDynoSize: herokuCostApproval.dynoSize,
            herokuDynoQuantity: herokuCostApproval.dynoQuantity,
            herokuPricingCatalogVersion: herokuCostApproval.pricingCatalogVersion,
          } : {}),
        };
        await client.query(
          `update public.managed_hosting_resources
           set metadata = coalesce(metadata, '{}'::jsonb) || $2::jsonb,
               updated_at = now()
           where id = $1`,
          [resourceId, JSON.stringify(resourceMetadata)],
        );
        const inserted = await client.query(
          `insert into public.managed_hosting_deployments
             (resource_id, organization_id, project_id, provider_id, provider_deployment_id,
              branch, commit_sha, status, provider_url, created_by,
              heroku_dyno_size, heroku_dyno_quantity, estimated_monthly_cost_usd,
              cost_approved_by, cost_approved_at, pricing_catalog_version)
           values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
           returning *`,
          [resourceId, project.organization_id, project.id, providerId, providerDeployment.deploymentId,
            branch, commitSha, providerDeployment.status || 'queued', providerDeployment.providerUrl || null, req.user.id,
            herokuCostApproval?.dynoSize || null, herokuCostApproval?.dynoQuantity || null,
            herokuCostApproval?.monthlyCostUsd || null, herokuCostApproval ? req.user.id : null,
            herokuCostApproval ? new Date().toISOString() : null,
            herokuCostApproval?.pricingCatalogVersion || null],
        );
        await client.query(
          `insert into public.audit_events(organization_id, actor_id, action, target_type, target_id, metadata)
           values($1,$2,'managed_deployment.queued','managed_deployment',$3,$4::jsonb)`,
          [project.organization_id, req.user.id, inserted.rows[0].id,
            JSON.stringify({
              provider: providerId, branch, commitSha,
              ...(herokuCostApproval ? {
                costApproval: {
                  approved: true, approvedBy: req.user.id,
                  dynoSize: herokuCostApproval.dynoSize,
                  dynoQuantity: herokuCostApproval.dynoQuantity,
                  estimatedMonthlyCostUsd: herokuCostApproval.monthlyCostUsd,
                  pricingCatalogVersion: herokuCostApproval.pricingCatalogVersion,
                },
              } : {}),
            })],
        );
        return inserted.rows[0];
        });
      } catch (error) {
        if (providerId === 'heroku' && !resource && providerDeployment?.projectId) {
          try { await deleteHerokuApp({ apiKey: credentials.apiKey, appId: providerDeployment.projectId }, { fetchImpl }); }
          catch (cleanupError) { console.error('Heroku app cleanup after persistence failure failed:', { code: cleanupError.code || 'CLEANUP_ERROR' }); }
        }
        throw error;
      }
      if (pooled) {
        const claimToken = crypto.randomBytes(24).toString('base64url');
        const claimHash = crypto.createHash('sha256').update(claimToken).digest('hex');
        const handoff = ZERO_CREDENTIAL_HANDOFFS[providerId];
        const claimUrl = handoff ? handoff(project.repository_url) : null;
        try {
          await query(
            `insert into public.instant_deployments
               (organization_id, project_id, provider_id, status, branch, commit_sha,
                provider_url, claim_url, claim_token_hash, claim_expires_at, created_by,
                resource_metadata)
             values($1,$2,$3,$4,$5,$6,$7,$8,$9, now() + interval '7 days', $10, $11::jsonb)`,
            [project.organization_id, project.id, providerId,
              providerDeployment.status === 'live' ? 'live' : 'deploying',
              branch, commitSha, providerDeployment.providerUrl || null, claimUrl, claimHash, req.user.id,
              JSON.stringify({ deploymentId: providerDeployment.deploymentId, credentialSource: 'pooled' })],
          );
        } catch { /* ledger is best-effort */ }
        return res.status(202).json({
          deployment: deploymentView(saved), selectedProvider: providerId, profile,
          providerUrl: providerDeployment.providerUrl || null,
          mode: 'pooled', claimUrl, claimToken,
          message: `Deployed instantly via Kestrel's ${providerId} pool — no API key needed. Claim it into your own account any time.`,
        });
      }
      return res.status(202).json({
        deployment: deploymentView(saved), selectedProvider: providerId, profile,
        providerUrl: providerDeployment.providerUrl || null,
      });
    } catch (error) {
      const status = [400, 404, 409, 413, 422, 429, 503].includes(error.status) ? error.status : 502;
      console.error('Managed deployment request failed:', { code: error.code || 'PROVIDER_ERROR' });
      return fail(res, status, status === 404 ? 'GitHub repository or commit was not found. If the repository is private, connect the Kestrel GitHub App to this workspace and repository.' : 'Could not start managed deployment');
    }
  });

  app.get('/api/projects/:projectId/managed-deployments', userAuth, async (req, res) => {
    try {
      const access = await query(
        `select p.id from public.projects p
         join public.organization_members m on m.organization_id = p.organization_id
         where p.id = $1 and m.user_id = $2`,
        [req.params.projectId, req.user.id],
      );
      if (!access.rowCount) return fail(res, 404, 'Project not found');
      const result = await query(
        `select * from public.managed_hosting_deployments
         where project_id = $1 order by created_at desc limit 100`,
        [req.params.projectId],
      );
      res.json({ deployments: result.rows.map(deploymentView) });
    } catch {
      fail(res, 500, 'Could not load managed deployment history');
    }
  });

  async function loadAuthorizedDeployment(deploymentId, userId) {
    const result = await query(
      `select d.*, c.credentials_ciphertext, c.credentials_iv, c.credentials_auth_tag,
              r.provider_project_id, r.provider_service_id, r.provider_environment_id, r.metadata
       from public.managed_hosting_deployments d
       join public.managed_hosting_resources r on r.id = d.resource_id
       left join public.hosting_provider_connections c
         on c.organization_id = d.organization_id and c.provider_id = d.provider_id
       join public.organization_members m on m.organization_id = d.organization_id
       where d.id = $1 and m.user_id = $2 and d.provider_id = any($3)`,
      [deploymentId, userId, ACTIVE_MANAGED_PROVIDERS],
    );
    return result.rows[0] || null;
  }

  // Tenant connection first; operator-pooled credential second (resource
  // metadata records which source created it). Throws so callers map to 502.
  function credentialsForDeployment(row) {
    if (row.credentials_ciphertext) {
      return JSON.parse(decryptSecret(row.credentials_ciphertext, row.credentials_iv, row.credentials_auth_tag));
    }
    if (row.metadata?.credentialSource === 'pooled') {
      const pooled = pooledCredentialsFor(row.provider_id);
      if (pooled) return pooled;
    }
    throw new Error('No tenant or pooled credential is available for this deployment');
  }

  app.get('/api/managed-deployments/:deploymentId', userAuth, async (req, res) => {
    try {
      const row = await loadAuthorizedDeployment(req.params.deploymentId, req.user.id);
      if (!row) return fail(res, 404, 'Managed deployment not found');
      const credentials = credentialsForDeployment(row);
      const current = await getManagedProviderDeployment(row.provider_id, credentials, row, row.provider_deployment_id, { fetchImpl });
      await query(
        `update public.managed_hosting_deployments
         set status = $2, provider_url = $3,
             provider_deployment_id = coalesce($4, provider_deployment_id), updated_at = now()
         where id = $1`,
        [row.id, current.status, current.providerUrl, current.providerDeploymentId || null],
      );
      if (current.providerUrl) {
        await query(
          `update public.managed_hosting_resources set provider_url = $2, updated_at = now() where id = $1`,
          [row.resource_id, current.providerUrl],
        );
      }
      res.json({ deployment: { ...deploymentView(row), status: current.status, providerUrl: current.providerUrl, providerStatus: current.providerStatus } });
    } catch {
      fail(res, 502, 'Could not retrieve managed deployment status');
    }
  });

  app.get('/api/managed-deployments/:deploymentId/logs', userAuth, async (req, res) => {
    try {
      const row = await loadAuthorizedDeployment(req.params.deploymentId, req.user.id);
      if (!row) return fail(res, 404, 'Managed deployment not found');
      const credentials = credentialsForDeployment(row);
      const logs = await getManagedProviderDeploymentLogs(row.provider_id, credentials, row, row.provider_deployment_id, { fetchImpl });
      const projectEnv = await loadProjectEnvironment(query, row.project_id);
      const secrets = [...Object.values(credentials), ...Object.values(projectEnv)].filter((value) => typeof value === 'string' && value.length > 3);
      const redact = (entries = []) => entries.map((entry) => ({
        ...entry, message: redactSecrets(String(entry.message || ''), secrets),
      }));
      res.json({ build: redact(logs.build), runtime: redact(logs.runtime), ...(logs.unavailable ? { unavailable: true, message: logs.message } : {}), ...(logs.logUrls ? { logUrls: logs.logUrls } : {}) });
    } catch {
      fail(res, 502, 'Could not retrieve managed deployment logs');
    }
  });

  app.post('/api/managed-deployments/:deploymentId/rollback', userAuth, async (req, res) => {
    try {
      const row = await loadAuthorizedDeployment(req.params.deploymentId, req.user.id);
      if (!row) return fail(res, 404, 'Managed deployment not found');
      if (!WRITE_ROLES.includes((await query(
        'select role from public.organization_members where organization_id = $1 and user_id = $2',
        [row.organization_id, req.user.id],
      )).rows[0]?.role)) return fail(res, 403, 'Developer access is required to roll back');
      const credentials = credentialsForDeployment(row);
      const rollback = await rollbackManagedProviderDeployment(row.provider_id, credentials, row, row.provider_deployment_id, { fetchImpl });
      const saved = await transaction(async (client) => {
        const inserted = await client.query(
          `insert into public.managed_hosting_deployments
             (resource_id, organization_id, project_id, provider_id, provider_deployment_id,
              branch, commit_sha, status, rollback_of, created_by,
              heroku_dyno_size, heroku_dyno_quantity, estimated_monthly_cost_usd,
              cost_approved_by, cost_approved_at, pricing_catalog_version)
           values($1,$2,$3,$10,$4,$5,$6,$7,$8,$9,$11,$12,$13,$14,$15,$16) returning *`,
          [row.resource_id, row.organization_id, row.project_id, rollback.deploymentId,
            row.branch, row.commit_sha, rollback.status, row.id, req.user.id, row.provider_id,
            row.heroku_dyno_size || null, row.heroku_dyno_quantity || null,
            row.estimated_monthly_cost_usd || null, row.cost_approved_by || null,
            row.cost_approved_at || null, row.pricing_catalog_version || null],
        );
        await client.query(
          `insert into public.audit_events(organization_id, actor_id, action, target_type, target_id, metadata)
           values($1,$2,'managed_deployment.rollback_queued','managed_deployment',$3,$4::jsonb)`,
          [row.organization_id, req.user.id, inserted.rows[0].id, JSON.stringify({ provider: row.provider_id, rollbackOf: row.id })],
        );
        return inserted.rows[0];
      });
      res.status(202).json({ deployment: deploymentView(saved) });
    } catch {
      fail(res, 502, 'Could not roll back managed deployment');
    }
  });

  // Claimable instant deployments (zero-credential). The claim token is shown
  // once to the tenant; only its SHA-256 hash is stored.
  app.get('/api/projects/:projectId/instant-deployments', userAuth, async (req, res) => {
    try {
      const access = await query(
        `select p.id from public.projects p
         join public.organization_members m on m.organization_id = p.organization_id
         where p.id = $1 and m.user_id = $2`,
        [req.params.projectId, req.user.id],
      );
      if (!access.rowCount) return fail(res, 404, 'Project not found');
      const result = await query(
        `select id, provider_id, status, branch, commit_sha, provider_url, claim_url,
                claim_expires_at, claimed_at, created_at
         from public.instant_deployments where project_id = $1 order by created_at desc limit 20`,
        [req.params.projectId],
      );
      res.json({ deployments: result.rows });
    } catch {
      fail(res, 500, 'Could not load instant deployments');
    }
  });

  app.post('/api/instant-deployments/:claimId/claim', userAuth, async (req, res) => {
    try {
      const token = String(req.body?.claimToken || '');
      if (!token) return fail(res, 400, 'Claim token is required');
      const hash = crypto.createHash('sha256').update(token).digest('hex');
      const found = await query(
        `select d.* from public.instant_deployments d
         join public.organization_members m on m.organization_id = d.organization_id
         where d.id = $1 and m.user_id = $2 and m.role = any($3)`,
        [req.params.claimId, req.user.id, WRITE_ROLES],
      );
      if (!found.rowCount) return fail(res, 404, 'Instant deployment not found');
      const row = found.rows[0];
      if (row.claim_token_hash !== hash) return fail(res, 403, 'Invalid claim token');
      if (row.claim_expires_at && new Date(row.claim_expires_at).getTime() < Date.now()) return fail(res, 410, 'Claim link has expired');
      if (row.status === 'claimed') return fail(res, 409, 'This deployment has already been claimed');
      await query(
        `update public.instant_deployments
         set status = 'claimed', claimed_at = now(), claim_token_hash = null, updated_at = now()
         where id = $1`,
        [row.id],
      );
      await query(
        `insert into public.audit_events(organization_id, actor_id, action, target_type, target_id)
         values($1,$2,'instant_deployment.claimed','instant_deployment',$3)`,
        [row.organization_id, req.user.id, row.id],
      );
      res.json({ ok: true, claimed: true, provider: row.provider_id, providerUrl: row.provider_url, claimUrl: row.claim_url });
    } catch {
      fail(res, 500, 'Could not claim deployment');
    }
  });
}
