-- Shared quote links keyed by an unguessable token instead of the quote number.
--
-- BREAKING: customer links already sent (/viewQuote?quote=<quoteNumber>) STOP WORKING for
-- signed-out buyers once the old anon grants below are revoked. Staff open quotes by number
-- (signed in) and are unaffected. Re-copy the link from the app to get a new /viewQuote?share=<token> link.
--
-- Deploy order: apply this migration, then deploy the front-end (the new page calls the *_by_token
-- functions). Between the two steps buyer pages show nothing.

alter table public.quotes add column if not exists share_token uuid default gen_random_uuid();
update public.quotes set share_token = gen_random_uuid() where share_token is null;
alter table public.quotes alter column share_token set not null;
create unique index if not exists quotes_share_token_key on public.quotes (share_token);

create or replace function public.get_shared_quote_by_token(p_token uuid)
returns jsonb language sql stable security definer set search_path = public, pg_temp as $$
  select jsonb_build_object(
    'id', q.id, 'quoteNumber', q."quoteNumber", 'status', q.status, 'tags', q.tags,
    'gold', q.gold, 'silver', q.silver, 'agent', q.agent, 'buyer', q.buyer,
    'lineitems', coalesce((
      select jsonb_agg(jsonb_build_object(
               'lineItemId', li.id, 'salesPrice', li."salesPrice", 'buyerComment', li."BuyerComment",
               'product', jsonb_build_object('styleNumber', s."styleNumber", 'salesWeight', s."salesWeight", 'images', s.images))
             order by li.id)
        from public."lineItems" li
        left join public.sample_with_stones_export s on s.sample_id = li."productId"
       where li."quoteNumber" = q."quoteNumber"), '[]'::jsonb))
  from public.quotes q
  where p_token is not null and q.share_token = p_token
  limit 1
$$;

create or replace function public.set_buyer_comment_by_token(p_token uuid, p_line_item_id bigint, p_comment text)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_token is null or char_length(coalesce(p_comment, '')) > 1000 then
    raise exception 'invalid';
  end if;
  update public."lineItems" li set "BuyerComment" = p_comment
   where li.id = p_line_item_id
     and li."quoteNumber" = (select q."quoteNumber" from public.quotes q where q.share_token = p_token);
end $$;

create or replace function public.mark_quote_viewed_by_token(p_token uuid)
returns void language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if p_token is null then return; end if;
  update public.quotes set status = 'viewed:yellow'
   where share_token = p_token and status = 'Created:grey';
end $$;

revoke all on function public.get_shared_quote_by_token(uuid), public.set_buyer_comment_by_token(uuid, bigint, text), public.mark_quote_viewed_by_token(uuid) from public;
grant execute on function public.get_shared_quote_by_token(uuid), public.set_buyer_comment_by_token(uuid, bigint, text), public.mark_quote_viewed_by_token(uuid) to anon, authenticated;

-- Close the enumerable quoteNumber-keyed versions (sequential numbers let anyone read/overwrite any quote).
revoke all on function public.get_shared_quote(text), public.set_buyer_comment(text, bigint, text), public.mark_quote_viewed(text) from public, anon, authenticated;
