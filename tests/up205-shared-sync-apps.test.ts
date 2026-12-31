import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DEFAULT_REVENUE_SHARE_BPS,
  MAX_REVENUE_SHARE_BPS,
  computeCreatorShareMicro,
  computeSyncManifestDiff,
  materializeAppCanvas,
  sanitizeCanvasForTemplatePublish,
  validateAppFormInputs,
  validateTemplateInputSchema,
  type TemplateInputField,
} from '../shared/sync-and-apps.ts';

test('computeSyncManifestDiff classifies unchanged, reusable, missingOnCloud, and missingOnLocal', () => {
  const shaSame = 'A'.repeat(64);
  const shaUpdated = 'b'.repeat(64);
  const shaReused = 'C'.repeat(64);
  const shaNew = 'd'.repeat(64);
  const shaCloudOnly = 'e'.repeat(64);

  const local = [
    { rel: 'assets/same.png', sha256: ` ${shaSame} `, sizeBytes: 100 },
    { rel: 'assets/updated.png', sha256: shaUpdated, sizeBytes: 200 },
    { rel: 'assets/copied.png', sha256: shaReused, sizeBytes: 300 },
    { rel: 'assets/brand-new.png', sha256: shaNew, sizeBytes: 400 },
  ];
  const cloudProject = [
    {
      rel: 'assets/same.png',
      sha256: shaSame.toLowerCase(),
      sizeBytes: 100,
      versionId: 'v1',
      updatedAt: '2026-12-31T00:00:00.000Z',
    },
    { rel: 'assets/updated.png', sha256: 'f'.repeat(64), sizeBytes: 180 },
    { rel: 'assets/cloud-only.png', sha256: shaCloudOnly.toUpperCase(), sizeBytes: 500 },
  ];
  const workspaceCloud = [
    {
      projectId: 'proj_other',
      rel: 'refs/hero.png',
      sha256: shaReused.toLowerCase(),
      sizeBytes: 300,
    },
  ];

  const diff = computeSyncManifestDiff(local, cloudProject, workspaceCloud);

  assert.deepEqual(diff.unchanged, [
    {
      rel: 'assets/same.png',
      sha256: shaSame.toLowerCase(),
      sizeBytes: 100,
      versionId: 'v1',
      updatedAt: '2026-12-31T00:00:00.000Z',
    },
  ]);
  assert.deepEqual(diff.reusableBySha256, [
    {
      rel: 'assets/copied.png',
      sha256: shaReused.toLowerCase(),
      sizeBytes: 300,
      reusableFromRel: 'refs/hero.png',
      reusableFromProjectId: 'proj_other',
    },
  ]);
  assert.deepEqual(diff.missingOnCloud, [
    { rel: 'assets/updated.png', sha256: shaUpdated, sizeBytes: 200 },
    { rel: 'assets/brand-new.png', sha256: shaNew, sizeBytes: 400 },
  ]);
  assert.deepEqual(diff.missingOnLocal, [
    { rel: 'assets/cloud-only.png', sha256: shaCloudOnly, sizeBytes: 500 },
  ]);
});

test('computeSyncManifestDiff matches updated rel against workspace cloud entries and skips reuse when omitted', () => {
  const sha = '1'.repeat(64);
  const local = [{ rel: 'assets/a.png', sha256: sha, sizeBytes: 50 }];
  const cloud = [{ rel: 'assets/a.png', sha256: '2'.repeat(64), sizeBytes: 40 }];

  const withoutWorkspace = computeSyncManifestDiff(local, cloud);
  assert.equal(withoutWorkspace.reusableBySha256.length, 0);
  assert.equal(withoutWorkspace.missingOnCloud.length, 1);

  const withWorkspace = computeSyncManifestDiff(local, cloud, [
    { projectId: 'proj_a', rel: 'assets/dup.png', sha256: sha.toUpperCase(), sizeBytes: 50 },
  ]);
  assert.equal(withWorkspace.missingOnCloud.length, 0);
  assert.deepEqual(withWorkspace.reusableBySha256, [
    {
      rel: 'assets/a.png',
      sha256: sha,
      sizeBytes: 50,
      reusableFromRel: 'assets/dup.png',
      reusableFromProjectId: 'proj_a',
    },
  ]);
});

