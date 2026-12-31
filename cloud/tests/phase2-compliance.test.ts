import assert from 'node:assert/strict';
import test from 'node:test';
import {
  aiapbotManifestModel,
  buildAiapbotVideoWire,
} from '../../shared/aiapbot-models.ts';
import {
  buildFfmpegAigcMetadataArgs,
  resolveAigcLabelPolicy,
  type WorkspacePlanTier,
} from '../../shared/compliance-policy.ts';
import {
  hashComplianceIp,
  hasSignedNoWatermarkUndertaking,
  recordPolicyConsent,
  runPreSubmitModeration,
  type ModerationAdapter,
} from '../compliance/moderation.ts';
import { createIsolatedPg } from './pg-fixture.ts';

async function seedUserAndWorkspace(
  db: Awaited<ReturnType<typeof createIsolatedPg>>,
  userId: string,
  workspaceId: string,
): Promise<void> {
  await db.bootstrapPool.query(
    `INSERT INTO users (id, email, password_hash, display_name)
     VALUES ($1, $2, 'hash-placeholder', 'Compliance User')`,
    [userId, `${userId}@example.test`],
  );
  await db.bootstrapPool.query(
    `INSERT INTO workspaces (id, slug, name, kind, owner_user_id)
     VALUES ($1, $2, 'Compliance WS', 'personal', $3)`,
    [workspaceId, workspaceId.toLowerCase().replace(/[^a-z0-9-]/g, '-'), userId],
  );
  await db.bootstrapPool.query(
    `INSERT INTO workspace_members (workspace_id, user_id, role)
     VALUES ($1, $2, 'owner')`,
    [workspaceId, userId],
  );
}

test('resolveAigcLabelPolicy enforces full region x tier x undertaking matrix', () => {
  const unpaidTiers: WorkspacePlanTier[] = ['free', 'trial'];
  const paidTiers: WorkspacePlanTier[] = ['pro', 'team', 'enterprise'];

  for (const tier of unpaidTiers) {
    for (const undertaking of [false, true]) {
      const cn = resolveAigcLabelPolicy({
        region: 'cn',
        tier,
        hasSignedNoWatermarkUndertaking: undertaking,
        c2paOptIn: true,
      });
      assert.deepEqual(cn, {
        region: 'cn',
        tier,
        explicitVisibleWatermark: true,
        implicitMetadataRequired: true,
        upstreamAigcWatermark: true,
        standard: 'GB-45438-2025',
        c2paEnabled: false,
        requireRealNameKyc: true,
      });
    }

    for (const c2paOptIn of [false, true]) {
      const global = resolveAigcLabelPolicy({
        region: 'global',
        tier,
        hasSignedNoWatermarkUndertaking: true,
        c2paOptIn,
      });
      assert.deepEqual(global, {
        region: 'global',
        tier,
        explicitVisibleWatermark: true,
        implicitMetadataRequired: true,
        upstreamAigcWatermark: true,
        standard: 'C2PA',
        c2paEnabled: true,
        requireRealNameKyc: false,
      });
    }
  }

  for (const tier of paidTiers) {
    const cnUnsigned = resolveAigcLabelPolicy({
      region: 'cn',
      tier,
      hasSignedNoWatermarkUndertaking: false,
    });
    assert.deepEqual(cnUnsigned, {
      region: 'cn',
      tier,
      explicitVisibleWatermark: true,
      implicitMetadataRequired: true,
      upstreamAigcWatermark: true,
      standard: 'GB-45438-2025',
      c2paEnabled: false,
      requireRealNameKyc: true,
    });

    const cnSigned = resolveAigcLabelPolicy({
      region: 'cn',
      tier,
      hasSignedNoWatermarkUndertaking: true,
    });
    assert.deepEqual(cnSigned, {
      region: 'cn',
      tier,
      explicitVisibleWatermark: false,
      implicitMetadataRequired: true,
      upstreamAigcWatermark: false,
      standard: 'GB-45438-2025',
      c2paEnabled: false,
      requireRealNameKyc: true,
    });

    const globalNoC2pa = resolveAigcLabelPolicy({
      region: 'global',
      tier,
      c2paOptIn: false,
    });
    assert.deepEqual(globalNoC2pa, {
      region: 'global',
      tier,
      explicitVisibleWatermark: false,
      implicitMetadataRequired: false,
      upstreamAigcWatermark: false,
      standard: 'none',
      c2paEnabled: false,
      requireRealNameKyc: false,
    });

    const globalC2pa = resolveAigcLabelPolicy({
      region: 'global',
      tier,
      c2paOptIn: true,
    });
    assert.deepEqual(globalC2pa, {
      region: 'global',
      tier,
      explicitVisibleWatermark: false,
      implicitMetadataRequired: true,
      upstreamAigcWatermark: false,
      standard: 'C2PA',
      c2paEnabled: true,
      requireRealNameKyc: false,
    });
  }

  assert.throws(
    () =>
      resolveAigcLabelPolicy({
        region: 'invalid' as 'cn',
        tier: 'free',
      }),
    /Unsupported compliance region/,
  );
});

