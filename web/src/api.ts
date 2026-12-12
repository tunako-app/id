import { ApiError, useApi } from '@tunako/react';

/** The message of an error answer (`{ error }`), for a person to read. */
export function messageOf(err: unknown): string {
  if (err instanceof ApiError) {
    const body = err.body as { error?: string } | undefined;
    return body?.error ?? `Erreur ${err.status}`;
  }
  return err instanceof Error ? err.message : String(err);
}

/** The sign-in pages call these with the session cookie, no token yet. */
export async function pub<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  const parsed = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(res.status, parsed);
  return parsed as T;
}

/** ID's own API with the signed-in person's token (`get`, `post`, `put`, `patch`, `del` of the kit). */
export const useIdApi = () => useApi('id');

export interface User {
  id: string;
  urn: string;
  name: string;
  email: string;
  kind: 'person' | 'admin' | 'service' | 'guest';
  status: 'planned' | 'active' | 'disabled';
  role: 'member' | 'admin';
  disabled: boolean;
  disabledReason: string | null;
  employeeUrn: string | null;
  ownerId: string | null;
  startsAt: string | null;
  expiresAt: string | null;
  lastSignInAt: string | null;
  locale: string;
  timezone: string;
  aliases: string[];
  sponsorId: string | null;
  teamIds: string[];
}

export interface Me extends User {
  passkeyCount: number;
  passwordFallbackAvailable: boolean;
  totpEnabled: boolean;
}

export interface Team {
  id: string;
  urn: string;
  name: string;
  origin: 'people' | 'manual';
  peopleTeamUrn: string | null;
  memberCount: number;
}

export interface Session {
  id: string;
  createdAt: string;
  lastSeenAt: string;
  device?: string;
  country: string | null;
  current: boolean;
}

export interface AuditEvent {
  id: string;
  at: string;
  type: string;
  actorId: string | null;
  subjectId: string | null;
  country: string | null;
  detail: Record<string, unknown>;
}