test('computeCreatorShareMicro uses exact BigInt floor math and validates inputs', () => {
  assert.equal(MAX_REVENUE_SHARE_BPS, 1000);
  assert.equal(DEFAULT_REVENUE_SHARE_BPS, 500);
  assert.equal(computeCreatorShareMicro(10000n, 500), 500n);
  assert.equal(computeCreatorShareMicro(9999n, 500), 499n);
  assert.equal(computeCreatorShareMicro(12345n, 0), 0n);
  assert.equal(computeCreatorShareMicro(12345n, 1000), 1234n);
  assert.equal(
    computeCreatorShareMicro(90071992547409930001n, 750),
    (90071992547409930001n * 750n) / 10000n,
  );

  assert.throws(() => computeCreatorShareMicro(-1n, 500), RangeError);
  assert.throws(() => computeCreatorShareMicro(100n, -1), RangeError);
  assert.throws(() => computeCreatorShareMicro(100n, 1001), RangeError);
  assert.throws(() => computeCreatorShareMicro(100n, 12.5), RangeError);
  assert.throws(() => computeCreatorShareMicro(100n, Number.NaN), RangeError);
  assert.throws(() => computeCreatorShareMicro(100n, Number.POSITIVE_INFINITY), RangeError);
});

test('sanitizeCanvasForTemplatePublish strips secrets, local paths, outputs, large data URIs, and cycles', () => {
  const largeDataUri = `data:image/png;base64,${'A'.repeat(300)}`;
  const smallDataUri = 'data:image/png;base64,iVBORw0KGgo=';
  const sharedStyle = { theme: 'dark' };
  const raw: Record<string, unknown> = {
    version: 1,
    apiKey: 'sk-live-123',
    api_key: 'sk-2',
    'private-key': 'pem',
    Authorization: 'Bearer xyz',
    cookie: 'sid=abc',
    session_id: 'sess-1',
    bearer: 'abc',
    credentials: { keep: true },
    credential: 'drop',
    nested: {
      secret: 'top-secret',
      token: 'tok',
      password: 'pw',
      access_key: 'ak',
      note: 'A cozy home/office scene in Tokyo',
      embeddedUnix: 'load /Users/alice/frame.png',
      embeddedWin: 'open C:\\Temp\\frame.png',
      embeddedFile: 'see file:///tmp/render.mp4',
      tinyData: smallDataUri,
      bigData: largeDataUri,
      httpsUrl: 'https://cdn.example.com/home/cover.png',
    },
    nodes: [
      {
        id: 'n1',
        localPath: '/Users/alice/project/n1.png',
        rootDir: '/opt/opentv',
        projectDir: '/home/bob/p',
        absolutePath: 'D:\\work\\p',
        outputAssets: ['out1.png', 'out2.png'],
        style: sharedStyle,
        data: {
          prompt: 'Hero shot',
          unixPath: '/var/tmp/x.png',
          winPath: 'C:\\Users\\alice\\a.png',
          fileUrl: 'file:///Users/alice/a.png',
          style: sharedStyle,
        },
      },
      {
        id: 'n2',
        outputAssets: [],
        data: { prompt: 'Second shot', count: Number.NaN },
      },
    ],
  };
  raw.self = raw;

  const { sanitizedCanvas, strippedCount } = sanitizeCanvasForTemplatePublish(raw);
  assert.ok(strippedCount >= 18);
  assert.equal('apiKey' in sanitizedCanvas, false);
  assert.equal('api_key' in sanitizedCanvas, false);
  assert.equal('private-key' in sanitizedCanvas, false);
  assert.equal('Authorization' in sanitizedCanvas, false);
  assert.equal('cookie' in sanitizedCanvas, false);
  assert.equal('session_id' in sanitizedCanvas, false);
  assert.equal('bearer' in sanitizedCanvas, false);
  assert.equal('credential' in sanitizedCanvas, false);
  assert.equal(sanitizedCanvas.self, null);

  const nested = sanitizedCanvas.nested as Record<string, unknown>;
  assert.equal('secret' in nested, false);
  assert.equal('token' in nested, false);
  assert.equal('password' in nested, false);
  assert.equal('access_key' in nested, false);
  assert.equal(nested.note, 'A cozy home/office scene in Tokyo');
  assert.equal(nested.embeddedUnix, '');
  assert.equal(nested.embeddedWin, '');
  assert.equal(nested.embeddedFile, '');
  assert.equal(nested.tinyData, smallDataUri);
  assert.equal(nested.bigData, '');
  assert.equal(nested.httpsUrl, 'https://cdn.example.com/home/cover.png');

  const nodes = sanitizedCanvas.nodes as Array<Record<string, unknown>>;
  assert.deepEqual(nodes[0].outputAssets, []);
  assert.equal('localPath' in nodes[0], false);
  assert.equal('rootDir' in nodes[0], false);
  assert.equal('projectDir' in nodes[0], false);
  assert.equal('absolutePath' in nodes[0], false);
  assert.deepEqual(nodes[0].style, { theme: 'dark' });
  const n1Data = nodes[0].data as Record<string, unknown>;
  assert.equal(n1Data.prompt, 'Hero shot');
  assert.equal(n1Data.unixPath, '');
  assert.equal(n1Data.winPath, '');
  assert.equal(n1Data.fileUrl, '');
  assert.deepEqual(n1Data.style, { theme: 'dark' });
  assert.equal((nodes[1].data as Record<string, unknown>).count, null);

  // Original input stays untouched and second pass is idempotent.
  assert.equal(raw.apiKey, 'sk-live-123');
  const second = sanitizeCanvasForTemplatePublish(sanitizedCanvas);
  assert.equal(second.strippedCount, 0);
  assert.deepEqual(second.sanitizedCanvas, sanitizedCanvas);
  assert.doesNotThrow(() => JSON.stringify(sanitizedCanvas));

  // Non-object and deep nesting guards.
  assert.deepEqual(sanitizeCanvasForTemplatePublish(null), {
    sanitizedCanvas: {},
    strippedCount: 0,
  });
  let deep: Record<string, unknown> = { leaf: 'ok' };
  for (let i = 0; i < 40; i += 1) {
    deep = { child: deep };
  }
  const deepRes = sanitizeCanvasForTemplatePublish(deep);
  assert.ok(deepRes.strippedCount >= 1);

  const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<string, unknown>;
  const protoRes = sanitizeCanvasForTemplatePublish(protoPayload);
  assert.equal(protoRes.sanitizedCanvas.ok, 1);
  assert.equal(Object.hasOwn(protoRes.sanitizedCanvas, '__proto__'), false);
  assert.equal(protoRes.strippedCount, 1);
});

