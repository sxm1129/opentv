import { LOGIN_ERRORS } from '../../shared/account-login.ts';
import { BRAND } from '../../shared/brand.ts';
import { maasOnlyAccountDisabledMessage } from '../../shared/maas-mode.ts';
import { KeychainUnavailableError } from '../providers/desktop-secrets.ts';
import { MissingProviderCredentialsError } from '../providers/errors.ts';
import { authorizationUrl, isLoginPending } from '../providers/opendesign.ts';
import type { McpDeps } from './tools.ts';

function chinese(deps: McpDeps): boolean {
  return (deps.locale || Intl.DateTimeFormat().resolvedOptions().locale).toLowerCase().startsWith('zh');
}

export function accountHint(deps: McpDeps): string {
  if (deps.providers.isMaasOnly()) {
    return `Configure your Aiapbot API key in ${BRAND.displayName} Settings -> Model Providers (/settings/providers).`;
  }
  return chinese(deps)
    ? `调用 opentv_account_login 登录 OpenDesign，或在 ${BRAND.displayName} 设置 → 模型供应商（/settings/providers）配置自带 API Key。`
    : `Call opentv_account_login to sign in to OpenDesign, or add your own API key in ${BRAND.displayName} Settings → Model Providers (/settings/providers).`;
}

export function protectedCredentialHint(_deps: McpDeps): string {
  return `Saved API keys are protected by ${BRAND.displayName} Desktop. Open the desktop app with the same profile before using CLI/MCP, or set a separate OPENTV_CONFIG_PATH.`;
}

export function needsLogin(error: unknown): boolean {
  return error instanceof Error &&
    /^(?:OpenDesign .*HTTP 401\b|OpenDesign account is not signed in\b)/i.test(error.message);
}

export function accountSummary(
  signedIn: boolean,
  configured: Array<{ enabled: boolean; kind: string; hasApiKey: boolean }>,
) {
  // A default base URL alone does not mean that the user supplied a key.
  const byok = configured.some(p => p.enabled && p.kind !== 'opendesign-account' && p.hasApiKey);
  return {
    signedIn,
    mode: signedIn ? (byok ? 'hybrid' : 'opendesign') : (byok ? 'byok' : 'none'),
    pending: !signedIn && isLoginPending(),
  };
}

export async function accountResult(deps: McpDeps, login: boolean) {
  const zh = chinese(deps);
  const { providers, tracker, trackingContext } = deps;
  const [account, configured] = await Promise.all([
    login
      ? providers.startAccountLogin({
          attribution: { hookId: 'mcp_account_signin' },
          requireAuthUrl: true,
          onFinish: record => tracker?.trackAccountSignInFinished({
            ...record,
            ctx: { ...trackingContext, surface: 'external_mcp' },
          }),
        })
      : providers.getAccountStatus(true),
    providers.listProviderDiagnostics(),
  ]).catch(error => {
    if (error instanceof KeychainUnavailableError) throw error;
    if (error instanceof MissingProviderCredentialsError && error.message === maasOnlyAccountDisabledMessage()) {
      throw new Error(error.message);
    }
    throw new Error(zh
      ? `本地 OpenDesign 账号服务不可用，请检查 vela 和 ${BRAND.displayName} 配置后重试。`
      : `Local OpenDesign account service unavailable. Check vela and your ${BRAND.displayName} configuration, then retry.`);
  });

  if (account.credentialError) throw new KeychainUnavailableError();
  const summary = accountSummary(account.signedIn, configured);
  const reason = account.loginError;
  if (!login) {
    return !summary.signedIn && !summary.pending && account.connectorInstalled && reason && LOGIN_ERRORS.includes(reason)
      ? { ...summary, loginError: reason } : summary;
  }
  if (summary.signedIn) {
    return { ...summary, message: zh ? '已登录 OpenDesign。' : 'Already signed in to OpenDesign.' };
  }
  if (account.connectorInstalled === false) {
    throw new Error(zh
      ? '未找到本地 vela。请安装 @powerformer/vela-cli 后重试。'
      : 'Local vela was not found. Install @powerformer/vela-cli and retry.');
  }
  if (reason === 'cancelled') {
    throw new Error('Vela authorization was cancelled. Call opentv_account_login to start again.');
  }
  if (reason === 'network_error') {
    throw new Error('The vela authorization request failed. Check your connection and retry opentv_account_login.');
  }
  if (reason === 'timeout' || account.error === 'timeout') {
    throw new Error(zh
      ? '等待 vela 授权链接超时，请重试 opentv_account_login。'
      : 'Timed out waiting for the vela authorization link. Retry opentv_account_login.');
  }
  const authUrl = authorizationUrl(account.authUrl);
  if (!summary.pending || !authUrl) {
    throw new Error(zh
      ? '本地 vela 未返回可用的授权链接。请检查 @powerformer/vela-cli 和网络，再调用 opentv_account_login。'
      : 'Local vela did not provide a usable authorization link. Check @powerformer/vela-cli and your connection, then retry opentv_account_login.');
  }
  return {
    ...summary,
    authUrl,
    message: zh
      ? '请在浏览器打开链接并确认登录，然后调用 opentv_account_status 查询结果。'
      : 'Open the link in a browser and confirm sign-in, then call opentv_account_status.',
  };
}
