import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { standaloneApiPrefix } from '../../shared/api-prefix.ts';
import { runAdminCli } from '../admin-cli.ts';
import { renderLoginPage, renderSignupPage, safeNextPath } from '../auth/pages.ts';
import { loadCloudConfig } from '../config.ts';
import { formatCloudLog } from '../logger.ts';
import {
  createPgTenantSettingsAdapter,
  evaluateCloudRoute,
  filterCloudHealthPayload,
  rejectsProjectRootDir,
} from '../route-policy.ts';
import { createIsolatedPg } from './pg-fixture.ts';

const API = standaloneApiPrefix;

test('CloudRoutePolicy enforces allowlist, 403 blocklist, 404 unknown, capability gates, rootDir ban, and health privacy', () => {
  const off = { remake: false, interactive: false, director3d: false };
  const on = { remake: true, interactive: true, director3d: true };

  assert.deepEqual(evaluateCloudRoute('GET', '/auth/login', new URLSearchParams(), off), { action: 'allow', handler: 'auth' });
  assert.deepEqual(evaluateCloudRoute('GET', `${API}/health`, new URLSearchParams(), off), { action: 'allow', handler: 'health' });
  assert.deepEqual(evaluateCloudRoute('GET', `${API}/cloud/session`, new URLSearchParams(), off), { action: 'allow', handler: 'cloud-session' });
  assert.deepEqual(evaluateCloudRoute('PATCH', `${API}/settings`, new URLSearchParams(), off), { action: 'allow', handler: 'settings' });
  assert.deepEqual(evaluateCloudRoute('POST', `${API}/projects/p1/agent/sessions`, new URLSearchParams(), off), {
    action: 'deny', status: 403, code: 'route_disabled_in_cloud', message: 'Agent chat is disabled in Phase 1 cloud mode',
  });
  assert.deepEqual(evaluateCloudRoute('GET', `${API}/cloud/ledger`, new URLSearchParams(), off), { action: 'allow', handler: 'cloud-session' });

  for (const blocked of [
    ['GET', '/mcp'],
    ['POST', `${API}/agents/custom`],
    ['GET', `${API}/agents`],
    ['POST', `${API}/local-h3/start`],
    ['GET', `${API}/voice-companion/local-models/status`],
    ['GET', `${API}/diagnostics/export`],
    ['POST', `${API}/account/login`],
    ['GET', `${API}/billing/summary`],
    ['POST', `${API}/projects/link`],
    ['POST', `${API}/providers`],
    ['DELETE', `${API}/templates/t1`],
    ['GET', `${API}/models`],
  ] as const) {
    const params = blocked[1].endsWith('/models') ? new URLSearchParams('refresh=true') : new URLSearchParams();
    const res = evaluateCloudRoute(blocked[0], blocked[1], params, off);
    assert.equal(res.action, 'deny', `Expected 403 for ${blocked[0]} ${blocked[1]}`);
    if (res.action === 'deny') assert.equal(res.status, 403);
  }

  assert.equal(evaluateCloudRoute('GET', `${API}/templates`, new URLSearchParams('refresh=1'), off).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', `${API}/models`, new URLSearchParams('refresh=false&refresh=true'), off).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', `${API}/remake/sources`, new URLSearchParams(), off).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', `${API}/remake/sources`, new URLSearchParams(), on).action, 'allow');
  assert.equal(evaluateCloudRoute('GET', `${API}/projects/p1/interactive/story`, new URLSearchParams(), off).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', `${API}/projects/p1/interactive/story`, new URLSearchParams(), on).action, 'allow');
  assert.equal(evaluateCloudRoute('GET', `${API}/interactive/templates`, new URLSearchParams('refresh=1'), on).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', `${API}/interactive/templates`, new URLSearchParams('refresh=true'), on).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', `${API}/interactive/templates`, new URLSearchParams(), on).action, 'allow');
  assert.equal(evaluateCloudRoute('GET', `${API}/projects/p1/3d/scene`, new URLSearchParams(), off).action, 'deny');
  assert.equal(evaluateCloudRoute('GET', `${API}/projects/p1/3d/scene`, new URLSearchParams(), on).action, 'allow');

  // Unknown paths and path traversal return 404
  const unknown = evaluateCloudRoute('GET', `${API}/unknown-route`, new URLSearchParams(), on);
  assert.equal(unknown.action, 'deny');
  if (unknown.action === 'deny') assert.equal(unknown.status, 404);
  const trav = evaluateCloudRoute('GET', `${API}/projects/../agents/custom`, new URLSearchParams(), on);
  assert.equal(trav.action, 'deny');
  if (trav.action === 'deny') assert.equal(trav.status, 404);

  assert.equal(rejectsProjectRootDir({ name: 'x', rootDir: '/etc' }), true);
  assert.equal(rejectsProjectRootDir({ name: 'x' }), false);
  assert.deepEqual(filterCloudHealthPayload(false, { ok: true, version: '0.2.0', projectsDir: '/data/secret' }), { ok: true });
  assert.deepEqual(
    filterCloudHealthPayload(true, { ok: true, version: '0.2.0', ffmpegAvailable: true, ffprobeAvailable: true, projectsDir: '/data/secret' }),
    { ok: true, version: '0.2.0', ffmpegAvailable: true, ffprobeAvailable: true },
  );
});

