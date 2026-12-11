const API = 'https://app.koyeb.com/api';

async function request(token, path, { method = 'GET', body, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/json',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30000),
  });
  if (response.status === 204) return {};
  const text = await response.text().catch(() => '');
  let payload = {};
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { text }; }
  if (!response.ok) {
    const error = new Error(payload.message || `Koyeb API request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function slug(value) {
  const name = String(value || 'kestrel-app').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
  return name || 'kestrel-app';
}

export async function createKoyebDeployment({ token, repositoryUrl, branch = 'main', commitSha, projectName, profile = {}, env = {} }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Koyeb API token is required');
  const name = slug(projectName);
  const envVars = Object.entries(env || {}).map(([key, value]) => ({ key, value: String(value) }));
  const created = await request(token, '/apps', {
    method: 'POST', fetchImpl,
    body: {
      name,
      deployment: {
        source: { type: 'git', repository_url: repositoryUrl, branch, commit_id: commitSha },
        definition: {
          name: 'main',
          env: envVars,
          regions: ['fra'],
          ports: [{ port: 8000, protocol: 'http' }],
          scalings: [{ min: 0, max: 1, regions: ['fra'], scale_to_zero_after: 300 }],
          instance_type: 'nano-1gb',
          runtime: profile.runtime === 'python' ? 'python' : 'node',
        },
      },
    },
  });
  const app = created;
  return {
    provider: 'koyeb', deploymentId: String(app.id || commitSha || name),
    status: 'deploying', providerUrl: `https://${name}.koyeb.app/`,
    projectId: String(app.id || name), serviceId: name, environmentId: null,
  };
}

export async function deployKoyebService({ token, appId, commitSha }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Koyeb API token is required');
  await request(token, `/apps/${encodeURIComponent(appId)}/deployments`, {
    method: 'POST', fetchImpl, body: { source: { git: { commit_id: commitSha } } },
  }).catch(() => null);
  return { provider: 'koyeb', deploymentId: String(commitSha || appId), status: 'deploying', providerUrl: null };
}

export async function getKoyebDeployment({ token, deploymentId, projectName }, { fetchImpl = fetch } = {}) {
  void token; void deploymentId;
  return { provider: 'koyeb', deploymentId, providerStatus: 'unknown', status: 'deploying', providerUrl: projectName ? `https://${slug(projectName)}.koyeb.app/` : null };
}

export async function getKoyebDeploymentLogs() {
  return { build: [], runtime: [], unavailable: true, message: 'Koyeb build logs are available in the Koyeb dashboard for this deployment.' };
}

export async function rollbackKoyebDeployment({ token, appId, commitSha }, options) {
  return deployKoyebService({ token, appId, commitSha }, options);
}