test('buildFfmpegAigcMetadataArgs emits safe FFmpeg arg array only when required', () => {
  const cnPolicy = resolveAigcLabelPolicy({
    region: 'cn',
    tier: 'pro',
    hasSignedNoWatermarkUndertaking: true,
  });
  const args = buildFfmpegAigcMetadataArgs(cnPolicy, {
    contentId: 'job_abc123',
    providerCode: 'opentv-cn',
  });
  assert.ok(Array.isArray(args));
  assert.deepEqual(
    args.filter((_, idx) => idx % 2 === 0),
    ['-metadata', '-metadata', '-metadata', '-metadata', '-metadata'],
  );
  const commentArg = args[1] ?? '';
  assert.ok(commentArg.startsWith('comment='));
  const parsed = JSON.parse(commentArg.slice('comment='.length)) as {
    AIGC?: { Label?: string; ContentProducer?: string; ProduceID?: string; Standard?: string };
  };
  assert.deepEqual(parsed.AIGC, {
    Label: '1',
    ContentProducer: 'opentv-cn',
    ProduceID: 'job_abc123',
    Standard: 'GB-45438-2025',
  });
  assert.ok(args.includes('aigc_standard=GB-45438-2025'));
  assert.ok(args.includes('aigc_is_generated=true'));
  assert.ok(args.includes('aigc_content_id=job_abc123'));
  assert.ok(args.includes('aigc_provider_code=opentv-cn'));

  const globalNoMetadata = resolveAigcLabelPolicy({
    region: 'global',
    tier: 'pro',
    c2paOptIn: false,
  });
  assert.deepEqual(
    buildFfmpegAigcMetadataArgs(globalNoMetadata, {
      contentId: 'job_abc123',
      providerCode: 'opentv-global',
    }),
    [],
  );

  assert.throws(
    () => buildFfmpegAigcMetadataArgs(cnPolicy, { contentId: 'bad\nid', providerCode: 'opentv-cn' }),
    /control characters/,
  );
  assert.throws(
    () => buildFfmpegAigcMetadataArgs(cnPolicy, { contentId: '   ', providerCode: 'opentv-cn' }),
    /non-empty/,
  );
});

test('buildAiapbotVideoWire defaults aigc_watermark to false and honors policy override', () => {
  const happywan = aiapbotManifestModel('lf/happywan');
  assert.ok(happywan);

  const defaultWire = buildAiapbotVideoWire(happywan, {
    mode: 'text-to-video',
    prompt: 'A quiet lantern courtyard at dusk.',
    aspectRatio: '16:9',
    resolution: '720p',
    duration: 5,
  });
  assert.equal(defaultWire.aigc_watermark, false);

  const cnFreePolicy = resolveAigcLabelPolicy({ region: 'cn', tier: 'free' });
  const watermarkedWire = buildAiapbotVideoWire(happywan, {
    mode: 'text-to-video',
    prompt: 'A quiet lantern courtyard at dusk.',
    aspectRatio: '16:9',
    resolution: '720p',
    duration: 5,
    aigcWatermark: cnFreePolicy.upstreamAigcWatermark,
  });
  assert.equal(watermarkedWire.aigc_watermark, true);

  const globalProPolicy = resolveAigcLabelPolicy({ region: 'global', tier: 'pro' });
  const cleanWire = buildAiapbotVideoWire(happywan, {
    mode: 'text-to-video',
    prompt: 'A quiet lantern courtyard at dusk.',
    aspectRatio: '16:9',
    resolution: '720p',
    duration: 5,
    aigcWatermark: globalProPolicy.upstreamAigcWatermark,
  });
  assert.equal(cleanWire.aigc_watermark, false);
});

