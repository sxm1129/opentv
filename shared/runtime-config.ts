// Only these values cross the sidecar boundary. Never accept endpoints or commands.
export interface RuntimeConfig {
  featureFlags: {
    pricingPageEnabled: boolean;
    communityContentReady: boolean;
    hostedSkillsCatalogEnabled: boolean;
    maasOnly?: boolean;
  };
  // Absent keys preserve the behavior of pre-switch payloads. Only false disables.
  killSwitches?: {
    openSkydive?: boolean;
    localAgentsAutoDetect?: boolean;
    localH3Install?: boolean;
    autoUpdateDownload?: boolean;
  };
  notices: { en: string; zh?: string }[];
  minAppVersion?: string;
  recommendedMinVersion?: string;
}

export const defaultRuntimeConfig: RuntimeConfig = {
  featureFlags: {
    pricingPageEnabled: true,
    communityContentReady: false,
    hostedSkillsCatalogEnabled: true,
  },
  notices: [],
};

export function initialRuntimeConfig(): RuntimeConfig {
  const value = typeof document !== 'undefined' && document.documentElement?.dataset?.runtimeConfig;
  if (value) {
    try {
      const snapshot = JSON.parse(decodeURIComponent(value));
      if (snapshot?.featureFlags && Array.isArray(snapshot.notices)) return snapshot;
    } catch {
      // fail-open: corrupt bootstrap falls back to closed MaaS-only defaults rather than reopening external UI
    }
    return {
      featureFlags: {
        pricingPageEnabled: false,
        communityContentReady: false,
        hostedSkillsCatalogEnabled: true,
        maasOnly: true,
      },
      notices: [],
    };
  }
  return defaultRuntimeConfig;
}
