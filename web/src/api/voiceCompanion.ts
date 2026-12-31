import { apiFetch } from './transport';
import { ApiError } from './job-poll';
import type { LocalModelEntry } from '../components/settings/OpenSkydiveLocalModelLibrary';
import type { AccessibilityElement, FreefallMode } from '../components/voice/freefallClient';
import type { VisionModelOption } from '../components/voice/openSkydivePrefs';
import type { RecoverResponse, TurnPlanResponse, VoiceAction } from '../components/voice/openSkydiveTypes';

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

export interface VoiceSystemActionResult {
  ok: boolean;
  summary: string;
}

export interface VoiceRecoverRequest {
  goal: string;
  errorMessage: string;
  context: Record<string, unknown>;
}

export interface VoiceDexterClickRequest {
  jpegBase64: string;
  task: string;
  cursorX: number;
  cursorY: number;
}

export interface VoiceDexterClickResult {
  normX: number;
  normY: number;
  ms: number;
}

export interface VoiceTurnRequest {
  transcript: string;
  isFinalPause: boolean;
  localOnly?: boolean;
  speculative?: boolean;
  incremental?: boolean;
  modelSpec?: string;
  context: Record<string, unknown>;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
}

export interface VoiceEouRequest {
  text: string;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
}

export interface VoiceEouResult {
  probability: number;
  threshold?: number;
  complete: boolean;
  ms: number;
}

export interface VoiceFreefallStreamRequest {
  transcript: string;
  jpegBase64: string;
  elements: AccessibilityElement[];
  mode: FreefallMode;
  modelSpec: string;
  customLocalUrl?: string;
  history: Array<{ role: 'user' | 'assistant'; text: string }>;
  round: number;
  previousSteps: string[];
  locale: string;
}

function parseResponseText(text: string): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // fail-open: preserve raw non-JSON body for error inspection.
    return text;
  }
}

function toApiError(status: number, parsed: unknown): ApiError {
  const rawError = typeof parsed === 'object' && parsed !== null && 'error' in parsed
    ? (parsed as { error?: unknown }).error
    : undefined;
  const message = typeof rawError === 'string' && rawError.trim() ? rawError : `HTTP ${status}`;
  return new ApiError(message, status, parsed);
}

export async function voiceCompanionRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const hasJsonBody = init?.body !== undefined && !(init.body instanceof FormData);
  const headers = new Headers(init?.headers);
  if (hasJsonBody && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await apiFetch(path, { ...init, headers });
  const parsed = parseResponseText(await res.text());
  if (!res.ok) throw toApiError(res.status, parsed);
  return parsed as T;
}

function postVoiceCompanionJson<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  return voiceCompanionRequest<T>(path, { method: 'POST', body: JSON.stringify(body), signal });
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

export function voiceCompanionSystemAction(
  action: VoiceAction | { type: 'os.openApp'; appName: string } | { type: 'os.openUrl'; url: string },
  signal?: AbortSignal,
): Promise<VoiceSystemActionResult> {
  return postVoiceCompanionJson<VoiceSystemActionResult>('/voice-companion/system-action', action, signal);
}

export function voiceCompanionRecover(body: VoiceRecoverRequest, signal?: AbortSignal): Promise<RecoverResponse> {
  return postVoiceCompanionJson<RecoverResponse>('/voice-companion/recover', body, signal);
}

export function voiceCompanionDexterClick(
  body: VoiceDexterClickRequest,
  signal?: AbortSignal,
): Promise<VoiceDexterClickResult> {
  return postVoiceCompanionJson<VoiceDexterClickResult>('/voice-companion/dexter-click', body, signal);
}

export function voiceCompanionTurn(body: VoiceTurnRequest, signal?: AbortSignal): Promise<TurnPlanResponse> {
  return postVoiceCompanionJson<TurnPlanResponse>('/voice-companion/turn', body, signal);
}

export function voiceCompanionEou(body: VoiceEouRequest, signal?: AbortSignal): Promise<VoiceEouResult> {
  return postVoiceCompanionJson<VoiceEouResult>('/voice-companion/eou', body, signal);
}

export async function streamVoiceCompanionFreefall(
  body: VoiceFreefallStreamRequest,
  signal?: AbortSignal,
): Promise<Response> {
  const res = await apiFetch('/voice-companion/freefall-stream', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    throw toApiError(res.status, parseResponseText(await res.text()));
  }
  return res;
}
