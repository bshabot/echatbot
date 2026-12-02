-- Per-person permissions on top of staff_access (20261203000200), enforced in the database for Signet AP.
-- Idempotent. Staff without the 'signet_ap' permission keep everything else but get no Signet AP data.
-- NOTE: people allowed only through the STAFF_ALLOWED_EMAILS / STAFF_ADMIN_EMAILS env vars have no
-- staff_access row, so they do NOT get Signet AP either (add them in Settings > Staff access).

alter table public.staff_access add column if not exists permissions text[] not null default '{}';

-- True when the signed-in user's email has a staff_access row that is an admin or lists permission p.
create or replace function public.has_permission(p text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.staff_access s
    where s.email = lower((select auth.jwt() ->> 'email'))
      and (s.role = 'admin' or p = any (s.permissions))
  )
$$;

-- {"role": "admin"|"staff"|null, "permissions": [...]} for the signed-in user.
create or replace function public.my_access()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(
    (select jsonb_build_object(
              'role', s.role,
              'permissions',
              case when s.role = 'admin'
                   -- keep in sync with PERMISSIONS in src/utils/permissions.js
                   then to_jsonb(array['signet_ap']::text[])
                   else to_jsonb(s.permissions) end)
       from public.staff_access s
      where s.email = lower((select auth.jwt() ->> 'email'))),
    jsonb_build_object('role', null, 'permissions', '[]'::jsonb))
$$;

revoke all on function public.has_permission(text), public.my_access() from public, anon;
grant execute on function public.has_permission(text), public.my_access() to authenticated;

-- Signet AP tables: require the permission. Skipped for any table that does not exist (fresh DBs).
-- signet_pos / signet_pos_latest are deliberately NOT touched (other features read them).
do $$
declare t text;
begin
  -- tables that had a "staff all <table>" ALL policy
  foreach t in array array['invoice_match_notes', 'signet_ap_changes', 'signet_ap_rows',
                           'signet_deduction_log', 'signet_deductions', 'signet_payment_runs'] loop
    if to_regclass('public.' || t) is not null then
      execute format('drop policy if exists %I on public.%I', 'staff all ' || t, t);
      execute format('drop policy if exists %I on public.%I', 'signet_ap all ' || t, t);
      execute format('create policy %I on public.%I for all to authenticated using (public.has_permission(%L)) with check (public.has_permission(%L))',
                     'signet_ap all ' || t, t, 'signet_ap', 'signet_ap');
    end if;
  end loop;
  -- read-only tables
  foreach t in array array['signet_ap_invoices:auth_read_inv', 'signet_ap_payment_items:auth_read_payitem',
                           'signet_ap_payments:auth_read_pay', 'signet_qb_open_invoices:auth_read_qbopen',
                           'signet_qb_transactions:auth_read_qbtx'] loop
    if to_regclass('public.' || split_part(t, ':', 1)) is not null then
      execute format('drop policy if exists %I on public.%I', split_part(t, ':', 2), split_part(t, ':', 1));
      execute format('drop policy if exists %I on public.%I', 'signet_ap read ' || split_part(t, ':', 1), split_part(t, ':', 1));
      execute format('create policy %I on public.%I for select to authenticated using (public.has_permission(%L))',
                     'signet_ap read ' || split_part(t, ':', 1), split_part(t, ':', 1), 'signet_ap');
    end if;
  end loop;
end $$;
