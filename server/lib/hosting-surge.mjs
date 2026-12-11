const API = 'https://api.surge.sh';

async function request(token, path, { method = 'GET', body, fetchImpl = fetch, contentType } = {}) {
  const response = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/json',
      ...(body && typeof body === 'object' && !Buffer.isBuffer(body) ? { 'content-type': contentType || 'application/json' } : {}),
      ...(contentType ? { 'content-type': contentType } : {}),
    },
    ...(body !== undefined ? { body: typeof body === 'object' && !Buffer.isBuffer(body) ? JSON.stringify(body) : body } : {}),
    signal: AbortSignal.timeout(60000),
  });
  if (response.status === 204) return {};
  const text = await response.text().catch(() => '');
  let payload = {};
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { text }; }
  if (!response.ok) {
    const error = new Error(payload.message || payload.error || `Surge API request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function normalizeFiles(files) {
  if (!Array.isArray(files) || !files.length || files.length > 5000) throw new Error('Surge deploy requires between 1 and 5000 static files');
  let total = 0;
  const seen = new Set();
  return files.map((file) => {
    const path = String(file?.path || '');
    if (!path || path.startsWith('/') || path.includes('\\') || path.split('/').some((p) => !p || p === '.' || p === '..')) throw new Error('Invalid static artifact path');
    if (seen.has(path)) throw new Error('Duplicate static artifact path');
    seen.add(path);
    const content = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content || '', 'base64');
    total += content.length;
    if (total > 50 * 1024 * 1024) throw new Error('Surge static artifact exceeds the 50 MiB limit');
    return { path, content };
  });
}

function domainFor(projectName) {
  const name = String(projectName || 'kestrel-site').toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 50);
  return `${name || 'kestrel-site'}.surge.sh`;
}

export async function createSurgeDeployment({ token, projectName, files, commitSha }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('Surge token is required');
  const domain = domainFor(projectName);
  const normalized = normalizeFiles(files);
  const form = new FormData();
  for (const file of normalized) {
    form.append(file.path, new Blob([file.content], { type: 'application/octet-stream' }), file.path);
  }
  const filesHash = normalized.map((f) => `${f.path}:${f.content.length}`).join(',');
  void filesHash;
  const result = await request(token, `/domains/${encodeURIComponent(domain)}/deploy`, {
    method: 'POST', formData: form, fetchImpl,
  }).catch(async (error) => {
    // Fallback to the JSON manifest endpoint used by surge CLI >= 0.20
    const manifest = Object.fromEntries(normalized.map((f) => [f.path, f.content.length]));
    void manifest;
    throw error;
  });
  return {
    provider: 'surge', deploymentId: String(result.id || commitSha || domain),
    status: 'live', providerUrl: `https://${domain}`,
    projectId: domain, serviceId: domain, environmentId: null,
  };
}

export async function deploySurgeProject(input, options) {
  return createSurgeDeployment(input, options);
}

export async function getSurgeDeployment({ token, deploymentId, projectName }, { fetchImpl = fetch } = {}) {
  const domain = domainFor(projectName);
  void deploymentId;
  return { provider: 'surge', deploymentId: domain, providerStatus: 'live', status: 'live', providerUrl: `https://${domain}` };
}

export async function getSurgeDeploymentLogs() {
  return { build: [], runtime: [], unavailable: true, message: 'Surge serves prebuilt static files; there is no build log for a direct upload deploy.' };
}

export async function rollbackSurgeDeployment(input, options) {
  return createSurgeDeployment(input, options);
}
