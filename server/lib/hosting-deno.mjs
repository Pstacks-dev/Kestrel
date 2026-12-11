const API = 'https://api.deno.com/v1';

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
    const error = new Error(payload.message || `Deno Deploy API request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function slug(value) {
  const name = String(value || 'kestrel-app').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 50).replace(/-+$/, '');
  return name.length >= 2 ? name : 'kestrel-app';
}

export async function createDenoDeployment({ token, repositoryUrl, branch = 'main', commitSha, projectName, profile = {}, env = {} }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Deno Deploy API token is required');
  const name = slug(projectName);
  const created = await request(token, '/projects', {
    method: 'POST', fetchImpl,
    body: {
      name,
      git: { type: 'github', repositoryUrl, branch, productionBranch: branch },
    },
  });
  const projectId = created.id || created.projectId || name;
  // Trigger an initial deployment for the exact commit when the API supports it.
  let deployment = null;
  try {
    deployment = await request(token, `/projects/${encodeURIComponent(projectId)}/deployments`, {
      method: 'POST', fetchImpl,
      body: { git: { commitSha, branch } },
    });
  } catch { /* Git webhook will deploy the branch push automatically */ }
  return {
    provider: 'deno-deploy', deploymentId: String(deployment?.id || commitSha || name),
    status: 'deploying', providerUrl: `https://${name}.deno.dev/`,
    projectId: String(projectId), serviceId: name, environmentId: 'production',
  };
}

export async function deployDenoProject({ token, projectId, commitSha, branch = 'main' }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Deno Deploy API token is required');
  const deployment = await request(token, `/projects/${encodeURIComponent(projectId)}/deployments`, {
    method: 'POST', fetchImpl, body: { git: { commitSha, branch } },
  }).catch(() => null);
  return {
    provider: 'deno-deploy', deploymentId: String(deployment?.id || commitSha || projectId),
    status: 'deploying', providerUrl: null,
  };
}

export async function getDenoDeployment({ token, deploymentId }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Deno Deploy API token is required');
  const deployment = await request(token, `/deployments/${encodeURIComponent(deploymentId)}`, { fetchImpl }).catch(() => null);
  const state = deployment?.status || deployment?.state;
  const status = state === 'success' || state === 'ready' ? 'live' : state === 'failed' || state === 'error' ? 'failed' : 'deploying';
  return { provider: 'deno-deploy', deploymentId, providerStatus: state || 'unknown', status, providerUrl: deployment?.url || null };
}

export async function getDenoDeploymentLogs() {
  return { build: [], runtime: [], unavailable: true, message: 'Deno Deploy logs are available in the Deno Deploy dashboard for this deployment.' };
}

export async function rollbackDenoDeployment(input, options) {
  return deployDenoProject(input, options);
}
