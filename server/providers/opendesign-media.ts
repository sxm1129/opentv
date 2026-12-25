import { downloadMediaOutput } from './atlascloud.ts';
import { getOpenDesignBearer, resolveAmrProfile, type GetAccountStatusOptions } from './opendesign.ts';

export async function downloadOpenDesignMediaOutput(
  url: string,
  signal?: AbortSignal,
  scope?: GetAccountStatusOptions,
) {
  const auth = await getOpenDesignBearer(scope, undefined, true);
  const apiUrl = auth?.apiUrl || resolveAmrProfile().apiUrl;
  return downloadMediaOutput(url, {
    signal,
    policy: 'same-origin-or-public',
    allowedOrigin: new URL(apiUrl).origin,
  });
}
