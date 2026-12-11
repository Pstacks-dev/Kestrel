const API = 'https://api.github.com';

async function request(token, path, { method = 'GET', body, fetchImpl = fetch } = {}) {
  const response = await fetchImpl(`${API}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'Kestrel-GitHubPages',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20000),
  });
  if (response.status === 204) return {};
  const text = await response.text().catch(() => '');
  let payload = {};
  try { payload = text ? JSON.parse(text) : {}; } catch { payload = { text }; }
  if (!response.ok) {
    const error = new Error(payload.message || `GitHub Pages API request failed (${response.status})`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function ownerRepo(repositoryUrl) {
  const url = new URL(repositoryUrl);
  if (url.protocol !== 'https:' || url.hostname !== 'github.com' || url.username || url.password || url.search || url.hash) {
    throw new Error('GitHub Pages requires a valid GitHub repository URL');
  }
  const parts = url.pathname.replace(/\.git$/i, '').split('/').filter(Boolean);
  if (parts.length !== 2) throw new Error('Invalid GitHub repository URL');
  return { owner: parts[0], repo: parts[1] };
}

export async function createGitHubPagesDeployment({ token, repositoryUrl, branch = 'main', commitSha, destinationDir }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('GitHub token is required');
  const { owner, repo } = ownerRepo(repositoryUrl);
  // Create/update the Pages site via the legacy branch source, then trigger a build.
  // Project sites are served from /<repo>/ — warn in the returned metadata.
  let pages;
  try {
    pages = await request(token, `/repos/${owner}/${repo}/pages`, { fetchImpl });
  } catch (error) {
    if (error.status !== 404) throw error;
    pages = await request(token, `/repos/${owner}/${repo}/pages`, {
      method: 'POST', fetchImpl,
      body: { source: { branch, path: `/${String(destinationDir || 'dist').replace(/^\/+/, '')}` } },
    });
  }
  const build = await request(token, `/repos/${owner}/${repo}/pages/builds`, {
    method: 'POST', fetchImpl, body: {},
  });
  const host = owner.toLowerCase().includes('.github.io') ? owner : `${owner}.github.io`;
  return {
    provider: 'github-pages', deploymentId: String(build.id || commitSha || 'pages-build'),
    status: 'deploying', providerUrl: pages.html_url || `https://${host}/${repo}/`,
    projectId: `${owner}/${repo}`, serviceId: `${owner}/${repo}`, environmentId: null,
    canRollback: false,
  };
}

export async function deployGitHubPagesProject(input, options) {
  return createGitHubPagesDeployment(input, options);
}

export async function getGitHubPagesDeployment({ token, deploymentId, repositoryUrl }, { fetchImpl = fetch } = {}) {
  if (!token) throw new Error('GitHub token is required');
  const { owner, repo } = ownerRepo(repositoryUrl);
  const build = await request(token, `/repos/${owner}/${repo}/pages/builds/${encodeURIComponent(deploymentId)}`, { fetchImpl });
  const status = build.status === 'built' ? 'live' : build.status === 'errored' ? 'failed' : 'deploying';
  return {
    provider: 'github-pages', deploymentId, providerStatus: build.status || 'unknown',
    status, providerUrl: build.commit ? `https://${owner}.github.io/${repo}/` : null,
  };
}

export async function getGitHubPagesDeploymentLogs({ token, deploymentId, repositoryUrl }, { fetchImpl = fetch } = {}) {
  return { build: [], runtime: [], unavailable: true, message: 'GitHub Pages build logs are available at https://github.com/' + ownerRepo(repositoryUrl).owner + '/' + ownerRepo(repositoryUrl).repo + '/actions' };
}

export async function rollbackGitHubPagesDeployment({ token, repositoryUrl, branch = 'main', commitSha }, options) {
  return createGitHubPagesDeployment({ token, repositoryUrl, branch, commitSha }, options);
}
