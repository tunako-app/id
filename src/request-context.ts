import { AsyncLocalStorage } from 'node:async_hooks';

/** What the OIDC storage adapter needs to know about the request that triggered a write. */
export interface RequestInfo {
  /** The ID session cookie of the request, when there is one. */
  sid?: string;
  ip?: string;
  userAgent?: string;
  country?: string | null;
}

export const requestInfo = new AsyncLocalStorage<RequestInfo>();

export const SESSION_COOKIE = 'tk_session';

/** `a=1; b=2` to a map. Enough for our own cookie, no dependency. */
export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (header ?? '').split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

/** "Firefox on Linux": what the sessions list shows. */
export function deviceOf(ua: string | undefined): string {
  if (!ua) return 'Unknown device';
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /Firefox\//.test(ua)
      ? 'Firefox'
      : /Chrome\//.test(ua)
        ? 'Chrome'
        : /Safari\//.test(ua)
          ? 'Safari'
          : /node|undici|curl/i.test(ua)
            ? 'Command line'
            : 'Browser';
  const os = /Android/.test(ua)
    ? 'Android'
    : /iPhone|iPad/.test(ua)
      ? 'iOS'
      : /Windows/.test(ua)
        ? 'Windows'
        : /Mac OS X|Macintosh/.test(ua)
          ? 'macOS'
          : /Linux/.test(ua)
            ? 'Linux'
            : '';
  return os ? `${browser} on ${os}` : browser;
}