test('SSR auth pages escape HTML, support en/zh dictionaries, block open redirects, and logger redacts secrets', () => {
  assert.equal(safeNextPath('/projects/p1?tab=1', 'https://cloud.example.com'), '/projects/p1?tab=1');
  assert.equal(safeNextPath('//evil.com/x', 'https://cloud.example.com'), '/');
  assert.equal(safeNextPath('/a/..//evil.com', 'https://cloud.example.com'), '/');
  assert.equal(safeNextPath('/..//evil.com', 'https://cloud.example.com'), '/');
  assert.equal(safeNextPath('/%2e%2e//evil.com', 'https://cloud.example.com'), '/');
  assert.equal(safeNextPath('https://evil.com/x', 'https://cloud.example.com'), '/');
  assert.equal(safeNextPath('/\\evil.com', 'https://cloud.example.com'), '/');
  assert.equal(safeNextPath('/ok\r\nheader', 'https://cloud.example.com'), '/');

  const loginZh = renderLoginPage({ locale: 'zh', csrfToken: 'tok"<x>', nextPath: '/projects/1', errorCode: 'INVITE_KEY_POOL_EMPTY' });
  assert.match(loginZh, /登录工作台/);
  assert.match(loginZh, /tok&quot;&lt;x&gt;/);
  assert.doesNotMatch(loginZh, /tok"<x>/);

  const signupEn = renderSignupPage({ locale: 'en', csrfToken: 'csrf1', nextPath: '/' });
  assert.match(signupEn, /Create invite account/);

  const line = formatCloudLog('info', {
    event: 'req_done',
    reqId: 'r1',
    errorCategory: 'err sk-abc123456789 Bearer eyJhbGciOi __Host-opentv_sid=secret',
    // @ts-expect-error extra unwhitelisted field must be stripped
    prompt: 'private user script',
  });
  assert.match(line, /"errorCategory":"err \[REDACTED\] \[REDACTED\] \[REDACTED\]"/);
  assert.doesNotMatch(line, /sk-abc123456789/);
  assert.doesNotMatch(line, /eyJhbGciOi/);
  assert.doesNotMatch(line, /__Host-opentv_sid=secret/);
  assert.doesNotMatch(line, /private user script/);
});

test('PgTenantSettingsAdapter isolates users/workspaces and admin-cli manages invites, keys, quotas, suspend, and reconcile', async (t) => {
  const db = await createIsolatedPg(t);
  await db.appPool.query(`INSERT INTO users (id, email, password_hash, display_name) VALUES ('u_a', 'a@example.com', 'h', 'A'), ('u_b', 'b@example.com', 'h', 'B')`);
  await db.appPool.query(`INSERT INTO workspaces (id, slug, name, owner_user_id) VALUES ('ws_a', 'ws_a', 'A', 'u_a'), ('ws_b', 'ws_b', 'B', 'u_b')`);
  await db.appPool.query(`INSERT INTO workspace_members (workspace_id, user_id, role) VALUES ('ws_a', 'u_a', 'owner'), ('ws_b', 'u_b', 'owner')`);
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws_a', 0, 0, 20000000)`);

  const prefsA = createPgTenantSettingsAdapter(db.appPool, 'u_a', 'ws_a');
  const prefsB = createPgTenantSettingsAdapter(db.appPool, 'u_b', 'ws_b');
  await prefsA.updateUserSettings({ locale: 'zh-CN', theme: 'dark', defaultModels: { video: 'lf/minimax-h3' } });
  // Conditional initial-locale / migrated / legacy-locale writes must NOT clobber explicit choice
  await prefsA.updateUserSettings({ locale: 'en-US' }, { uiPreferenceSource: 'initial-locale' });
  await prefsA.updateUserSettings({ locale: 'en-US' }, { uiPreferenceSource: 'legacy-locale' });
  await prefsA.updateUserSettings({ locale: 'en-US' }, { uiPreferenceSource: 'migrated' });
  await prefsB.updateUserSettings({ locale: 'en-US', theme: 'light', defaultModels: { video: 'lf/happywan' } });
  assert.equal((await prefsA.getUserSettings())?.locale, 'zh-CN');
  assert.equal((await prefsA.getUserSettings())?.defaultModels?.video, 'lf/minimax-h3');
  assert.equal((await prefsB.getUserSettings())?.locale, 'en-US');
  assert.equal((await prefsB.getUserSettings())?.defaultModels?.video, 'lf/happywan');
  assert.equal((await prefsA.getBootstrappedUiPreferences())?.values.theme, 'dark');

  const masterKey = randomBytes(32).toString('base64');
  const cliEnv = {
    DATABASE_URL: db.appUrl,
    OPENTV_MASTER_KEY: masterKey,
    OPENTV_OTP_PEPPER: 'pep',
    OPENTV_PUBLIC_ORIGIN: 'https://cloud.example.com',
    OPENTV_ADMIN_TOKEN: 'adm',
    OPENTV_BILLING_TZ: 'Asia/Shanghai',
  };
  assert.equal(loadCloudConfig(cliEnv).billingTimeZone, 'Asia/Shanghai');
  // Duplicate master key version in LEGACY must fail closed
  assert.throws(() => loadCloudConfig({ ...cliEnv, OPENTV_MASTER_KEYS_LEGACY: `1:${randomBytes(32).toString('base64')}` }));

  // Missing --stdin on keys import and unknown action tokens must NOT echo raw key arguments
  const badImport = await runAdminCli(['keys', 'import', 'sk-leaked-cli-arg-999999'], cliEnv);
  assert.equal(badImport.exitCode, 1);
  assert.doesNotMatch(badImport.output, /sk-leaked-cli-arg-999999/);
  const badAction = await runAdminCli(['keys', 'sk-leaked-action-888888'], cliEnv);
  assert.equal(badAction.exitCode, 1);
  assert.doesNotMatch(badAction.output, /sk-leaked-action-888888/);
  assert.match(badAction.output, /Unknown command: keys/);

  const imp = await runAdminCli(['keys', 'import', '--stdin'], cliEnv, 'sk-cli-key-111111\nsk-cli-key-222222\n');
  assert.equal(imp.exitCode, 0);
  const stats = JSON.parse((await runAdminCli(['keys', 'stats'], cliEnv)).output) as { available: number };
  assert.equal(stats.available, 2);

  // Create 2 invites -> ambiguous prefix "OTV-" and LIKE wildcard "%" must be refused!
  const invRes = JSON.parse((await runAdminCli(['invites', 'create', '--count', '2', '--grant-cny', '50', '--daily-cny', '20'], cliEnv)).output) as { created: string[] };
  assert.equal(invRes.created.length, 2);
  const ambig = await runAdminCli(['invites', 'revoke', '--hint', 'OTV-'], cliEnv);
  assert.equal(ambig.exitCode, 1);
  assert.match(ambig.output, /Ambiguous/);
  const wildcard = await runAdminCli(['invites', 'revoke', '--hint', '%'], cliEnv);
  assert.equal(wildcard.exitCode, 1);
  const exact = await runAdminCli(['invites', 'revoke', '--hint', invRes.created[0].slice(0, 8)], cliEnv);
  assert.equal(exact.exitCode, 0);
  const listed = JSON.parse((await runAdminCli(['invites', 'list'], cliEnv)).output) as Array<{ code_id: string; revoked_at: string | null }>;
  const remaining = listed.find((r) => r.revoked_at === null)!;
  const bySha = await runAdminCli(['invites', 'revoke', '--sha256', remaining.code_id], cliEnv);
  assert.equal(bySha.exitCode, 0);

  // Same --op-id across two workspaces must credit both independently
  await db.appPool.query(`INSERT INTO workspace_quotas (workspace_id, balance_micro, reserved_micro, daily_limit_micro) VALUES ('ws_b', 0, 0, 20000000)`);
  const grant = await runAdminCli(['quotas', 'grant', '--workspace', 'ws_a', '--amount-cny', '100', '--op-id', 'g1', '--reason', 'topup'], cliEnv);
  assert.equal(grant.exitCode, 0);
  const grantB = await runAdminCli(['quotas', 'grant', '--workspace', 'ws_b', '--amount-cny', '50', '--op-id', 'g1', '--reason', 'topup'], cliEnv);
  assert.equal(grantB.exitCode, 0);
  assert.equal((JSON.parse(grantB.output) as { applied: boolean; balanceAfterMicro: string }).applied, true);
  assert.equal((JSON.parse(grantB.output) as { balanceAfterMicro: string }).balanceAfterMicro, '50000000');

  // Ambiguous op_id across two workspaces must fail reconcile without --workspace, succeed with --workspace
  const { PooledSubKeyProvisioner } = await import('../keys/pool.ts');
  const { QuotaLedger } = await import('../billing/ledger.ts');
  const { quoteOperation } = await import('../billing/quote.ts');
  const { parseMasterKeyRing } = await import('../config.ts');
  const kp = new PooledSubKeyProvisioner(db.appPool, parseMasterKeyRing(cliEnv));
  const keyA = (await kp.claim('ws_a'))!;
  const keyB = (await kp.claim('ws_b'))!;
  await db.appPool.query(`INSERT INTO cloud_jobs (id, workspace_id, user_id, project_id, job_kind, submission_key, request_digest, job_json) VALUES ('ja', 'ws_a', 'u_a', 'p', 'node', 'sa', 'da', '{}'::jsonb), ('jb', 'ws_b', 'u_b', 'p', 'node', 'sb', 'db', '{}'::jsonb)`);
  const l = new QuotaLedger(db.appPool, 'Asia/Shanghai');
  const q1 = quoteOperation({ modelId: 'lf/minimax-h3', modality: 'video', upstreamPreflightCny: '1' });
  await l.reserve({ workspaceId: 'ws_a', opId: 'shared-op', jobId: 'ja', callIdx: 0, keyId: keyA.id, requestDigest: 'ra', upstreamIdempotencyKey: 'ua', quote: q1 });
  await l.reserve({ workspaceId: 'ws_b', opId: 'shared-op', jobId: 'jb', callIdx: 0, keyId: keyB.id, requestDigest: 'rb', upstreamIdempotencyKey: 'ub', quote: q1 });
  const ambigRec = await runAdminCli(['jobs', 'reconcile', '--op', 'shared-op', '--outcome', 'release', '--evidence', 'tkt-1'], cliEnv);
  assert.equal(ambigRec.exitCode, 1);
  assert.match(ambigRec.output, /Ambiguous/);
  const exactRec = await runAdminCli(['jobs', 'reconcile', '--workspace', 'ws_a', '--op', 'shared-op', '--outcome', 'release', '--evidence', 'tkt-1'], cliEnv);
  assert.equal(exactRec.exitCode, 0);
  // Default reconcile leaves cloud_jobs.status untouched; --job-status explicitly syncs it.
  const jaBefore = await db.appPool.query<{ status: string }>(`SELECT status FROM cloud_jobs WHERE id = 'ja'`);
  assert.equal(jaBefore.rows[0]?.status, 'queued');
  const syncRec = await runAdminCli(['jobs', 'reconcile', '--workspace', 'ws_b', '--op', 'shared-op', '--outcome', 'release', '--evidence', 'tkt-2', '--job-status', 'error'], cliEnv);
  assert.equal(syncRec.exitCode, 0);
  const jbAfter = await db.appPool.query<{ status: string }>(`SELECT status FROM cloud_jobs WHERE id = 'jb'`);
  assert.equal(jbAfter.rows[0]?.status, 'error');

  const audit = await runAdminCli(['quotas', 'audit'], cliEnv);
  assert.equal(audit.exitCode, 0);
  assert.equal((JSON.parse(audit.output) as { ok: boolean }).ok, true);

  const susp = await runAdminCli(['users', 'suspend', '--email', 'a@example.com'], cliEnv);
  assert.equal(susp.exitCode, 0);
  assert.equal((JSON.parse(susp.output) as { userId: string }).userId, 'u_a');
});

test('redactCloudProjectResponse redacts job/project metadata, preserves .json asset bytes, and wrapCloudSseResponse redacts chunk-split SSE frames', async () => {
  const { redactCloudProjectResponse, wrapCloudSseResponse } = await import('../gateway-helpers.ts');

  // Job result containing nested project.rootDir is redacted
  const jobRes = new Response(
    JSON.stringify({ job: { id: 'j1', result: { project: { id: 'p-9', rootDir: '/data/opentv/workspaces/ws_1/p-9' } } } }),
    { status: 200, headers: { 'content-type': 'application/json', etag: '"orig"' } },
  );
  const redactedJob = await redactCloudProjectResponse(jobRes, '/api/jobs/j1');
  assert.equal(redactedJob.headers.get('etag'), null);
  assert.equal((await redactedJob.json()).job.result.project.rootDir, 'cloud://p-9');

  // Canvas deletion response containing project.rootDir is redacted
  const delCanvasRes = new Response(
    JSON.stringify({ ok: true, activeCanvasId: 'c-2', project: { id: 'p-9', rootDir: '/data/opentv/workspaces/ws_1/p-9' } }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
  const redactedDel = await redactCloudProjectResponse(delCanvasRes, '/api/projects/p-9/canvases/c-1');
  assert.equal((await redactedDel.json()).project.rootDir, 'cloud://p-9');

  // Raw .json asset download is NEVER buffered or rewritten
  const rawAssetBody = '{"rootDir":"/Users/alice/film"}';
  const assetRes = new Response(rawAssetBody, {
    status: 200,
    headers: { 'content-type': 'application/json; charset=utf-8', etag: '"asset-etag"' },
  });
  const untouchedAsset = await redactCloudProjectResponse(assetRes, '/api/projects/p-9/assets/file');
  assert.equal(untouchedAsset.headers.get('etag'), '"asset-etag"');
  assert.equal(await untouchedAsset.text(), rawAssetBody);

  // SSE chunk split mid-JSON still redacts project:updated rootDir and cleans up on close
  let cleaned = false;
  const fullEvent = `event: project:updated\ndata: {"project":{"id":"p-9","rootDir":"/data/ws/p-9"}}\n\n`;
  const encoder = new TextEncoder();
  const split = 31;
  const sseStream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(fullEvent.slice(0, split)));
      controller.enqueue(encoder.encode(fullEvent.slice(split)));
      controller.close();
    },
  });
  const wrapped = wrapCloudSseResponse(
    new Response(sseStream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    () => { cleaned = true; },
  );
  const sseText = await wrapped.text();
  assert.equal(cleaned, true);
  assert.match(sseText, /"rootDir":"cloud:\/\/p-9"/);
  assert.doesNotMatch(sseText, /\/data\/ws\/p-9/);
});
