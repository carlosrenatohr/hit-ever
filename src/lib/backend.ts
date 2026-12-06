// ============================================================================
// Backend resolver — the Worker's data plane can be InsForge or Supabase.
// ============================================================================
// Both expose the SAME PostgREST query language; what changes is the base path
// (`/api/database/records` vs `/rest/v1`), the auth header (Supabase requires
// `apikey` IN ADDITION to `Authorization`) and the auth-session endpoint.
//
// Selection is by variable presence, not a flag:
//   DB_API_URL + DB_API_KEY        → Supabase
//   INSFORGE_API_URL + INSFORGE_API_KEY → InsForge (legacy)
//
// That keeps rollback working from the previous deployment: the old code reads
// INSFORGE_* and the new code prefers DB_*. During the cut-over both sets live
// in wrangler; INSFORGE_* is deleted once the rollback window closes.

import type { CloudflareBindings } from '../types/index.js'

export type BackendKind = 'insforge' | 'supabase'

export interface BackendConfig {
  kind: BackendKind
  /** Base URL without trailing slash (e.g. https://<ref>.supabase.co). */
  url: string
  /** Server-side admin/secret key. Never leaves the Worker. */
  key: string
}

type BackendEnv = Pick<
  CloudflareBindings,
  'DB_API_URL' | 'DB_API_KEY' | 'INSFORGE_API_URL' | 'INSFORGE_API_KEY'
>

function trimUrl(url: string): string {
  return url.replace(/\/+$/, '')
}

/** Resolves the configured backend, or null when neither pair is set. */
export function resolveBackend(env: BackendEnv): BackendConfig | null {
  const dbUrl = env.DB_API_URL?.trim()
  const dbKey = env.DB_API_KEY?.trim()
  if (dbUrl && dbKey) return { kind: 'supabase', url: trimUrl(dbUrl), key: dbKey }

  const igUrl = env.INSFORGE_API_URL?.trim()
  const igKey = env.INSFORGE_API_KEY?.trim()
  if (igUrl && igKey) return { kind: 'insforge', url: trimUrl(igUrl), key: igKey }

  return null
}

/** PostgREST base for table reads/writes. */
export function recordsBase(kind: BackendKind, url: string): string {
  return kind === 'supabase'
    ? `${url}/rest/v1`
    : `${url}/api/database/records`
}

/** Headers for the server-side (RLS-bypassing) data key. */
export function restHeaders(kind: BackendKind, key: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json',
  }
  // Supabase's PostgREST rejects a request with only `Authorization` (401 "No
  // API key found in request") — the project key must also travel in `apikey`.
  if (kind === 'supabase') headers.apikey = key
  return headers
}

/** Endpoint that returns the user behind a panel access token. */
export function sessionUserUrl(kind: BackendKind, url: string): string {
  return kind === 'supabase'
    ? `${url}/auth/v1/user`
    : `${url}/api/auth/sessions/current`
}

/** Headers for validating a panel user's token (uses the admin key + the user token). */
export function sessionUserHeaders(kind: BackendKind, key: string, token: string): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${token}` }
  if (kind === 'supabase') headers.apikey = key
  return headers
}

/**
 * Normalizes the three shapes the auth upstream can return:
 *   InsForge:  { user: {...} } | { data: { user: {...} } }
 *   Supabase:  { id, email, ... } (the user object itself)
 */
export function parseSessionUser(body: unknown): { id: string; email: string | null } | null {
  if (!body || typeof body !== 'object') return null
  const b = body as Record<string, unknown>
  const candidate =
    (b.user as Record<string, unknown> | undefined) ??
    ((b.data as Record<string, unknown> | undefined)?.user as Record<string, unknown> | undefined) ??
    b
  const id = candidate?.id
  if (typeof id !== 'string' || id.length === 0) return null
  const email = typeof candidate.email === 'string' ? candidate.email : null
  return { id, email }
}

/** Public URL of a branding object (bucket `branding` is public). */
export function storageObjectUrl(kind: BackendKind, url: string, objectKey: string): string {
  return kind === 'supabase'
    ? `${url}/storage/v1/object/public/branding/${objectKey}`
    : `${url}/api/storage/buckets/branding/objects/${objectKey}`
}

export type SessionCheck =
  | { ok: true; user: { id: string; email: string | null } }
  | { ok: false; code: 'UNAUTHORIZED' | 'AUTH_UPSTREAM'; message: string; status: 401 | 503 }

/**
 * Validates a panel user's access token against the backend's auth service.
 * Shared by the billing and config gates so both speak the same two protocols.
 */
export async function verifySessionToken(backend: BackendConfig, token: string): Promise<SessionCheck> {
  let res: Response
  try {
    res = await fetch(sessionUserUrl(backend.kind, backend.url), {
      headers: sessionUserHeaders(backend.kind, backend.key, token),
    })
  } catch {
    return { ok: false, code: 'AUTH_UPSTREAM', message: 'Could not reach the auth service.', status: 503 }
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, code: 'UNAUTHORIZED', message: 'Invalid or expired session.', status: 401 }
  }
  if (!res.ok) {
    return { ok: false, code: 'AUTH_UPSTREAM', message: `Auth service returned ${res.status}.`, status: 503 }
  }
  const user = parseSessionUser(await res.json().catch(() => null))
  if (!user) {
    return { ok: false, code: 'UNAUTHORIZED', message: 'Session has no user.', status: 401 }
  }
  return { ok: true, user }
}
