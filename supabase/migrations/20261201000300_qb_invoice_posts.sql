-- QuickBooks posting queue for OrderStream invoices; read through the qb_invoice_status view
-- (20261124010000). Written by the QB connector with the service key.
-- Idempotent: production already has this table, so applying it there is a no-op.
create table if not exists public.qb_invoice_posts (
  invoice_number text primary key,
  status text not null default 'queued',
  last_error text,
  attempts int not null default 0,
  posted_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists qb_invoice_posts_status_idx on public.qb_invoice_posts (status);
alter table public.qb_invoice_posts enable row level security;
revoke all on public.qb_invoice_posts from anon, authenticated;
