import { describe, expect, it } from 'vitest'
import worker from './index.js'

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as never

function call(path: string, maintenance: string, extra: Record<string, unknown> = {}) {
  const env = { MAINTENANCE_MODE: maintenance, ...extra } as never
  return worker.fetch(new Request(`https://worker.test${path}`), env, ctx)
}

describe('maintenance mode', () => {
  it('answers 503 with MAINTENANCE and Retry-After while the flag is on', async () => {
    const res = await call('/track/926791', 'true')
    expect(res.status).toBe(503)
    expect(res.headers.get('retry-after')).toBe('300')
    const body = (await res.json()) as { ok: boolean; error: { code: string } }
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('MAINTENANCE')
  })

  it('blocks the authenticated API too', async () => {
    const res = await call('/api/config/agencies', 'true')
    expect(res.status).toBe(503)
  })

  it('keeps health reachable', async () => {
    const res = await call('/admin/health', 'true')
    const body = (await res.json()) as { ok: boolean; error?: { code: string } }
    expect(body.error?.code).not.toBe('MAINTENANCE')
  })

  it('serves normally when the flag is off (or unset)', async () => {
    expect((await call('/', 'false')).status).toBe(200)
    const res = await worker.fetch(new Request('https://worker.test/'), {} as never, ctx)
    expect(res.status).toBe(200)
  })
})