test('hashComplianceIp computes deterministic HMAC-SHA256 without raw IP leakage', () => {
  const pepper = 'test-pepper-material';
  const h1 = hashComplianceIp(' 203.0.113.42 ', pepper);
  const h2 = hashComplianceIp('203.0.113.42', pepper);
  const h3 = hashComplianceIp('203.0.113.43', pepper);
  const h4 = hashComplianceIp('203.0.113.42', 'different-pepper');
  assert.equal(h1, h2);
  assert.notEqual(h1, h3);
  assert.notEqual(h1, h4);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(h1.includes('203.0.113.42'), false);
  assert.equal(
    hashComplianceIp('2001:DB8::1', pepper),
    hashComplianceIp('2001:db8::1', pepper),
  );
  assert.throws(() => hashComplianceIp('', pepper), /non-empty/);
  assert.throws(() => hashComplianceIp('127.0.0.1', '   '), /non-empty/);
});

test('recordPolicyConsent, hasSignedNoWatermarkUndertaking, and runPreSubmitModeration persist safely on real PG', async (t) => {
  const db = await createIsolatedPg(t);
  await seedUserAndWorkspace(db, 'u_comp_1', 'ws_comp_1');

  const ipHash = hashComplianceIp('198.51.100.77', 'pepper-compliance-test');
  await assert.rejects(
    () =>
      recordPolicyConsent(db.appPool, {
        userId: 'u_comp_1',
        policyKind: 'tos',
        policyVersion: '2026-01',
        ipHash: '198.51.100.77',
      }),
    /64-character hexadecimal/,
  );

  assert.equal(await hasSignedNoWatermarkUndertaking(db.appPool, 'u_comp_1'), false);

  await recordPolicyConsent(db.appPool, {
    userId: 'u_comp_1',
    policyKind: 'tos',
    policyVersion: '2026-01',
    ipHash,
  });
  await recordPolicyConsent(db.appPool, {
    userId: 'u_comp_1',
    policyKind: 'privacy',
    policyVersion: '2026-01',
    ipHash,
  });
  assert.equal(await hasSignedNoWatermarkUndertaking(db.appPool, 'u_comp_1'), false);

  const policyBefore = resolveAigcLabelPolicy({
    region: 'cn',
    tier: 'pro',
    hasSignedNoWatermarkUndertaking: await hasSignedNoWatermarkUndertaking(db.appPool, 'u_comp_1'),
  });
  assert.equal(policyBefore.explicitVisibleWatermark, true);
  assert.equal(policyBefore.upstreamAigcWatermark, true);
  assert.equal(policyBefore.implicitMetadataRequired, true);

  const consent = await recordPolicyConsent(db.appPool, {
    userId: 'u_comp_1',
    policyKind: 'no_watermark_undertaking',
    policyVersion: '2026-03',
    ipHash,
  });
  assert.equal(consent.policyKind, 'no_watermark_undertaking');
  assert.equal(consent.ipHash, ipHash);
  assert.equal(await hasSignedNoWatermarkUndertaking(db.appPool, 'u_comp_1'), true);
  assert.equal(await hasSignedNoWatermarkUndertaking(db.appPool, 'u_comp_1', '2026-03'), true);
  assert.equal(await hasSignedNoWatermarkUndertaking(db.appPool, 'u_comp_1', '2026-04'), false);

  const policyAfter = resolveAigcLabelPolicy({
    region: 'cn',
    tier: 'pro',
    hasSignedNoWatermarkUndertaking: await hasSignedNoWatermarkUndertaking(db.appPool, 'u_comp_1'),
  });
  assert.equal(policyAfter.explicitVisibleWatermark, false);
  assert.equal(policyAfter.upstreamAigcWatermark, false);
  assert.equal(policyAfter.implicitMetadataRequired, true);

  const secretPrompt = 'CONFIDENTIAL_PROMPT_NEVER_LOG_THIS_12345';
  const allowAdapter: ModerationAdapter = {
    providerName: 'mock-mod',
    async moderate() {
      return { decision: 'allow', category: 'clean' };
    },
  };
  const blockAdapter: ModerationAdapter = {
    providerName: 'mock-mod',
    async moderate() {
      return { decision: 'block', category: 'violence' };
    },
  };
  const reviewAdapter: ModerationAdapter = {
    providerName: 'mock-mod',
    async moderate() {
      return { decision: 'review', category: 'ambiguous' };
    },
  };
  const throwingAdapter: ModerationAdapter = {
    providerName: 'mock-mod',
    async moderate() {
      throw new Error(`network down for ${secretPrompt}`);
    },
  };
  const invalidAdapter: ModerationAdapter = {
    providerName: 'mock-mod',
    async moderate() {
      return { decision: 'maybe' as 'allow', category: 'bad' };
    },
  };

  const allowedRes = await runPreSubmitModeration(db.appPool, allowAdapter, {
    workspaceId: 'ws_comp_1',
    userId: 'u_comp_1',
    content: secretPrompt,
    requestId: 'req-allow',
  });
  assert.equal(allowedRes.allowed, true);
  assert.equal(allowedRes.billable, true);
  assert.equal(allowedRes.decision, 'allow');

  const blockedRes = await runPreSubmitModeration(db.appPool, blockAdapter, {
    workspaceId: 'ws_comp_1',
    userId: 'u_comp_1',
    content: secretPrompt,
    requestId: 'req-block',
  });
  assert.equal(blockedRes.allowed, false);
  assert.equal(blockedRes.billable, false);
  assert.equal(blockedRes.decision, 'block');
  assert.equal(blockedRes.category, 'violence');

  const reviewRes = await runPreSubmitModeration(db.appPool, reviewAdapter, {
    workspaceId: 'ws_comp_1',
    userId: 'u_comp_1',
    content: secretPrompt,
    requestId: 'req-review',
  });
  assert.equal(reviewRes.allowed, false);
  assert.equal(reviewRes.billable, false);
  assert.equal(reviewRes.decision, 'review');

  const errRes = await runPreSubmitModeration(db.appPool, throwingAdapter, {
    workspaceId: 'ws_comp_1',
    userId: 'u_comp_1',
    content: secretPrompt,
    requestId: 'req-err',
  });
  assert.equal(errRes.allowed, false);
  assert.equal(errRes.billable, false);
  assert.equal(errRes.decision, 'block');
  assert.equal(errRes.category, 'adapter_error');

  const unavailRes = await runPreSubmitModeration(db.appPool, null, {
    workspaceId: 'ws_comp_1',
    userId: 'u_comp_1',
    content: secretPrompt,
    requestId: 'req-unavail',
  });
  assert.equal(unavailRes.allowed, false);
  assert.equal(unavailRes.billable, false);
  assert.equal(unavailRes.decision, 'block');
  assert.equal(unavailRes.category, 'adapter_unavailable');

  const invalidRes = await runPreSubmitModeration(db.appPool, invalidAdapter, {
    workspaceId: 'ws_comp_1',
    userId: 'u_comp_1',
    content: secretPrompt,
    requestId: 'req-invalid',
  });
  assert.equal(invalidRes.allowed, false);
  assert.equal(invalidRes.billable, false);
  assert.equal(invalidRes.decision, 'block');
  assert.equal(invalidRes.category, 'invalid_verdict');

  const logs = await db.appPool.query<{
    id: string;
    decision: string;
    category: string;
    request_id: string;
    provider: string;
  }>(
    `SELECT id::text, decision, category, request_id, provider
     FROM content_moderation_logs
     WHERE workspace_id = 'ws_comp_1'
     ORDER BY id ASC`,
  );
  assert.equal(logs.rows.length, 6);
  assert.deepEqual(
    logs.rows.map((r) => [r.request_id, r.decision, r.category]),
    [
      ['req-allow', 'allow', 'clean'],
      ['req-block', 'block', 'violence'],
      ['req-review', 'review', 'ambiguous'],
      ['req-err', 'block', 'adapter_error'],
      ['req-unavail', 'block', 'adapter_unavailable'],
      ['req-invalid', 'block', 'invalid_verdict'],
    ],
  );
  assert.equal(JSON.stringify(logs.rows).includes(secretPrompt), false);

  await assert.rejects(
    () =>
      db.appPool.query(
        `UPDATE content_moderation_logs SET decision = 'allow' WHERE id = $1`,
        [blockedRes.logId],
      ),
    (err: unknown) => (err as { code?: string }).code === '42501',
  );
  await assert.rejects(
    () => db.appPool.query(`DELETE FROM content_moderation_logs WHERE id = $1`, [blockedRes.logId]),
    (err: unknown) => (err as { code?: string }).code === '42501',
  );
});
