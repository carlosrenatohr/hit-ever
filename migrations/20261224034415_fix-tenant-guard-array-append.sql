-- Fix packages_tenant_guard: `text[] || 'literal'` is ambiguous on PG17 and
-- resolves to `text[] || text[]`, failing with "malformed array literal" as soon
-- as the scraper sends a NULL for a populated field (e.g. volume_cf). Use
-- array_append() explicitly so the "scrape never erases" guard works on Supabase.

create or replace function public.packages_tenant_guard()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, public, pg_temp
as $$
declare
  v_restored text[] := array[]::text[];
  v_desc     text;
begin
  -- 4a. Freeze de tenant: ninguna escritura mueve un paquete de organización.
  --     Backfill legítimo escapa con set_config('hit.allow_org_move','on',true).
  if new.organization_id is distinct from old.organization_id
     and coalesce(current_setting('hit.allow_org_move', true), 'off') <> 'on' then
    if not exists (
      select 1 from public.audit_logs
      where organization_id = old.organization_id
        and action = 'package.org_move_blocked'
        and entity_id = old.id::text
        and created_at > now() - interval '24 hours'
    ) then
      insert into public.audit_logs (
        organization_id, actor_id, actor_email, actor_type,
        action, entity_type, entity_id, metadata
      ) values (
        old.organization_id, auth.uid(), null, 'system',
        'package.org_move_blocked', 'package', old.id::text,
        jsonb_build_object(
          'attempted_organization_id', new.organization_id,
          'almacen_id', old.almacen_id
        )
      );
    end if;
    new.organization_id := old.organization_id;
  end if;

  -- 4b. "Scrape nunca borra": un NULL entrante no borra un valor existente.
  --     Cubre scraper parcial, re-create en blanco y cualquier escritor futuro.
  --     (manual_status* ya está protegido porque la payload no lo envía.)
  if new.tracking_number is null and old.tracking_number is not null then
    new.tracking_number := old.tracking_number; v_restored := array_append(v_restored, 'tracking_number');
  end if;
  if new.weight_lb is null and old.weight_lb is not null then
    new.weight_lb := old.weight_lb; v_restored := array_append(v_restored, 'weight_lb');
  end if;
  if new.pieces is null and old.pieces is not null then
    new.pieces := old.pieces; v_restored := array_append(v_restored, 'pieces');
  end if;
  if new.volume_cf is null and old.volume_cf is not null then
    new.volume_cf := old.volume_cf; v_restored := array_append(v_restored, 'volume_cf');
  end if;
  if new.dimensions is null and old.dimensions is not null then
    new.dimensions := old.dimensions; v_restored := array_append(v_restored, 'dimensions');
  end if;
  if new.referencia_name is null and old.referencia_name is not null then
    new.referencia_name := old.referencia_name; v_restored := array_append(v_restored, 'referencia_name');
  end if;
  if new.casillero is null and old.casillero is not null then
    new.casillero := old.casillero; v_restored := array_append(v_restored, 'casillero');
  end if;
  if new.description is null and old.description is not null then
    new.description := old.description; v_restored := array_append(v_restored, 'description');
  end if;
  if new.remitente is null and old.remitente is not null then
    new.remitente := old.remitente; v_restored := array_append(v_restored, 'remitente');
  end if;
  if new.declared_value is null and old.declared_value is not null then
    new.declared_value := old.declared_value; v_restored := array_append(v_restored, 'declared_value');
  end if;
  if new.received_at is null and old.received_at is not null then
    new.received_at := old.received_at; v_restored := array_append(v_restored, 'received_at');
  end if;
  if new.origin_office is null and old.origin_office is not null then
    new.origin_office := old.origin_office; v_restored := array_append(v_restored, 'origin_office');
  end if;
  if new.dest_office is null and old.dest_office is not null then
    new.dest_office := old.dest_office; v_restored := array_append(v_restored, 'dest_office');
  end if;

  if cardinality(v_restored) > 0 then
    v_desc := 'manual values preserved (provider sent empty): ' || array_to_string(v_restored, ', ');

    if not exists (
      select 1 from public.audit_logs
      where organization_id = old.organization_id
        and action = 'package.scrape_values_preserved'
        and entity_id = old.id::text
        and created_at > now() - interval '24 hours'
    ) then
      insert into public.audit_logs (
        organization_id, actor_id, actor_email, actor_type,
        action, entity_type, entity_id, metadata
      ) values (
        old.organization_id, auth.uid(), null, 'system',
        'package.scrape_values_preserved', 'package', old.id::text,
        jsonb_build_object(
          'restored', to_jsonb(v_restored),
          'almacen_id', old.almacen_id
        )
      );
    end if;

    if not exists (
      select 1 from public.events
      where package_id = old.id
        and description = v_desc
        and occurred_at > now() - interval '24 hours'
    ) then
      insert into public.events (package_id, occurred_at, office, description, status, source)
      values (old.id, now(), null, v_desc, null, 'system');
    end if;
  end if;

  return new;
end $$;

comment on function public.packages_tenant_guard is
  'Tenant guard: freezes packages.organization_id (escape hatch GUC hit.allow_org_move) and stops NULL updates from erasing existing values ("scrape never erases"); reports to audit_logs + events with a 24h dedup.';
