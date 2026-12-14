-- Admin-only: put failed OrderStream invoices back in the QB posting queue
-- (e.g. QuickBooks was closed). 'needs_review' is left alone on purpose -
-- those may already be in QB and need a human check first.
create or replace function public.qb_retry_failed_invoices()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare n int;
begin
  if not public.is_admin() then
    raise exception 'Admins only';
  end if;
  update public.qb_invoice_posts
     set status = 'queued', last_error = null, updated_at = now()
   where status = 'failed';
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.qb_retry_failed_invoices() from public, anon;
grant execute on function public.qb_retry_failed_invoices() to authenticated;
