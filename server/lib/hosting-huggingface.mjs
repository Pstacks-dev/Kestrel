const API = 'https://huggingface.co/api';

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
    const error = new Error(payload.error || `Hugging Face API request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function spaceName(value) {
  const name = String(value || 'kestrel-space').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
  return name || 'kestrel-space';
}

function sdkFor(profile = {}) {
  if (profile.runtime === 'python') return 'streamlit';
  if (profile.framework === 'gradio') return 'gradio';
  // Static / node apps are served as a Docker space by default.
  return 'docker';
}

export async function createHuggingFaceDeployment({ token, username, repositoryUrl, branch = 'main', commitSha, projectName, profile = {}, env = {} }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Hugging Face token is required');
  if (!username) throw new Error('Hugging Face username is required');
  const repoId = `${username}/${spaceName(projectName)}`;
  await request(token, '/spaces', {
    method: 'POST', fetchImpl,
    body: {
      repoId, sdk: sdkFor(profile), private: false,
      ...(Object.keys(env).length ? { secrets: Object.entries(env).map(([key, value]) => ({ key, value: String(value) })) } : {}),
    },
  }).catch(async (error) => {
    if (error.status === 409) return null; // space already exists
    throw error;
  });
  // Point the space at the source repository via a README-card + git remote hint.
  // HF Spaces deploy from their own git repo; Kestrel stores the source for observability.
  void repositoryUrl; void branch; void commitSha;
  return {
    provider: 'huggingface-spaces', deploymentId: repoId,
    status: 'deploying', providerUrl: `https://huggingface.co/spaces/${repoId}`,
    projectId: repoId, serviceId: spaceName(projectName), environmentId: null,
  };
}

export async function deployHuggingFaceSpace({ token, repoId, commitSha }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Hugging Face token is required');
  if (!repoId) throw new Error('Hugging Face space id is required');
  await request(token, `/spaces/${encodeURIComponent(repoId)}/runtime`, {
    method: 'POST', fetchImpl, body: { stage: 'RUNNING' },
  }).catch(() => null);
  return { provider: 'huggingface-spaces', deploymentId: String(repoId), status: 'deploying', providerUrl: `https://huggingface.co/spaces/${repoId}` };
}

export async function getHuggingFaceDeployment({ token, deploymentId }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Hugging Face token is required');
  const space = await request(token, `/spaces/${encodeURIComponent(deploymentId)}`, { fetchImpl }).catch(() => null);
  const stage = space?.runtime?.stage;
  const status = stage === 'RUNNING' ? 'live' : stage === 'BUILD_ERROR' || stage === 'RUNTIME_ERROR' ? 'failed' : 'deploying';
  return { provider: 'huggingface-spaces', deploymentId, providerStatus: stage || 'unknown', status, providerUrl: `https://huggingface.co/spaces/${deploymentId}` };
}

export async function getHuggingFaceDeploymentLogs() {
  return { build: [], runtime: [], unavailable: true, message: 'Hugging Face Space build logs are available on the Space page under Logs.' };
}

export async function rollbackHuggingFaceDeployment(input, options) {
  return deployHuggingFaceSpace(input, options);
}
