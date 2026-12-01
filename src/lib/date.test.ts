import { describe, expect, it } from 'vitest'
import { DEFAULT_TIME_ZONE, resolveIssueDate, todayInTimeZone } from './date.js'

describe('todayInTimeZone', () => {
  it('keeps the local calendar day after UTC midnight (UTC−6 evening)', () => {
    // 30-nov 18:30 in Managua = 1-dec 00:30 UTC — the day to persist is 30.
    expect(todayInTimeZone('America/Managua', new Date('2026-12-01T00:30:00Z'))).toBe('2026-11-30')
    expect(todayInTimeZone('America/Managua', new Date('2026-12-01T05:59:59Z'))).toBe('2026-11-30')
    expect(todayInTimeZone('America/Managua', new Date('2026-12-01T06:00:00Z'))).toBe('2026-12-01')
  })

  it('respects another IANA zone, DST included', () => {
    // 23:30 in New York is already the next UTC day in summer and winter.
    expect(todayInTimeZone('America/New_York', new Date('2026-07-01T03:30:00Z'))).toBe('2026-06-30')
    expect(todayInTimeZone('America/New_York', new Date('2026-12-01T02:30:00Z'))).toBe('2026-11-30')
  })

  it('falls back to the default zone for missing or invalid values', () => {
    expect(DEFAULT_TIME_ZONE).toBe('America/Managua')
    expect(todayInTimeZone('Not/AZone', new Date('2026-12-01T00:30:00Z'))).toBe('2026-11-30')
    expect(todayInTimeZone(null, new Date('2026-12-01T00:30:00Z'))).toBe('2026-11-30')
    expect(todayInTimeZone(undefined, new Date('2026-12-01T00:30:00Z'))).toBe('2026-11-30')
  })
})

describe('resolveIssueDate', () => {
  it('prefers an explicit caller date', () => {
    expect(resolveIssueDate('2026-11-15', 'America/Managua', new Date('2026-12-01T00:30:00Z'))).toBe('2026-11-15')
  })

  it('defaults to the agency day, not the UTC day', () => {
    expect(resolveIssueDate(null, 'America/Managua', new Date('2026-12-01T00:30:00Z'))).toBe('2026-11-30')
    expect(resolveIssueDate(undefined, null, new Date('2026-12-01T00:30:00Z'))).toBe('2026-11-30')
  })
})