test('validateTemplateInputSchema accepts valid schema and rejects invalid definitions', () => {
  const valid = validateTemplateInputSchema([
    { key: 'prompt', label: ' Prompt ', type: 'textarea', required: true, nodeId: ' n1 ', extra: 'ignored' },
    { key: 'title', label: 'Title', type: 'text', placeholder: 'Enter title', defaultValue: 'Hi' },
    { key: 'style', label: 'Style', type: 'select', options: ['anime', 'film'], defaultValue: 'anime' },
    { key: 'refImage', label: 'Reference', type: 'image_url', defaultValue: 'https://example.com/a.png' },
    { key: 'ratio', label: 'Ratio', type: 'aspect_ratio', defaultValue: '9:16' },
    { key: 'steps', label: 'Steps', type: 'number', min: 1, max: 50, defaultValue: 20 },
  ]);
  assert.equal(valid.ok, true);
  if (!valid.ok) return;
  assert.equal(valid.schema.length, 6);
  assert.equal(valid.schema[0].label, 'Prompt');
  assert.equal(valid.schema[0].nodeId, 'n1');
  assert.equal('extra' in valid.schema[0], false);

  assert.equal(validateTemplateInputSchema('not-array').ok, false);
  assert.equal(
    validateTemplateInputSchema(
      Array.from({ length: 17 }, (_, i) => ({ key: `f${i}`, label: `F${i}`, type: 'text' })),
    ).ok,
    false,
  );
  assert.equal(validateTemplateInputSchema([null]).ok, false);
  assert.equal(validateTemplateInputSchema([{ key: '_bad', label: 'Bad', type: 'text' }]).ok, false);
  assert.equal(validateTemplateInputSchema([{ key: '1bad', label: 'Bad', type: 'text' }]).ok, false);
  assert.equal(validateTemplateInputSchema([{ key: 'bad-key', label: 'Bad', type: 'text' }]).ok, false);
  assert.equal(validateTemplateInputSchema([{ key: 'constructor', label: 'Bad', type: 'text' }]).ok, false);
  assert.equal(
    validateTemplateInputSchema([
      { key: 'dup', label: 'One', type: 'text' },
      { key: 'dup', label: 'Two', type: 'text' },
    ]).ok,
    false,
  );
  assert.equal(validateTemplateInputSchema([{ key: 'k', label: '  ', type: 'text' }]).ok, false);
  assert.equal(validateTemplateInputSchema([{ key: 'k', label: 'K', type: 'file' }]).ok, false);
  assert.equal(validateTemplateInputSchema([{ key: 's', label: 'S', type: 'select', options: [] }]).ok, false);
  assert.equal(
    validateTemplateInputSchema([{ key: 's', label: 'S', type: 'select', options: ['a'], defaultValue: 'b' }]).ok,
    false,
  );
  assert.equal(validateTemplateInputSchema([{ key: 'n', label: 'N', type: 'number', min: Number.NaN }]).ok, false);
  assert.equal(validateTemplateInputSchema([{ key: 'n', label: 'N', type: 'number', min: 5, max: 2 }]).ok, false);
  assert.equal(
    validateTemplateInputSchema([{ key: 'n', label: 'N', type: 'number', min: 1, max: 10, defaultValue: 11 }]).ok,
    false,
  );
  assert.equal(
    validateTemplateInputSchema([{ key: 'r', label: 'R', type: 'aspect_ratio', defaultValue: '5:4' }]).ok,
    false,
  );
  assert.equal(
    validateTemplateInputSchema([{ key: 'u', label: 'U', type: 'image_url', defaultValue: 'javascript:alert(1)' }]).ok,
    false,
  );
  assert.equal(
    validateTemplateInputSchema([{ key: 'b', label: 'B', type: 'text', required: 'yes' }]).ok,
    false,
  );
});

