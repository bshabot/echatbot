-- OrderStream login cookie jar used by the orderstream-bridge edge function (rows id=1 and id=2).
-- Holds live session cookies: RLS on with NO policies, so only the service role can read/write.
-- Idempotent: production already has this table, so applying it there is a no-op.
create table if not exists public.dropship_session (
  id int primary key,
  cookies jsonb,
  updated_at timestamptz not null default now(),
  note text
);
alter table public.dropship_session enable row level security;
revoke all on public.dropship_session from anon, authenticated;
