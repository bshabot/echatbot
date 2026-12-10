-- Settings are one global row. Everyone signed in can READ (the app needs dropdowns, QB URL, etc.).
-- Only staff_access admins can WRITE. Staff see changes live (realtime); no-access users can't open the page.
-- Idempotent.

create or replace function public.is_admin()
returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1 from public.staff_access s
    where s.email = lower((select auth.jwt() ->> 'email')) and s.role = 'admin'
  )
$$;
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated;

drop policy if exists "authenticated full access" on public.settings;
drop policy if exists "settings read" on public.settings;
drop policy if exists "settings admin write" on public.settings;
create policy "settings read" on public.settings for select to authenticated using (true);
create policy "settings admin write" on public.settings for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

-- SSP token refresh runs from whoever's browser hits the expiry, and the old refresh token is
-- single-use, so any signed-in user must be able to persist the new one. Only the three token
-- keys are merged; nothing else on the row can be touched through this.
create or replace function public.save_ssp_tokens(fields jsonb)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare clean jsonb; result jsonb;
begin
  if auth.uid() is null then raise exception 'not signed in'; end if;
  select coalesce(jsonb_object_agg(key, value), '{}'::jsonb) into clean
    from jsonb_each(coalesce(fields, '{}'::jsonb))
   where key in ('token', 'refreshToken', 'tokenExpiresAt');
  update public.settings
     set options = jsonb_set(coalesce(options, '{}'::jsonb), '{sspIntegration}',
                             coalesce(options -> 'sspIntegration', '{}'::jsonb) || clean)
   where id = 1
  returning options into result;
  return result;
end $$;
revoke all on function public.save_ssp_tokens(jsonb) from public, anon;
grant execute on function public.save_ssp_tokens(jsonb) to authenticated;

-- Push row changes to every open browser.
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'settings') then
    alter publication supabase_realtime add table public.settings;
  end if;
end $$;
