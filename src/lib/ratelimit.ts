// ============================================================================
// Fixed-window rate limiter over Upstash Redis (REST).
// Protects /track against abuse/enumeration and avoids IP bans at the provider.
// ============================================================================

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  limit: number
}

export class RateLimiter {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly limit = 30, // requests
    private readonly windowSec = 60, // per minute
  ) {}

  /**
   * Counts the request from `identifier` (typically the IP) in the current window.
   * If the backend fails, it "fails open" (allows) so as not to bring down the service,
   * but logs it.
   */
  async check(identifier: string): Promise<RateLimitResult> {
    const window = Math.floor(this.nowSec() / this.windowSec)
    const key = `rl:track:${identifier}:${window}`

    try {
      const count = await this.incr(key)
      // On the first hit of the window, set the expiration.
      if (count === 1) await this.expire(key, this.windowSec)
      return {
        allowed: count <= this.limit,
        remaining: Math.max(0, this.limit - count),
        limit: this.limit,
      }
    } catch (e) {
      console.error('[ratelimit] backend error, fail-open:', (e as Error).message)
      return { allowed: true, remaining: this.limit, limit: this.limit }
    }
  }

  private nowSec(): number {
    return Math.floor(Date.now() / 1000)
  }

  private async incr(key: string): Promise<number> {
    const res = await fetch(`${this.url}/incr/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}` },
    })
    if (!res.ok) throw new Error(`incr → ${res.status}`)
    const { result } = (await res.json()) as { result: number }
    return result
  }

  private async expire(key: string, seconds: number): Promise<void> {
    await fetch(`${this.url}/expire/${encodeURIComponent(key)}/${seconds}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}` },
    })
  }
}

export interface CooldownResult {
  allowed: boolean
  retryAfterSeconds: number
}

/**
 * Per-resource cooldown (e.g. one re-scrape per guia every N minutes).
 * Uses an atomic SET NX EX on Upstash REST (keyed per identifier) so concurrent
 * requests cannot both acquire the slot. Callers may `release` the slot on a
 * failed attempt or replace it with a short backoff window. Fails open (allows)
 * if the backend errors, so a Redis hiccup never blocks a manual refresh.
 */
export class Cooldown {
  constructor(
    private readonly url: string,
    private readonly token: string,
    private readonly windowSec = 300, // 5 minutes
  ) {}

  /**
   * Atomically acquires the cooldown slot. Returns `allowed: true` when this call
   * created the key (or Redis failed open); otherwise returns the remaining TTL.
   */
  async acquire(identifier: string, windowSec = this.windowSec): Promise<CooldownResult> {
    const key = `cd:${identifier}`
    try {
      const res = await fetch(`${this.url}/set/${encodeURIComponent(key)}/1/NX/EX/${windowSec}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}` },
      })
      if (!res.ok) throw new Error(`set → ${res.status}`)
      const { result } = (await res.json()) as { result: string | null }
      if (result === 'OK') return { allowed: true, retryAfterSeconds: 0 }
      return { allowed: false, retryAfterSeconds: await this.remaining(key, windowSec) }
    } catch (e) {
      console.error('[cooldown] backend error, fail-open:', (e as Error).message)
      return { allowed: true, retryAfterSeconds: 0 }
    }
  }

  /** Releases the cooldown slot (e.g. the refresh failed, so retries are allowed). */
  async release(identifier: string): Promise<void> {
    const key = `cd:${identifier}`
    try {
      const res = await fetch(`${this.url}/del/${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${this.token}` },
      })
      if (!res.ok) throw new Error(`del → ${res.status}`)
    } catch (e) {
      console.error('[cooldown] release error, fail-open:', (e as Error).message)
    }
  }

  private async remaining(key: string, fallback: number): Promise<number> {
    const res = await fetch(`${this.url}/ttl/${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}` },
    })
    if (!res.ok) return fallback
    const { result } = (await res.json()) as { result: number }
    return Math.max(0, result)
  }
}
