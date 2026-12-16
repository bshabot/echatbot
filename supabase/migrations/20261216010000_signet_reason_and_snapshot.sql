-- Chargeback reason + how sure (set by a person; uploads never write them), and the rest of the saved QuickBooks copy. Idempotent.
alter table public.signet_deductions add column if not exists reason          text;
alter table public.signet_deductions add column if not exists reason_by       text;
alter table public.signet_deductions add column if not exists reason_at       timestamptz;
alter table public.signet_deductions add column if not exists memo_confidence text;
alter table public.signet_deductions drop constraint if exists signet_deductions_reason_chk;
alter table public.signet_deductions add constraint signet_deductions_reason_chk check (reason is null or reason in
  ('late_fee','return_reject','price_variance','freight_fee','pac','ticket_error','assay','ecom_return','other','not_known'));
alter table public.signet_deductions drop constraint if exists signet_deductions_confidence_chk;
alter table public.signet_deductions add constraint signet_deductions_confidence_chk check (memo_confidence is null or memo_confidence in ('proven','likely','guess'));
alter table public.signet_qb_snapshot add column if not exists payments jsonb;
alter table public.signet_qb_snapshot add column if not exists balances jsonb;
