import { useMemo, useState } from "react";
import usePersistedState from "../Hooks/usePersistedState";
import useSignetAp, { QB_DAYS, QB_PULL_DAYS, localToday } from "../components/SignetAp/useSignetAp";
import PaymentsTab from "../components/SignetAp/PaymentsTab";
import ChargebacksTab from "../components/SignetAp/ChargebacksTab";
import IssuesTab, { issueRowCounts } from "../components/SignetAp/IssuesTab";
import OverviewTab from "../components/SignetAp/OverviewTab";
import CompareTab from "../components/SignetAp/CompareTab";
import { AutoPostBar, AutoPostConfirm, AutoPostSummary } from "../components/SignetAp/AutoPost";
import { qbWindowStart, buildInvoiceIssues, buildMissingFromSignet, buildUpcoming, derivePaymentRuns, lastUpdated, linkedRefsFrom, splitIssues, countsOnTab } from "../utils/signetAp";
import { isInQb, updatedText } from "../utils/signetApView";

// Signet Invoice Match (route /invoice-match): Payments | Chargebacks | Invoice issues, laid out to Brian's mockups.
// Logic: utils/signetAp.js + utils/signetApView.js (pure, tested). Data + writes: components/SignetAp/useSignetAp.js.
// Nothing here writes to QuickBooks: "Post to QB" / "Add to QB" are switched off in this build.
// The old comparison report is still available behind the "Compare report" link.
const TABS = ["overview", "payments", "chargebacks", "issues"];

