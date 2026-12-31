export type ComplianceRegion = 'cn' | 'global';

export type WorkspacePlanTier = 'free' | 'trial' | 'pro' | 'team' | 'enterprise';

export type AigcLabelStandard = 'GB-45438-2025' | 'C2PA' | 'none';

export type CompliancePolicyKind = 'tos' | 'privacy' | 'no_watermark_undertaking';

export type ModerationStage = 'pre_submit' | 'post_output' | 'export';

export type ModerationDecision = 'allow' | 'block' | 'review';

export interface AigcLabelPolicyInput {
  region: ComplianceRegion;
  tier: WorkspacePlanTier;
  hasSignedNoWatermarkUndertaking?: boolean;
  c2paOptIn?: boolean;
}

export interface AigcLabelPolicy {
  region: ComplianceRegion;
  tier: WorkspacePlanTier;
  explicitVisibleWatermark: boolean;
  implicitMetadataRequired: boolean;
  upstreamAigcWatermark: boolean;
  standard: AigcLabelStandard;
  c2paEnabled: boolean;
  requireRealNameKyc: boolean;
}

export interface AigcFfmpegMetadataInput {
  contentId: string;
  providerCode: string;
}

export function isPaidWorkspacePlanTier(tier: WorkspacePlanTier): boolean {
  return tier === 'pro' || tier === 'team' || tier === 'enterprise';
}

export function resolveAigcLabelPolicy(input: AigcLabelPolicyInput): AigcLabelPolicy {
  const { region, tier } = input;
  const isPaid = isPaidWorkspacePlanTier(tier);

  if (region === 'cn') {
    if (!isPaid) {
      return {
        region: 'cn',
        tier,
        explicitVisibleWatermark: true,
        implicitMetadataRequired: true,
        upstreamAigcWatermark: true,
        standard: 'GB-45438-2025',
        c2paEnabled: false,
        requireRealNameKyc: true,
      };
    }
    const undertakingSigned = Boolean(input.hasSignedNoWatermarkUndertaking);
    return {
      region: 'cn',
      tier,
      explicitVisibleWatermark: !undertakingSigned,
      implicitMetadataRequired: true,
      upstreamAigcWatermark: !undertakingSigned,
      standard: 'GB-45438-2025',
      c2paEnabled: false,
      requireRealNameKyc: true,
    };
  }

  if (region === 'global') {
    if (!isPaid) {
      return {
        region: 'global',
        tier,
        explicitVisibleWatermark: true,
        implicitMetadataRequired: true,
        upstreamAigcWatermark: true,
        standard: 'C2PA',
        c2paEnabled: true,
        requireRealNameKyc: false,
      };
    }
    const c2paEnabled = Boolean(input.c2paOptIn);
    return {
      region: 'global',
      tier,
      explicitVisibleWatermark: false,
      implicitMetadataRequired: c2paEnabled,
      upstreamAigcWatermark: false,
      standard: c2paEnabled ? 'C2PA' : 'none',
      c2paEnabled,
      requireRealNameKyc: false,
    };
  }

  throw new Error(`Unsupported compliance region: ${String(region)}`);
}

function assertCleanMetadataField(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`AIGC metadata ${label} must be a non-empty string.`);
  }
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error(`AIGC metadata ${label} must not contain control characters.`);
    }
  }
  return trimmed;
}

export function buildFfmpegAigcMetadataArgs(
  policy: AigcLabelPolicy,
  metadata: AigcFfmpegMetadataInput,
): string[] {
  if (!policy.implicitMetadataRequired) {
    return [];
  }
  const contentId = assertCleanMetadataField(metadata.contentId, 'contentId');
  const providerCode = assertCleanMetadataField(metadata.providerCode, 'providerCode');
  const commentPayload = JSON.stringify({
    AIGC: {
      Label: '1',
      ContentProducer: providerCode,
      ProduceID: contentId,
      Standard: policy.standard,
    },
  });

  return [
    '-metadata',
    `comment=${commentPayload}`,
    '-metadata',
    `aigc_standard=${policy.standard}`,
    '-metadata',
    'aigc_is_generated=true',
    '-metadata',
    `aigc_content_id=${contentId}`,
    '-metadata',
    `aigc_provider_code=${providerCode}`,
  ];
}
