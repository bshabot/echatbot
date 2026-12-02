-- NOT APPLIED. Do not run until Brian approves. Run after 20261123000001 (signet_payment_runs).
-- "Approve and post": one QuickBooks ReceivePayment per SAP Payment#. The run is locked once it is in QuickBooks.
--   qb_txn_id   (existing)  the QuickBooks payment TxnID
--   qb_payment_ref          the payment's number in QuickBooks (= the SAP Payment#)
--   qb_payment_amount       the cash amount that went to QuickBooks (invoices - credit memos + unapplied repayments)
--   approved_by / approved_at (existing) who posted it and when
-- status already allows 'posted'. Idempotent.

alter table public.signet_payment_runs add column if not exists qb_payment_ref    text;
alter table public.signet_payment_runs add column if not exists qb_payment_amount numeric(14,2);
create index if not exists signet_payment_runs_qb_payment_ref_idx on public.signet_payment_runs(qb_payment_ref) where qb_payment_ref is not null;