test('validateAppFormInputs enforces types, required fields, URL schemes, length, and aspect ratios', () => {
  const schema: TemplateInputField[] = [
    { key: 'prompt', label: 'Prompt', type: 'textarea', required: true },
    { key: 'title', label: 'Title', type: 'text' },
    { key: 'style', label: 'Style', type: 'select', options: ['anime', 'noir'], defaultValue: 'anime' },
    { key: 'ref', label: 'Ref', type: 'image_url' },
    { key: 'ratio', label: 'Ratio', type: 'aspect_ratio', required: true, defaultValue: '16:9' },
    { key: 'count', label: 'Count', type: 'number', min: 1, max: 10 },
  ];

  const ok = validateAppFormInputs(schema, {
    prompt: 'A'.repeat(4000),
    ref: ' https://example.com/ref.png ',
    count: 5,
  });
  assert.deepEqual(ok, {
    ok: true,
    values: {
      prompt: 'A'.repeat(4000),
      style: 'anime',
      ref: 'https://example.com/ref.png',
      ratio: '16:9',
      count: 5,
    },
  });

  const httpOk = validateAppFormInputs(schema, { prompt: 'ok', ref: 'http://localhost:3000/x.png' });
  assert.equal(httpOk.ok, true);

  const missingReq = validateAppFormInputs(schema, {});
  assert.equal(missingReq.ok, false);
  if (!missingReq.ok) assert.equal(missingReq.fieldKey, 'prompt');

  const emptyReq = validateAppFormInputs(schema, { prompt: '   ' });
  assert.equal(emptyReq.ok, false);

  const unknownKey = validateAppFormInputs(schema, { prompt: 'ok', extra: 1 });
  assert.equal(unknownKey.ok, false);
  if (!unknownKey.ok) assert.equal(unknownKey.fieldKey, 'extra');

  const tooLong = validateAppFormInputs(schema, { prompt: 'A'.repeat(4001) });
  assert.equal(tooLong.ok, false);

  assert.equal(validateAppFormInputs(schema, { prompt: 'ok', style: 'oil' }).ok, false);
  assert.equal(validateAppFormInputs(schema, { prompt: 'ok', ref: 'javascript:alert(1)' }).ok, false);
  assert.equal(validateAppFormInputs(schema, { prompt: 'ok', ref: 'data:image/png;base64,abc' }).ok, false);
  assert.equal(validateAppFormInputs(schema, { prompt: 'ok', ref: 'file:///etc/passwd' }).ok, false);
  assert.equal(validateAppFormInputs(schema, { prompt: 'ok', count: '5' }).ok, false);
  assert.equal(validateAppFormInputs(schema, { prompt: 'ok', count: Number.POSITIVE_INFINITY }).ok, false);
  assert.equal(validateAppFormInputs(schema, { prompt: 'ok', count: 0 }).ok, false);
  assert.equal(validateAppFormInputs(schema, { prompt: 'ok', count: 11 }).ok, false);
  assert.equal(validateAppFormInputs(schema, { prompt: 'ok', ratio: '5:4' }).ok, false);

  for (const ratio of ['16:9', '9:16', '1:1', '4:3', '3:4', '21:9', '2.39:1', 'auto']) {
    const res = validateAppFormInputs(schema, { prompt: 'ok', ratio });
    assert.equal(res.ok, true, `expected ratio ${ratio} to pass`);
  }

  assert.equal(validateAppFormInputs(schema, [] as unknown as Record<string, unknown>).ok, false);
});

