import { createHash, randomBytes } from 'node:crypto';
import { HttpException, HttpStatus } from '@nestjs/common';
import type { QueryResult, QueryResultRow } from 'pg';

/** A pg client or the pool: both run queries. */
export interface Q {
  query<R extends QueryResultRow = QueryResultRow>(text: string, params?: unknown[]): Promise<QueryResult<R>>;
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const randomToken = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const newId = () => randomBytes(12).toString('base64url');

/** `Élodie Fabre` gives `elodie-fabre`: ids are URN segments, `[A-Za-z0-9_-]+`. */
export function slug(text: string): string {
  const s = text
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'x';
}

export const userUrn = (org: string, id: string) => `urn:tunako:${org}:id:user:${id}`;
export const teamUrn = (org: string, id: string) => `urn:tunako:${org}:id:team:${id}`;
export const lastSegment = (urn: string) => urn.split(':').slice(-1)[0];

/** `{ error }` bodies, like the other apps. */
export const fail = (status: HttpStatus, error: string) => new HttpException({ error }, status);
export const badRequest = (error: string) => fail(HttpStatus.BAD_REQUEST, error);
export const forbidden = (error: string) => fail(HttpStatus.FORBIDDEN, error);
export const notFound = (error: string) => fail(HttpStatus.NOT_FOUND, error);
export const conflict = (error: string) => fail(HttpStatus.CONFLICT, error);

export const iso = (d: Date | string | null | undefined): string | null =>
  d ? new Date(d).toISOString() : null;
