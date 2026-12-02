-- Saved copy of every print packet the PLM builds (Create labels, batch/PO-list/order reprints).
-- One row per packet; reprints can pull the exact bytes that were printed.
create table if not exists public.dropship_packets (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  user_email text,
  action text not null,
  filename text,
  pos text[] not null default '{}',
  trackings text[] not null default '{}',
  pages int,
  expected_pages int,
  pdf_b64 text not null
);
create index if not exists dropship_packets_created_at_idx on public.dropship_packets (created_at desc);
create index if not exists dropship_packets_pos_idx on public.dropship_packets using gin (pos);
alter table public.dropship_packets enable row level security;
create policy "packets insert" on public.dropship_packets for insert to authenticated with check (true);
create policy "packets read" on public.dropship_packets for select to authenticated using (true);
alter table public.dropship_print_log add column if not exists packet_id uuid references public.dropship_packets(id);
