// ============================================================================
// Business-calendar dates
// ============================================================================
// Date-only business fields (invoice issue_date, monthly close ranges) are
// calendar days in the agency's timezone, never UTC days. Workers run in UTC,
// so `new Date().toISOString().slice(0, 10)` returns tomorrow's date after
// 18:00 in UTC−6 (Nicaragua) — that is how 30-nov evening invoices got stored
// as 1-dec. Resolve the day here, from the agency's configured zone.

/** Business timezone used when the agency has none configured (Nicaragua). */
export const DEFAULT_TIME_ZONE = 'America/Managua'

/**
 * YYYY-MM-DD calendar day of `now` in `timeZone`. Unknown/invalid IANA values
 * fall back to {@link DEFAULT_TIME_ZONE}; if even that is unavailable (no ICU),
 * the UTC day is the last resort.
 */
export function todayInTimeZone(timeZone: string | null | undefined, now: Date = new Date()): string {
  return (
    calendarDay(now, timeZone) ??
    calendarDay(now, DEFAULT_TIME_ZONE) ??
    now.toISOString().slice(0, 10)
  )
}

/**
 * The issue date to persist: an explicit caller value always wins (the panel
 * lets the user pick a date); otherwise the agency's calendar day, resolved
 * server-side. Never trust the browser's UTC conversion for the default.
 */
export function resolveIssueDate(
  requested: string | null | undefined,
  timeZone: string | null | undefined,
  now: Date = new Date(),
): string {
  return requested ?? todayInTimeZone(timeZone, now)
}

function calendarDay(now: Date, timeZone: string | null | undefined): string | null {
  if (!timeZone) return null
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(now)
    const value = (type: string) => parts.find((p) => p.type === type)?.value
    const year = value('year')
    const month = value('month')
    const day = value('day')
    return year && month && day ? `${year}-${month}-${day}` : null
  } catch {
    // RangeError: not a valid IANA timezone for this runtime.
    return null
  }
}
