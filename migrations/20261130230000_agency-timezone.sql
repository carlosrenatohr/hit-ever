-- ─── Business timezone per agency ───────────────────────────────────────────
-- Invoice issue dates are business-calendar days, not UTC instants. The Worker
-- runs in UTC, so deriving "today" with `new Date().toISOString()` stored the
-- next day for every invoice created after 18:00 in UTC−6 (Nicaragua) — the
-- 30-nov evening invoices appeared dated 1-dec.
--
-- The value is an IANA zone (e.g. America/Managua) validated by the Worker; an
-- unknown value falls back to the default. Existing and future agencies start
-- on the default because every current tenant operates in Nicaragua.
alter table agencies
  add column if not exists timezone text not null default 'America/Managua';
