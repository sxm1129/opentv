import { apiFetch } from './transport';
import { ApiError } from './job-poll';
import type { LocalModelEntry } from '../components/settings/OpenSkydiveLocalModelLibrary';
import type { VisionModelOption } from '../components/voice/openSkydivePrefs';

export interface VoiceCompanionStatusResponse {
  amphionLiveReady?: boolean;
  visionModels?: VisionModelOption[];
  defaultVisionModel?: string;
}

export interface VoiceLocalModelsResponse {
  models: LocalModelEntry[];
  totalInstalledMb: number | null;
}

export interface VoiceOsPermissionsResponse {
  supported: boolean;
  accessibility: boolean;
  screenCapture: boolean;
}

export interface VoiceActionResult {
  ok: boolean;
  error?: string;
}

export interface StartVoiceLocalModelResult extends VoiceActionResult {
  running?: boolean;
  starting?: boolean;
}

export interface RequestVoiceOsPermissionResult extends VoiceActionResult {
  accessibility?: boolean;
  screenCapture?: boolean;
}

export async function voiceCompanionRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const hasJsonBody = init?.body !== undefined && !(init.body instanceof FormData);
  const headers = new Headers(init?.headers);
  if (hasJsonBody && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await apiFetch(path, { ...init, headers });
  const text = await res.text();
  let parsed: unknown = undefined;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }
  if (!res.ok) {
    const rawError = typeof parsed === 'object' && parsed !== null && 'error' in parsed
      ? (parsed as { error?: unknown }).error
      : undefined;
    const message = typeof rawError === 'string' && rawError.trim() ? rawError : `HTTP ${res.status}`;
    throw new ApiError(message, res.status, parsed);
  }
  return parsed as T;
}

function postVoiceCompanionJson<T>(path: string, body: unknown): Promise<T> {
  return voiceCompanionRequest<T>(path, { method: 'POST', body: JSON.stringify(body) });
}

export function getVoiceCompanionStatus(
  locale: string,
  options: { duplex?: boolean; signal?: AbortSignal } = {},
): Promise<VoiceCompanionStatusResponse> {
  const qs = `?locale=${encodeURIComponent(locale)}${options.duplex ? '&duplex=1' : ''}`;
  return voiceCompanionRequest<VoiceCompanionStatusResponse>(`/voice-companion/status${qs}`, {
    signal: options.signal,
  });
}

export function listVoiceLocalModels(locale: string, signal?: AbortSignal): Promise<VoiceLocalModelsResponse> {
  return voiceCompanionRequest<VoiceLocalModelsResponse>(
    `/voice-companion/local-models?locale=${encodeURIComponent(locale)}`,
    { signal },
  );
}

export function getVoiceOsPermissions(signal?: AbortSignal): Promise<VoiceOsPermissionsResponse> {
  return voiceCompanionRequest<VoiceOsPermissionsResponse>('/voice-companion/os-permissions', { signal });
}

export function requestVoiceOsPermission(
  kind: 'accessibility' | 'screen' | 'both',
): Promise<RequestVoiceOsPermissionResult> {
  return postVoiceCompanionJson<RequestVoiceOsPermissionResult>('/voice-companion/request-os-permission', { kind });
}

export function startVoiceLocalModel(id: string): Promise<StartVoiceLocalModelResult> {
  return postVoiceCompanionJson<StartVoiceLocalModelResult>('/voice-companion/local-models/start', { id });
}

export function stopVoiceLocalModel(id: string): Promise<VoiceActionResult> {
  return postVoiceCompanionJson<VoiceActionResult>('/voice-companion/local-models/stop', { id });
}

export function downloadVoiceLocalModel(id: string): Promise<VoiceActionResult> {
  return postVoiceCompanionJson<VoiceActionResult>('/voice-companion/local-models/download', { id });
}

export function cancelVoiceLocalModel(id: string): Promise<VoiceActionResult> {
  return postVoiceCompanionJson<VoiceActionResult>('/voice-companion/local-models/cancel', { id });
}

export function deleteVoiceLocalModel(id: string): Promise<VoiceActionResult> {
  return voiceCompanionRequest<VoiceActionResult>(`/voice-companion/local-models/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}
