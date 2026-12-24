import type { Context } from 'hono'
import { Res } from './response.js'
import type { IngestAttempt, IngestOutcome } from '../services/ingest.js'

/** Provider/session failures (as opposed to data/ownership rejections). */
export function isTransientIngestFailure(attempts: IngestAttempt[]): boolean {
  if (attempts.length === 0) return true
  return attempts.every((a) => a.reason === 'provider_error' || a.reason === 'no_provider')
}

/**
 * Maps an IngestOutcome to the refresh HTTP contract.
 *  - 200 { guia, provider } on success.
 *  - 404 NOT_FOUND with `details.reasons` when the package was not found in the
 *    active provider(s) or rejected by the ownership/agency routing.
 *  - 502 PROVIDER_UNAVAILABLE with `details.reasons` when every attempt failed
 *    because the provider/session could not be reached (previously disguised as 404).
 */
export function refreshOutcomeResponse(c: Context, guia: string, outcome: IngestOutcome) {
  if (outcome.ok) return Res.ok(c, { guia, provider: outcome.provider })

  const reasons = outcome.attempts.map((a) => ({ provider: a.provider, reason: a.reason ?? 'provider_error' }))
  if (isTransientIngestFailure(outcome.attempts)) {
    return Res.err(
      c,
      'PROVIDER_UNAVAILABLE',
      `Could not reach the provider to refresh ${guia}. Try again in a few minutes.`,
      502,
      { reasons },
    )
  }
  return Res.err(
    c,
    'NOT_FOUND',
    `Could not refresh ${guia}: not found in the provider or rejected by the ownership filter.`,
    404,
    { reasons },
  )
}
