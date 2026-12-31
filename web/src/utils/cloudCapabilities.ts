import type { CloudSession } from '../api/cloud';
import { isCloudDomMarker } from '../api/transport';
import { useCloudSession } from '../store/cloudSession';

export function isCloudAgentEnabled(
  session: CloudSession | null | undefined = useCloudSession.getState().session,
): boolean {
  if (!isCloudDomMarker()) return true;
  if (!session?.cloudMode) return false;
  return (session.capabilities as { agent?: boolean } | undefined)?.agent === true;
}

export function isCloudAgentDisabled(
  session: CloudSession | null | undefined = useCloudSession.getState().session,
): boolean {
  return isCloudDomMarker() && !isCloudAgentEnabled(session);
}

export function useIsCloudAgentDisabled(): boolean {
  const session = useCloudSession((s) => s.session);
  return isCloudAgentDisabled(session);
}

export function isCloudViewer(
  session: CloudSession | null | undefined = useCloudSession.getState().session,
): boolean {
  return isCloudDomMarker() && session?.cloudMode === true && session.user.role === 'viewer';
}

export function useIsCloudViewer(): boolean {
  const role = useCloudSession((s) => s.session?.user.role);
  return isCloudDomMarker() && role === 'viewer';
}

export function safeCloudSupportUrl(raw: string | undefined): string | undefined {
  if (!raw || !URL.canParse(raw)) return undefined;
  const parsed = new URL(raw);
  return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined;
}