test('materializeAppCanvas deep-clones and applies values to matching nodes without mutating input', () => {
  const schema: TemplateInputField[] = [
    { key: 'prompt', label: 'Prompt', type: 'textarea', nodeId: 'n_prompt' },
    { key: 'ratio', label: 'Ratio', type: 'aspect_ratio', nodeId: 'n_prompt' },
    { key: 'ref', label: 'Ref', type: 'image_url', nodeId: 'n_ref' },
    { key: 'missingNode', label: 'Missing', type: 'text', nodeId: 'does_not_exist' },
    { key: 'unbound', label: 'Unbound', type: 'text' },
  ];
  const baseCanvas = {
    nodes: [
      { id: 'n_prompt', data: { prompt: 'old', aspectRatio: '16:9', keep: true } },
      { id: 'n_ref' },
    ],
    edges: [{ id: 'e1', source: 'n_ref', target: 'n_prompt' }],
  };

  const result = materializeAppCanvas(baseCanvas, schema, {
    prompt: 'new prompt',
    ratio: '9:16',
    ref: 'https://example.com/hero.png',
    missingNode: 'ignored',
    unbound: 'ignored',
  });

  const nodes = result.nodes as Array<Record<string, unknown>>;
  assert.deepEqual(nodes[0].data, {
    prompt: 'new prompt',
    aspectRatio: '9:16',
    keep: true,
  });
  assert.deepEqual(nodes[1].data, {
    referenceUrl: 'https://example.com/hero.png',
  });
  assert.deepEqual(result.edges, baseCanvas.edges);

  // Original canvas must remain untouched.
  assert.equal((baseCanvas.nodes[0].data as Record<string, unknown>).prompt, 'old');
  assert.equal('data' in baseCanvas.nodes[1], false);

  // Canvas without nodes array returns an unchanged deep clone.
  const noNodes = materializeAppCanvas({ meta: { v: 1 } }, schema, { prompt: 'x' });
  assert.deepEqual(noNodes, { meta: { v: 1 } });
});
