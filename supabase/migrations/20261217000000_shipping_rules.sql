-- NOT APPLIED. Run in the PLM Supabase project BEFORE deploying the new ups-ship.
-- Dated service upgrades (Signet holiday schedules). ups-ship reads the active US rule for today
-- (America/New_York) and upgrades zales_customer labels to at least that service. Rules expire on end_date.
create table if not exists public.shipping_rules (
  id bigint generated always as identity primary key,
  label text not null default '',            -- e.g. "Christmas 2026"
  country text not null default 'US' check (country = 'US'),
  start_date date not null,
  end_date date not null check (end_date >= start_date),
  service text not null,                     -- UPS code: 02 2nd Day, 13 NDA Saver, 01 NDA
  fallback_service text,                     -- used by hand if the main one is unavailable
  active boolean not null default true,
  note text,
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
create index if not exists shipping_rules_dates_idx on public.shipping_rules (country, start_date, end_date) where active;

alter table public.shipping_rules enable row level security;
drop policy if exists "shipping_rules read" on public.shipping_rules;
create policy "shipping_rules read" on public.shipping_rules for select to authenticated using (true);
drop policy if exists "shipping_rules admin write" on public.shipping_rules;
create policy "shipping_rules admin write" on public.shipping_rules for all to authenticated
  using (public.is_admin()) with check (public.is_admin());
