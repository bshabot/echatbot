-- NOT APPLIED. Review, then run in the PLM Supabase project BEFORE deploying the new ups-ship / PLM code.
-- ups_labels is not created by any migration in this repo (it exists live), so everything here is guarded.
-- 1) ups_labels.idempotency_key: ups-ship stores "<key>#<boxNumber>" so a retried create returns the label already bought.
-- 2) dropship_jobs claim columns: a click/runner claims jobs (claim_token) before buying labels or shipping/invoicing.
--    (dropship_jobs.status has a CHECK constraint, so a new 'labeling' status is not used; the claim lives in these columns.)

alter table if exists public.ups_labels add column if not exists idempotency_key text;

-- Only one LIVE label per key. Existing rows have NULL keys, so this cannot be violated by current data.
create unique index if not exists ups_labels_idempotency_live_uidx
  on public.ups_labels (idempotency_key)
  where idempotency_key is not null and voided_at is null;

alter table public.dropship_jobs add column if not exists claim_token text;
alter table public.dropship_jobs add column if not exists claimed_at timestamptz;

-- Optional data check (not run here): any PO with more than one live label already means a past duplicate.
--   select zales_po, count(*) from public.ups_labels where voided_at is null group by 1 having count(*) > 1;
