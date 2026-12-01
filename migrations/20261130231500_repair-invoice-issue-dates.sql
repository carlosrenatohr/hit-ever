-- ─── Repair: invoice issue dates derived from the UTC day ────────────────────
-- The panel-created invoices below were stored one day ahead because the default
-- issue date used `new Date().toISOString()` (UTC) instead of the agency's
-- calendar day: after 18:00 America/Managua (UTC−6), UTC "today" is tomorrow.
--
-- Signature: panel-created (source is null), issue_date exactly one day after the
-- local creation day, created in the 18:00–23:59 local window, without crossing a
-- year boundary (a cross-year match would need a numbering review first).
--
-- Excluded: suite #1 (created 21:17 local on 16-nov, so it fits the signature) until
-- someone confirms the 17-nov date was not chosen deliberately during the pilot.
-- Also excluded by the 18:00 filter: suite #10 (created 13:18 local) — a next-day
-- issue date at midday is not this bug. VOID/archived rows are included: the issue
-- date is wrong regardless of status and the shared receipt reads it.
--
-- Verified in prod (read-only) before merge: 69 rows — original-express 58,
-- hit 6, solo-guegue 2, suite 3 (#7, #8, #16).
--
-- Live prod application: statement by statement (see docs/billing-invoice-integrity.md,
-- "Limitación conocida — cadena de migraciones").
update invoices i
set issue_date = (i.created_at at time zone a.timezone)::date,
    updated_at = now()
from agencies a
where a.slug = i.organization_id
  and i.source is null
  and i.issue_date is not null
  and i.issue_date = ((i.created_at at time zone a.timezone)::date + 1)
  and (i.created_at at time zone a.timezone)::time >= time '18:00'
  and date_trunc('year', i.issue_date) = date_trunc('year', (i.created_at at time zone a.timezone)::date)
  and not (i.organization_id = 'suite' and i.invoice_number = 1);
