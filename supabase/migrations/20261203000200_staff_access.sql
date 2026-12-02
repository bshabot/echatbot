-- Who may use the staff-only server functions (Netlify functions and the ups-ship / orderstream-bridge
-- edge functions). Managed from Settings > Staff access through the staff-admin Netlify function.
-- Service role only: RLS on with NO policies, and anon/authenticated have no grants.
-- Idempotent; no addresses are seeded (bootstrap the first admin with the STAFF_ADMIN_EMAILS env var).
create table if not exists public.staff_access (
  email text primary key check (email = lower(email)),
  role text not null default 'staff' check (role in ('staff', 'admin')),
  note text,
  added_by text,
  created_at timestamptz not null default now()
);
alter table public.staff_access enable row level security;
revoke all on public.staff_access from anon, authenticated;
