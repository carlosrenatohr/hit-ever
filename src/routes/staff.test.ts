import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../index.js'
import type { IngestOutcome } from '../services/ingest.js'

// Replace the real ingest chain (Cargotrack + InsForge) with a stub: the route
// tests below exercise auth, role gate, cooldown and the envelope, not scraping.
let ingestOutcome: IngestOutcome = { ok: true, provider: 'everest' }

vi.mock('../services/ingest.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/ingest.js')>()
  return {
    ...actual,
    IngestService: class {
      async ingestOne(_provider: string, _guia: string): Promise<boolean> {
        return ingestOutcome.ok
      }
      async ingestOneAnyProvider(_guia: string): Promise<string | null> {
        return ingestOutcome.ok ? ingestOutcome.provider : null
      }
      async ingestOneDetailed(_provider: string, _guia: string): Promise<IngestOutcome> {
        return ingestOutcome
      }
      async ingestOneAnyProviderDetailed(_guia: string): Promise<IngestOutcome> {
        return ingestOutcome
      }
    },
  }
})

const ctx = { waitUntil() {}, passThroughOnException() {} }

const ENV = {
  INSFORGE_API_URL: 'https://a4qvtp8s.us-east.insforge.app',
  INSFORGE_API_KEY: 'admin-key',
  UPSTASH_REDIS_URL: 'https://u.upstash.io',
  UPSTASH_REDIS_TOKEN: 't',
}

let role: string
let cooldownHeld: boolean
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  role = 'admin'
  ingestOutcome = { ok: true, provider: 'everest' }
  cooldownHeld = false
  fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input)
    if (url.includes('/api/auth/sessions/current')) {
      return new Response(JSON.stringify({ user: { id: 'u1', email: 'a@b.c' } }), { status: 200 })
    }
    if (url.includes('/api/database/records/app_users')) {
      return new Response(
        JSON.stringify([{ role, active: true, name: null, email: 'a@b.c' }]),
        { status: 200 },
      )
    }
    if (url.includes('/set/')) {
      if (cooldownHeld) return new Response(JSON.stringify({ result: null }), { status: 200 })
      cooldownHeld = true
      return new Response(JSON.stringify({ result: 'OK' }), { status: 200 })
    }
    if (url.includes('/del/')) {
      cooldownHeld = false
      return new Response(JSON.stringify({ result: 1 }), { status: 200 })
    }
    if (url.includes('/ttl/')) {
      return new Response(JSON.stringify({ result: 250 }), { status: 200 })
    }
    throw new Error(`unexpected fetch: ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function post(path: string, token?: string): Promise<Response> {
  const headers: Record<string, string> = {}
  if (token) headers.Authorization = `Bearer ${token}`
  return Promise.resolve(
    worker.fetch(new Request(`https://t.test${path}`, { method: 'POST', headers }), ENV as never, ctx as never),
  )
}

describe('POST /staff/packages/:guia/refresh', () => {
  it('rejects a malformed guia with 422 INVALID_PARAM', async () => {
    const res = await post('/staff/packages/bad%20guia/refresh', 'token')
    expect(res.status).toBe(422)
    const body = (await res.json()) as { ok: boolean; error: { code: string } }
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('INVALID_PARAM')
  })

  it('rejects a missing bearer token with 401 UNAUTHORIZED before any fetch', async () => {
    const res = await post('/staff/packages/123456/refresh')
    expect(res.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('rejects a non-admin role with 403 FORBIDDEN', async () => {
    role = 'staff'
    const res = await post('/staff/packages/123456/refresh', 'token')
    expect(res.status).toBe(403)
    const body = (await res.json()) as { ok: boolean; error: { code: string } }
    expect(body.error.code).toBe('FORBIDDEN')
  })

  it('refreshes a package for an admin', async () => {
    const res = await post('/staff/packages/123456/refresh', 'token')
    expect(res.status).toBe(200)
    const body = (await res.json()) as { ok: boolean; data: { guia: string; provider: string } }
    expect(body.ok).toBe(true)
    expect(body.data).toEqual({ guia: '123456', provider: 'everest' })
  })

  it('returns 429 with Retry-After while a guia is on cooldown', async () => {
    const first = await post('/staff/packages/123456/refresh', 'token')
    expect(first.status).toBe(200)
    cooldownHeld = true
    const second = await post('/staff/packages/123456/refresh', 'token')
    expect(second.status).toBe(429)
    expect(second.headers.get('Retry-After')).toBe('250')
    const body = (await second.json()) as {
      ok: boolean
      error: { code: string; details: { retryAfterSeconds: number } }
    }
    expect(body.error.code).toBe('RATE_LIMITED')
    expect(body.error.details.retryAfterSeconds).toBe(250)
  })

  it('returns 404 with reasons and releases the cooldown on a rejection', async () => {
    ingestOutcome = { ok: false, attempts: [{ provider: 'global_connection', ok: false, reason: 'casillero_mismatch' }] }
    const res = await post('/staff/packages/340864/refresh', 'token')
    expect(res.status).toBe(404)
    const body = (await res.json()) as {
      ok: boolean
      error: { code: string; details: { reasons: { provider: string; reason: string }[] } }
    }
    expect(body.error.code).toBe('NOT_FOUND')
    expect(body.error.details.reasons).toEqual([{ provider: 'global_connection', reason: 'casillero_mismatch' }])
    // Deterministic rejection must not burn the 5-minute window.
    expect(cooldownHeld).toBe(false)
    const retry = await post('/staff/packages/340864/refresh', 'token')
    expect(retry.status).toBe(404)
  })

  it('returns 502 and leaves a short backoff when every provider errors', async () => {
    ingestOutcome = { ok: false, attempts: [{ provider: 'global_connection', ok: false, reason: 'provider_error' }] }
    const res = await post('/staff/packages/340864/refresh', 'token')
    expect(res.status).toBe(502)
    const body = (await res.json()) as { error: { code: string; details: { reasons: unknown[] } } }
    expect(body.error.code).toBe('PROVIDER_UNAVAILABLE')
    expect(body.error.details.reasons).toHaveLength(1)
    // Short backoff re-acquired with EX 30 (not the full 300s).
    const setUrls = fetchMock.mock.calls.map((c) => String(c[0])).filter((u) => u.includes('/set/'))
    expect(setUrls.at(-1)).toContain('/EX/30')
    expect(cooldownHeld).toBe(true)
  })
})
