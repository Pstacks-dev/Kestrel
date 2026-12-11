import test from 'node:test';
import assert from 'node:assert/strict';
import { buildJobScript, commandEnvForJob, sandboxPipelineConfigured } from '../server/lib/sandbox-pipeline.mjs';
import { pooledCredentialsFor, pooledProviderConfigured, ZERO_CREDENTIAL_HANDOFFS, listHostingProviders } from '../server/lib/hosting-providers.mjs';
import { INSTANT_PROVIDERS, ACTIVE_MANAGED_PROVIDERS } from '../server/lib/hosting-managed-adapters.mjs';

test('sandbox pipeline is fail-closed without Vercel credentials', () => {
  assert.equal(sandboxPipelineConfigured({}), false);
  assert.equal(sandboxPipelineConfigured({ VERCEL_TOKEN: 't' }), false);
  assert.equal(sandboxPipelineConfigured({ VERCEL_TOKEN: 't', VERCEL_PROJECT_ID: 'p', VERCEL_TEAM_ID: 'tm' }), true);
  assert.equal(sandboxPipelineConfigured({ VERCEL_TOKEN: 't', VERCEL_PROJECT_ID: 'p', VERCEL_ORG_ID: 'o' }), true);
});

test('job script clones the repo and checks out the pinned commit; secrets travel via command env, never the script', () => {
  const script = buildJobScript({
    job: { command: 'npm test', branch: 'main', commit_sha: 'a'.repeat(40), working_directory: '.' },
    project: { source_type: 'git', repository_url: 'https://github.com/acme/app' },
    sourceToken: null, uploadFiles: null,
  });
  assert.match(script, /git clone --depth 1/);
  assert.match(script, /checkout --detach 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'/);
  assert.match(script, /npm test/);
  const env = commandEnvForJob({
    secrets: { DATABASE_URL: 'postgres://secret', 'BAD-NAME': 'x', GOOD_ONE: 'v' },
    sourceToken: 'ghs_test_token',
  });
  assert.equal(env.DATABASE_URL, 'postgres://secret');
  assert.equal(env.GOOD_ONE, 'v');
  assert.equal(env['BAD-NAME'], undefined);
  assert.equal(env.CI, 'true');
  assert.equal(env.GIT_CONFIG_KEY_0, 'http.extraheader');
  assert.ok(env.GIT_CONFIG_VALUE_0.startsWith('AUTHORIZATION: basic '));
  assert.doesNotMatch(script, /ghs_test_token|postgres:\/\/secret/);
  assert.doesNotMatch(script, /BAD-NAME/);
});

test('job script stages uploaded files inside the sandbox', () => {
  const script = buildJobScript({
    job: { command: 'npm run build', working_directory: 'apps/web' },
    project: { source_type: 'upload' },
    sourceToken: null,
    uploadFiles: [{ path: 'package.json', url: 'https://storage.example/pkg.json' }],
    secrets: {},
  });
  assert.match(script, /curl -fsSL 'https:\/\/storage\.example\/pkg\.json'/);
  assert.match(script, /cd '\/vercel\/sandbox\/kestrel-project\/apps\/web'/);
});

test('pooled credentials resolve only when the operator pool is fully configured', () => {
  assert.equal(pooledCredentialsFor('vercel', {}), null);
  assert.deepEqual(pooledCredentialsFor('vercel', { VERCEL_TOKEN: 'tok', VERCEL_TEAM_ID: 'team' }), { token: 'tok', teamId: 'team' });
  assert.equal(pooledCredentialsFor('render', { RENDER_API_KEY: 'k' }), null); // ownerId missing
  assert.deepEqual(pooledCredentialsFor('render', { RENDER_API_KEY: 'k', RENDER_OWNER_ID: 'o1' }), { apiKey: 'k', ownerId: 'o1' });
  assert.equal(pooledCredentialsFor('cloudflare-pages', { CLOUDFLARE_API_TOKEN: 't' }), null); // accountId missing
  assert.deepEqual(pooledCredentialsFor('huggingface-spaces', { HF_TOKEN: 't', HF_USERNAME: 'me' }), { token: 't', username: 'me' });
  assert.equal(pooledProviderConfigured('koyeb', { KOYEB_API_TOKEN: 't' }), true);
  assert.equal(pooledProviderConfigured('flyio', { FLY_API_TOKEN: 't' }), false); // no pool support
});

test('zero-credential handoffs cover at least ten providers and encode the repo', () => {
  const ids = Object.keys(ZERO_CREDENTIAL_HANDOFFS);
  assert.ok(ids.length >= 10, `expected >=10 handoffs, got ${ids.length}`);
  for (const id of ids) {
    const url = ZERO_CREDENTIAL_HANDOFFS[id]('https://github.com/acme/app');
    assert.ok(url.startsWith('https://'), id);
  }
  assert.match(ZERO_CREDENTIAL_HANDOFFS['vercel']('https://github.com/acme/app'), /vercel\.com\/new\/import/);
  assert.match(ZERO_CREDENTIAL_HANDOFFS['github-pages']('https://github.com/acme/app'), /github\.com\/acme\/app\/settings\/pages/);
});

test('instant providers are a subset of active managed providers', () => {
  for (const id of INSTANT_PROVIDERS) assert.ok(ACTIVE_MANAGED_PROVIDERS.includes(id), id);
  assert.ok(listHostingProviders({}).filter((p) => p.zeroCredential).length >= 10);
});
