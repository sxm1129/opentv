import { randomUUID } from 'node:crypto';
import type { McpSessionState } from './tools.ts';

export const SESSION_TTL_MS = 30 * 60_000;
export const MAX_SESSIONS = 128;

export interface HttpSessionRecord {
  id: string;
  lastActiveAt: number;
  turnKey?: string;
  clientApp?: string;
  pending: Map<string | number, AbortController>;
  state: McpSessionState;
}

export const sessions = new Map<string, HttpSessionRecord>();
export const fallbackState: McpSessionState = {};

function abortAndDeleteSession(id: string, session: HttpSessionRecord): void {
  // Snapshot and clear before aborting so abort listeners cannot re-enter double-aborts.
  const controllers = [...session.pending.values()];
  session.pending.clear();
  for (const controller of controllers) {
    controller.abort();
  }
  sessions.delete(id);
}

export function touchSession(session: HttpSessionRecord, now = Date.now()): void {
  session.lastActiveAt = now;
  if (sessions.get(session.id) === session) {
    sessions.delete(session.id);
    sessions.set(session.id, session);
  }
}

export function deleteSession(id: string): boolean {
  const session = sessions.get(id);
  if (!session) return false;
  abortAndDeleteSession(id, session);
  return true;
}

export function pruneSessions(now = Date.now()): void {
  for (const [id, session] of sessions) {
    if (now - session.lastActiveAt > SESSION_TTL_MS) {
      abortAndDeleteSession(id, session);
    }
  }
}

export function getActiveSession(id: string, now = Date.now()): HttpSessionRecord | undefined {
  pruneSessions(now);
  return sessions.get(id);
}

export function sessionNotFoundError(isBatch: boolean, messages: unknown[]): Record<string, unknown> {
  const first = !isBatch && messages[0] && typeof messages[0] === 'object' ? messages[0] as { id?: unknown } : null;
  const id = typeof first?.id === 'string' || typeof first?.id === 'number' ? first.id : null;
  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32001, message: 'Session not found or expired' },
  };
}

export function createSession(now = Date.now()): HttpSessionRecord {
  pruneSessions(now);
  while (sessions.size >= MAX_SESSIONS) {
    let oldestId: string | undefined;
    let oldestSession: HttpSessionRecord | undefined;
    for (const [id, existing] of sessions) {
      if (!oldestSession || existing.lastActiveAt < oldestSession.lastActiveAt) {
        oldestId = id;
        oldestSession = existing;
      }
    }
    if (!oldestId || !oldestSession) break;
    abortAndDeleteSession(oldestId, oldestSession);
  }
  const session: HttpSessionRecord = {
    id: randomUUID(),
    pending: new Map(),
    lastActiveAt: now,
    state: {},
  };
  sessions.set(session.id, session);
  return session;
}