export default function InvoiceMatch() {
  const sa = useSignetAp();
  const [tab, setTab] = usePersistedState("signetap.tab2", "overview", (v) => TABS.includes(v));
  const [compare, setCompare] = useState(false);
  const today = localToday();
  const qbFrom = qbWindowStart(today, QB_PULL_DAYS);
  const missingFrom = qbWindowStart(today, QB_DAYS); // "Signet doesn't have it" only looks at recent QB invoices
  const { rows, notes, qb, qbBalances } = sa;

  const runs = useMemo(() => {
    const st = new Map(sa.runs.map((r) => [r.sap_payment_no, r]));
    return derivePaymentRuns(rows).map((r) => { const x = st.get(r.sap_payment_no); return { ...r, status: x?.status || "new", approved_by: x?.approved_by, approved_at: x?.approved_at, qb_txn_id: x?.qb_txn_id, qb_payment_ref: x?.qb_payment_ref, qb_payment_amount: x?.qb_payment_amount }; });
  }, [rows, sa.runs]);
  const linked = useMemo(() => linkedRefsFrom(notes), [notes]);
  const issues = useMemo(() => buildInvoiceIssues({ signet: rows, qb: qb.invoices, today, qbFrom, missingFrom, linked, qbBalances, qbOther: qb.ecom || undefined }), [rows, qb.invoices, qb.ecom, today, qbFrom, missingFrom, linked, qbBalances]);
  const openIssues = useMemo(() => issueRowCounts(issues.filter(countsOnTab), notes).open, [issues, notes]);
  const newGroups = useMemo(() => sa.deductions.filter((d) => d.status === "new" && !isInQb(d)).length, [sa.deductions]);
  const upcoming = useMemo(() => buildUpcoming(rows, { today }), [rows, today]);
  const missing = useMemo(() => (qb.invoices ? buildMissingFromSignet({ qb: qb.invoices, signet: rows, today, linked, from: missingFrom }) : null), [qb.invoices, rows, today, linked, missingFrom]);
  const rowsByVim = useMemo(() => new Map(rows.map((r) => [r.vim_invoice, r])), [rows]);
  const upd = useMemo(() => lastUpdated(rows), [rows]);

  const goTo = (id, cbSub) => {
    if (cbSub) localStorage.setItem("plm.signetap.cb.sub", JSON.stringify(cbSub)); // the Chargebacks tab reads it when it opens
    setTab(id);
  };
  const onFile = (e) => {
    const f = e.target.files?.[0];
    if (f) sa.upload(f).finally(() => { e.target.value = ""; });
  };
  const tabs = [["overview", "Overview"], ["payments", "Payments"], ["chargebacks", `Chargebacks · ${newGroups}`], ["issues", `Invoice issues · ${openIssues}`]];
  const link = "min-h-[32px] px-2 text-sm text-gray-600 underline hover:text-gray-900 disabled:opacity-50";

  return (
    <div className="space-y-6 text-gray-900">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-2xl font-semibold text-gray-900">Signet Invoice Match</h1>
          <p className="mt-1 text-sm text-gray-500">Match Signet payments and chargebacks against QuickBooks.</p>
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <span className={`mr-2 text-sm ${upd.stale ? "font-semibold text-red-600" : "text-gray-600"}`}>Signet data updated {updatedText(upd.at)}</span>
          <label className={`flex cursor-pointer items-center ${link} ${sa.busy ? "pointer-events-none opacity-50" : ""}`}>
            {sa.busy === "upload" ? "Saving…" : "Upload export"}
            <input type="file" accept=".xlsx,.xls" className="hidden" onChange={onFile} />
          </label>
          {qb.pulledAt && <span className={`mr-2 text-sm ${qb.status === "error" ? "font-semibold text-amber-700" : "text-gray-600"}`}>QuickBooks as of {updatedText(qb.pulledAt)}</span>}
          <button onClick={sa.fetchQb} disabled={qb.status === "loading"} className={link} title={`Pulls QuickBooks invoices back to the start of the Signet data (office network)`}>
            {qb.status === "loading" ? "Pulling QB…" : qb.status === "ok" ? "Refresh QB" : qb.status === "error" ? "QB not reachable, retry" : qb.status === "off" ? "QB is off (Settings)" : "Load QB"}
          </button>
          <button onClick={() => setCompare(!compare)} className={link}>{compare ? "Back to Payments" : "Compare report"}</button>
        </div>
      </div>

      <AutoPostBar ap={sa.autoPost} qbEnabled={sa.qbEnabled} />
      <AutoPostSummary ap={sa.autoPost} />
      <AutoPostConfirm ap={sa.autoPost} />

      {compare ? (
        <CompareTab savedRows={rows} notes={notes} saveNote={sa.saveNoteRow} setNoteStatus={sa.setNoteStatus} />
      ) : (
        <>
          <div className="flex gap-6 border-b border-gray-200">
            {tabs.map(([id, label]) => (
              <button key={id} onClick={() => setTab(id)} className={`-mb-px min-h-[32px] pb-2 text-sm ${tab === id ? "border-b-2 border-chabot-gold font-medium text-gray-900" : "text-gray-600 hover:text-gray-900"}`}>{label}</button>
            ))}
          </div>
          {!sa.loaded && <div className="p-6 text-center text-gray-400">Loading…</div>}
          {sa.loaded && !rows.length && <div className="rounded-lg border border-gray-200 bg-white p-6 text-center text-gray-500 shadow-sm">No Signet data saved yet. Use &quot;Upload export&quot; (top right) with the Signet .xlsx.</div>}
          {sa.loaded && rows.length > 0 && (
            <>
              {tab === "overview" && <OverviewTab rows={rows} deductions={sa.deductions} qb={qb} upcoming={upcoming} missing={missing} issues={splitIssues(issues, notes).open} uploadedAt={upd.at} goTo={goTo} />}
              {tab === "payments" && <PaymentsTab rows={rows} runs={runs} deductions={sa.deductions} qb={qb} qbFrom={qbFrom} linked={linked} upcoming={upcoming} missing={missing} today={today} qbEnabled={sa.qbEnabled} paymentPost={{ loadPayments: sa.loadQbPayments, lookUp: sa.lookUpCreditMemos, preview: sa.previewPayment, create: sa.createPaymentInQb }} />}
              {tab === "chargebacks" && <ChargebacksTab deductions={sa.deductions} rowsByVim={rowsByVim} onDispute={sa.disputeDeductions} onUndispute={sa.undisputeDeductions} onNote={sa.saveDeductionNote} onMarkDone={sa.markDone} onRepaid={sa.markRepaid} onReason={sa.setReason} onConfidence={sa.setConfidence} qbEnabled={sa.qbEnabled} onQbPreview={sa.previewQb} onQbCreate={sa.createInQb} memoEdit={{ load: sa.loadCmForMemo, preview: sa.previewMemoEdit, update: sa.updateMemoInQb }} />}
              {tab === "issues" && <IssuesTab issues={issues} notes={notes} qb={qb} onSave={sa.saveNoteRow} />}
            </>
          )}
        </>
      )}
    </div>
  );
}
