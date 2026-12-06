-- Branding storage policies (Supabase).
--
-- The panel uploads agency logos with the signed-in user's JWT, so
-- `storage.objects` needs explicit policies: the bucket is public for READS
-- (`/storage/v1/object/public/...`), but writes are RLS-gated.
--
-- Applied to the staging project on 2026-12-06 and verified:
--   * staff (role admin|billing, active) upload → 200
--   * anonymous upload → 403 "new row violates row-level security policy"
--   * public URL read → 200
--
-- This file is Supabase-specific (it touches the `storage` schema, which the
-- InsForge migrations do not own) and is applied with psql over the Session
-- Pooler or the Supabase SQL editor — not with the InsForge CLI.

-- Reads of the bucket through the authenticated API (the panel only renders the
-- public URL, but `list()`/head calls would otherwise be denied).
drop policy if exists "branding_staff_read" on storage.objects;
create policy "branding_staff_read" on storage.objects
  for select to authenticated
  using (bucket_id = 'branding');

-- Only staff who can write config (admin/billing) may add or replace a logo.
drop policy if exists "branding_staff_insert" on storage.objects;
create policy "branding_staff_insert" on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'branding'
    and exists (
      select 1 from public.app_users u
      where u.id = (select auth.uid()) and u.active and u.role in ('admin', 'billing')
    )
  );

-- Re-upload uses `upsert: true`, which needs UPDATE as well as INSERT.
drop policy if exists "branding_staff_update" on storage.objects;
create policy "branding_staff_update" on storage.objects
  for update to authenticated
  using (bucket_id = 'branding')
  with check (
    bucket_id = 'branding'
    and exists (
      select 1 from public.app_users u
      where u.id = (select auth.uid()) and u.active and u.role in ('admin', 'billing')
    )
  );

drop policy if exists "branding_staff_delete" on storage.objects;
create policy "branding_staff_delete" on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'branding'
    and exists (
      select 1 from public.app_users u
      where u.id = (select auth.uid()) and u.active and u.role in ('admin', 'billing')
    )
  );
