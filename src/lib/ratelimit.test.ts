import { afterEach, describe, expect, it, vi } from 'vitest'
import { Cooldown } from './ratelimit.js'

afterEach(() => vi.unstubAllGlobals())

function makeFetch(results: Array<{ result: string | number | null }>) {
  const calls: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      calls.push(url)
      return new Response(JSON.stringify(results.shift() ?? { result: 'OK' }), { status: 200 })
    }),
  )
  return calls
}

describe('Cooldown', () => {
  it('acquires the first slot atomically with SET NX EX', async () => {
    const calls = makeFetch([{ result: 'OK' }])
    const cd = new Cooldown('https://u.upstash.io', 't', 300)
    const r = await cd.acquire('refresh:123')
    expect(r).toEqual({ allowed: true, retryAfterSeconds: 0 })
    expect(calls).toHaveLength(1)
    expect(calls[0]).toContain('/set/cd%3Arefresh%3A123/1/NX/EX/300')
  })

  it('blocks a second call and reports the remaining TTL', async () => {
    const calls = makeFetch([{ result: null }, { result: 250 }])
    const cd = new Cooldown('https://u.upstash.io', 't', 300)
    const r = await cd.acquire('refresh:123')
    expect(r).toEqual({ allowed: false, retryAfterSeconds: 250 })
    expect(calls[1]).toContain('/ttl/cd%3Arefresh%3A123')
  })

  it('supports a shorter failure backoff window', async () => {
    const calls = makeFetch([{ result: 'OK' }])
    const cd = new Cooldown('https://u.upstash.io', 't', 300)
    const r = await cd.acquire('refresh:123', 30)
    expect(r.allowed).toBe(true)
    expect(calls[0]).toContain('/set/cd%3Arefresh%3A123/1/NX/EX/30')
  })

  it('releases a slot with DEL', async () => {
    const calls = makeFetch([{ result: 1 }])
    const cd = new Cooldown('https://u.upstash.io', 't', 300)
    await cd.release('refresh:123')
    expect(calls[0]).toContain('/del/cd%3Arefresh%3A123')
  })

  it('fails open when the backend errors on acquire', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('boom')
      }),
    )
    const cd = new Cooldown('https://u.upstash.io', 't', 300)
    const r = await cd.acquire('refresh:123')
    expect(r).toEqual({ allowed: true, retryAfterSeconds: 0 })
  })

  it('fails open (does not throw) when release errors', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('boom')
      }),
    )
    const cd = new Cooldown('https://u.upstash.io', 't', 300)
    await expect(cd.release('refresh:123')).resolves.toBeUndefined()
  })
})
