-- Last good QuickBooks pull for the Signet AP page, so it opens from a saved copy. One row. Idempotent.
create table if not exists public.signet_qb_snapshot (
  id        int primary key default 1 check (id = 1),
  invoices  jsonb not null default '[]'::jsonb,
  ecom      jsonb not null default '[]'::jsonb,
  pulled_at timestamptz not null,
  pulled_by text
);
alter table public.signet_qb_snapshot enable row level security;
revoke all on public.signet_qb_snapshot from anon;
grant select, insert, update on public.signet_qb_snapshot to authenticated;
drop policy if exists "signet_ap all signet_qb_snapshot" on public.signet_qb_snapshot;
create policy "signet_ap all signet_qb_snapshot" on public.signet_qb_snapshot for all to authenticated
  using (public.has_permission('signet_ap')) with check (public.has_permission('signet_ap'));
