// "Approve and post": preview + explicit confirm for ONE QuickBooks payment (a Signet SAP Payment#).
// Opening this dialog only reads QuickBooks (credit memo lookups) and runs the connector's DRY RUN: validate, show the
// exact qbXML, look for an existing payment with this number. Nothing is created until "Post to QuickBooks" is clicked,
// and that button stays disabled unless the run is not blocked, the totals match and the dry run is clean.
import { useEffect, useMemo, useRef, useState } from "react";
import { PAYMENT_DEFAULTS, buildPaymentPayload, matchRunPayments, paymentDryRunState, planPayment } from "../../utils/signetQbPayment";
import { btnOutline, btnPrimary, money } from "./ui";

const extrasText = (m) => `The QuickBooks payment also applies to ${m.extras.length} invoice${m.extras.length === 1 ? "" : "s"} that are not in this Signet payment: ${m.extras.slice(0, 6).map((x) => x.ref).join(", ")}${m.extras.length > 6 ? ", ..." : ""}.`;

export default function QbPaymentDialog({ run, lines, deductions, qbByNum, linked, enabled, onClose, onLookUp, onLoadPayments, onPreview, onCreate }) {
  const [cmByRef, setCmByRef] = useState(undefined); // undefined = looking up, Map = done, null = lookup failed
  const [lookupError, setLookupError] = useState("");
  const [payments, setPayments] = useState(undefined); // fresh GET /payments: undefined = loading, null = failed, array = done
  const [fields, setFields] = useState({ payment_method: PAYMENT_DEFAULTS.payment_method, deposit_to: PAYMENT_DEFAULTS.deposit_to, memo: "" });
  const [check, setCheck] = useState(null);
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true), seen = useRef(""), timer = useRef(null);
  useEffect(() => () => { alive.current = false; clearTimeout(timer.current); }, []);

  useEffect(() => {
    if (!enabled) { setCmByRef(null); setPayments(null); return; }
    let live = true;
    onLoadPayments().then((r) => { if (live) setPayments(r); }).catch(() => { if (live) setPayments(null); });
    onLookUp(lines, deductions)
      .then((m) => { if (live) setCmByRef(m); })
      .catch((e) => { if (live) { setCmByRef(null); setLookupError(`Couldn't look up the credit memos in QuickBooks: ${e.message}`); } });
    return () => { live = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled]);

  const plan = useMemo(() => {
    if (cmByRef === undefined || payments === undefined) return null;
    const seen = matchRunPayments({ run, lines, qbPayments: payments, linked }); // a fresh read of QuickBooks payments, never a stale list
    return planPayment({ run, lines, deductions, qbByNum, linked, cmByRef, defaults: fields, seen });
  }, [run, lines, deductions, qbByNum, linked, cmByRef, fields, payments]);
  const payload = useMemo(() => (plan?.status === "ready" ? buildPaymentPayload(plan, fields) : null), [plan, fields]);
  const key = payload ? JSON.stringify(payload) : "";

  // Dry run on every change of the request (debounced). Its answer gates the Post button.
  useEffect(() => {
    if (!enabled || !payload || result?.ok) return;
    if (seen.current === key) return;
    seen.current = key;
    setCheck({ key, state: "checking" });
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      let next;
      try {
        const res = await onPreview(payload);
        const st = paymentDryRunState(res, plan);
        next = { key, ...st, xml: res?.request_xml, res };
      } catch (e) {
        next = { key, state: "unchecked", message: `Couldn't reach QuickBooks: ${e.message}` };
      }
      if (alive.current && seen.current === key) setCheck(next);
    }, 450);
  }, [key, payload, enabled, plan, onPreview, result]);

  const ready = enabled && !!payload && !result?.ok && !result?.unknown && check?.key === key && check.state === "clear";
  const post = async () => {
    setBusy(true);
    const r = await onCreate(run, plan, payload);
    if (alive.current) { setResult(r); setBusy(false); }
  };
  const set = (patch) => setFields((s) => ({ ...s, ...patch }));
  const input = "min-h-[32px] w-full rounded border border-gray-300 px-3 text-sm";
  const wholeLine = plan?.applications || [];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Approve and post payment">
      <div className="flex max-h-[90vh] w-full max-w-3xl flex-col rounded-xl bg-white shadow-xl">
        <div className="border-b border-gray-200 px-6 py-4">
          <div className="text-lg font-semibold">Post Signet payment {run.sap_payment_no} to QuickBooks</div>
          <div className="text-sm text-gray-600">One payment in QuickBooks for this whole Signet payment. Nothing is sent until you click Post to QuickBooks.</div>
          {!enabled && <div className="mt-2 rounded bg-amber-50 px-3 py-2 text-sm text-amber-800">The QuickBooks integration is off in Settings, so nothing can be previewed or posted.</div>}
          {lookupError && <div className="mt-2 rounded bg-red-50 px-3 py-2 text-sm text-red-700">{lookupError}</div>}
        </div>

        <div className="flex flex-col gap-4 overflow-y-auto px-6 py-4">
          {!plan && enabled && <div className="text-sm text-gray-600">Checking the chargebacks in QuickBooks...</div>}
          {plan && (
            <>
              <div className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm md:grid-cols-4">
                <div><div className="text-xs text-gray-600">Payment date</div><div className="font-semibold">{plan.payment_date || "?"}</div></div>
                <div><div className="text-xs text-gray-600">Reference (SAP Payment#)</div><div className="font-semibold">{plan.sap_payment_no}</div></div>
                <div className="col-span-2"><div className="text-xs text-gray-600">Customer</div><div className="font-semibold">{PAYMENT_DEFAULTS.customer.replace(/\s+/g, " ")}</div></div>
              </div>

              {plan.blockers.length > 0 && (
                <div className="rounded border border-red-300 bg-red-50 px-4 py-3 text-sm text-red-800" role="alert">
                  <div className="font-semibold">{plan.status === "posted" || plan.status === "in-qb" ? "Already in QuickBooks" : "Can't post this payment yet"}</div>
                  <ul className="mt-1 list-disc pl-5">
                    {plan.blockers.map((b) => (
                      <li key={b.code}>{b.text}{b.items.length > 0 && <span className="block text-sm">{b.items.slice(0, 12).join(", ")}{b.items.length > 12 ? `, and ${b.items.length - 12} more` : ""}</span>}</li>
                    ))}
                  </ul>
                </div>
              )}

              {plan.seen && plan.seen.extras.length > 0 && <div className="text-sm text-gray-600">{extrasText(plan.seen)}</div>}

              {plan.status === "ready" && (
                <>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
                    <label className="text-sm"><span className="mb-1 block text-xs text-gray-600">Deposit to</span>
                      <input value={fields.deposit_to} onChange={(e) => set({ deposit_to: e.target.value })} disabled={busy || !!result?.ok} aria-label="Deposit to" className={input} /></label>
                    <label className="text-sm"><span className="mb-1 block text-xs text-gray-600">Payment method</span>
                      <input value={fields.payment_method} onChange={(e) => set({ payment_method: e.target.value })} disabled={busy || !!result?.ok} aria-label="Payment method" className={input} /></label>
                    <label className="text-sm"><span className="mb-1 block text-xs text-gray-600">Memo</span>
                      <input value={fields.memo} onChange={(e) => set({ memo: e.target.value })} disabled={busy || !!result?.ok} placeholder={payload.memo} aria-label="Memo" className={input} /></label>
                  </div>

                  <div>
                    <div className="mb-1 text-sm font-semibold">Invoices applied ({wholeLine.length})</div>
                    <div className="max-h-48 overflow-y-auto rounded border border-gray-200 text-sm">
                      {wholeLine.map((a) => (
                        <div key={a.invoice_ref} className="flex justify-between border-b border-gray-100 px-3 py-1 last:border-0">
                          <span>{a.invoice_ref}{a.credits.length > 0 && <span className="text-gray-600">{` (less ${a.credits.map((c) => `${c.credit_ref} ${money(c.amount)}`).join(", ")})`}</span>}</span>
                          <span className="tabular-nums">{money(a.amount)}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  <div>
                    <div className="mb-1 text-sm font-semibold">Credit memos applied ({plan.credits.length})</div>
                    {plan.credits.length ? (
                      <div className="rounded border border-gray-200 text-sm">
                        {plan.credits.map((c) => <div key={c.ref} className="flex justify-between border-b border-gray-100 px-3 py-1 last:border-0"><span>{c.ref}</span><span className="tabular-nums">-{money(c.amount)}</span></div>)}
                      </div>
                    ) : <div className="text-sm text-gray-600">None.</div>}
                  </div>

                  <div className="grid grid-cols-[1fr_140px] gap-y-1.5 rounded bg-gray-50 px-4 py-3 text-sm">
                    <span>Invoices</span><span className="text-right tabular-nums">{money(plan.invoiceTotal)}</span>
                    <span>Credit memos</span><span className="text-right tabular-nums">-{money(plan.creditTotal)}</span>
                    {plan.unappliedCash !== 0 && <><span>Repayments and dropship (stay as unapplied cash in QuickBooks)</span><span className="text-right tabular-nums">{money(plan.unappliedCash)}</span></>}
                    <span className="border-t border-gray-200 pt-1.5 font-semibold">Payment amount in QuickBooks</span>
                    <span className="border-t border-gray-200 pt-1.5 text-right font-semibold tabular-nums">{money(plan.cash)}</span>
                    <span>Signet net paid</span><span className="text-right tabular-nums">{money(plan.net_paid)}</span>
                    <span className="font-semibold text-emerald-700">Difference</span><span className="text-right font-semibold tabular-nums text-emerald-700">{money(plan.gap)}</span>
                  </div>

                  {!result && check && (
                    <div className={`text-sm ${check.state === "clear" ? "text-emerald-700" : check.state === "checking" ? "text-gray-600" : "text-red-700"}`}>
                      {check.state === "checking" ? "Checking QuickBooks (dry run)..." : check.message}
                    </div>
                  )}
                  {check?.xml && !result && <details className="text-xs text-gray-600"><summary className="cursor-pointer">Exact request to QuickBooks (dry run)</summary><pre className="mt-1 whitespace-pre-wrap break-all">{check.xml}</pre></details>}
                </>
              )}
            </>
          )}
          {result?.ok && <div className="rounded bg-emerald-50 px-3 py-2 text-sm font-medium text-emerald-800">{`Posted to QB ${result.number}`}{result.saveError ? <span className="mt-1 block font-normal text-red-700">{`It is in QuickBooks, but saving it here failed: ${result.saveError}. Do not post it again.`}</span> : null}</div>}
          {result?.unknown && <div className="rounded bg-amber-50 px-3 py-2 text-sm text-amber-800">{result.message}</div>}
          {result && !result.ok && !result.unknown && <div className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{result.message}</div>}
        </div>

        <div className="flex justify-end gap-3 border-t border-gray-200 px-6 py-4">
          <button onClick={onClose} disabled={busy} className={btnOutline}>{result?.ok ? "Close" : "Cancel"}</button>
          {!result?.ok && (
            <button onClick={post} disabled={!ready || busy} className={`${btnPrimary} disabled:cursor-not-allowed disabled:opacity-40`}>{busy ? "Posting..." : "Post to QuickBooks"}</button>
          )}
        </div>
      </div>
    </div>
  );
}
