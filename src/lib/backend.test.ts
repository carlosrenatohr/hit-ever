import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  parseSessionUser,
  recordsBase,
  resolveBackend,
  restHeaders,
  sessionUserHeaders,
  sessionUserUrl,
  storageObjectUrl,
  verifySessionToken,
} from './backend.js'

afterEach(() => vi.unstubAllGlobals())

const SUPABASE = { kind: 'supabase', url: 'https://ref.supabase.co', key: 'sb_secret_x' } as const
const INSFORGE = { kind: 'insforge', url: 'https://proj.insforge.app', key: 'admin-key' } as const

describe('resolveBackend', () => {
  it('prefers the DB_* pair (Supabase)', () => {
    const b = resolveBackend({
      DB_API_URL: 'https://ref.supabase.co/',
      DB_API_KEY: 'sb_secret_x',
      INSFORGE_API_URL: 'https://proj.insforge.app',
      INSFORGE_API_KEY: 'old',
    })
    expect(b).toEqual({ kind: 'supabase', url: 'https://ref.supabase.co', key: 'sb_secret_x' })
  })

  it('falls back to the legacy pair (rollback keeps working)', () => {
    const b = resolveBackend({ INSFORGE_API_URL: 'https://proj.insforge.app/', INSFORGE_API_KEY: 'old' })
    expect(b).toEqual({ kind: 'insforge', url: 'https://proj.insforge.app', key: 'old' })
  })

  it('returns null when nothing is configured', () => {
    expect(resolveBackend({})).toBeNull()
    expect(resolveBackend({ DB_API_URL: 'https://x' })).toBeNull() // key missing
  })
})

describe('paths and headers', () => {
  it('uses /rest/v1 and sends apikey on Supabase', () => {
    expect(recordsBase('supabase', 'https://ref.supabase.co')).toBe('https://ref.supabase.co/rest/v1')
    expect(restHeaders('supabase', 'sb_secret_x')).toEqual({
      Authorization: 'Bearer sb_secret_x',
      'Content-Type': 'application/json',
      apikey: 'sb_secret_x',
    })
  })

  it('uses /api/database/records and no apikey on InsForge', () => {
    expect(recordsBase('insforge', 'https://proj.insforge.app')).toBe('https://proj.insforge.app/api/database/records')
    expect(restHeaders('insforge', 'k')).not.toHaveProperty('apikey')
  })

  it('points the session check at the right endpoint', () => {
    expect(sessionUserUrl('supabase', 'https://ref.supabase.co')).toBe('https://ref.supabase.co/auth/v1/user')
    expect(sessionUserUrl('insforge', 'https://proj.insforge.app')).toBe('https://proj.insforge.app/api/auth/sessions/current')
  })

  it('session check sends the user token plus apikey on Supabase, token only on InsForge', () => {
    expect(sessionUserHeaders('supabase', 'sb_secret_x', 'user-token')).toEqual({
      Authorization: 'Bearer user-token',
      apikey: 'sb_secret_x',
    })
    expect(sessionUserHeaders('insforge', 'admin', 'user-token')).toEqual({ Authorization: 'Bearer user-token' })
  })

  it('builds the public branding URL per backend', () => {
    expect(storageObjectUrl('supabase', 'https://ref.supabase.co', 'logos/hit.png')).toBe(
      'https://ref.supabase.co/storage/v1/object/public/branding/logos/hit.png',
    )
    expect(storageObjectUrl('insforge', 'https://proj.insforge.app', 'logos/hit.png')).toBe(
      'https://proj.insforge.app/api/storage/buckets/branding/objects/logos/hit.png',
    )
  })
})

describe('parseSessionUser', () => {
  it('reads the InsForge shapes', () => {
    expect(parseSessionUser({ user: { id: 'u1', email: 'a@b.c' } })).toEqual({ id: 'u1', email: 'a@b.c' })
    expect(parseSessionUser({ data: { user: { id: 'u2' } } })).toEqual({ id: 'u2', email: null })
  })

  it('reads the Supabase shape (user object at the root)', () => {
    expect(parseSessionUser({ id: 'u3', email: 'x@y.z', role: 'authenticated' })).toEqual({ id: 'u3', email: 'x@y.z' })
  })

  it('rejects bodies without a user id', () => {
    expect(parseSessionUser(null)).toBeNull()
    expect(parseSessionUser({})).toBeNull()
    expect(parseSessionUser({ id: '' })).toBeNull()
    expect(parseSessionUser('nope')).toBeNull()
  })
})

describe('verifySessionToken', () => {
  it('accepts a Supabase user payload', async () => {
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ id: 'u1', email: 'a@b.c' }), { status: 200 }))
    await expect(verifySessionToken(SUPABASE, 'tok')).resolves.toEqual({
      ok: true,
      user: { id: 'u1', email: 'a@b.c' },
    })
  })

  it('maps 401/403 to UNAUTHORIZED', async () => {
    vi.stubGlobal('fetch', async () => new Response('{}', { status: 401 }))
    await expect(verifySessionToken(INSFORGE, 'tok')).resolves.toMatchObject({ ok: false, code: 'UNAUTHORIZED', status: 401 })
  })

  it('maps upstream failures to AUTH_UPSTREAM', async () => {
    vi.stubGlobal('fetch', async () => new Response('boom', { status: 500 }))
    await expect(verifySessionToken(SUPABASE, 'tok')).resolves.toMatchObject({ ok: false, code: 'AUTH_UPSTREAM', status: 503 })

    vi.stubGlobal('fetch', async () => {
      throw new Error('offline')
    })
    await expect(verifySessionToken(SUPABASE, 'tok')).resolves.toMatchObject({ ok: false, code: 'AUTH_UPSTREAM' })
  })

  it('sends the project key in apikey when talking to Supabase', async () => {
    let headers: Record<string, string> = {}
    vi.stubGlobal('fetch', async (_input: Request | string, init?: RequestInit) => {
      headers = (init?.headers ?? {}) as Record<string, string>
      return new Response(JSON.stringify({ id: 'u1' }), { status: 200 })
    })
    await verifySessionToken(SUPABASE, 'tok')
    expect(headers.apikey).toBe('sb_secret_x')
    expect(headers.Authorization).toBe('Bearer tok')
  })
})
