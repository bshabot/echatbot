import { useMemo, useState } from "react";
import usePersistedState from "../../Hooks/usePersistedState";
import { ISSUE_LABEL, splitIssues } from "../../utils/signetAp";
import { fmtMd, groupIssues } from "../../utils/signetApView";
import { MemoBox, PostButton, SearchBox, SubTabs, btnDanger, btnOutline, headCls, money, rowCls, textMatches } from "./ui";

const SUBS = ["open", "disputed", "done"];
const GRID = "grid grid-cols-[170px_170px_70px_110px_110px_110px_minmax(0,1fr)_240px] gap-3.5";
const MUTED = "text-gray-600";

function detailLine(r) {
  const po = r.po ? `PO ${r.po}` : "No PO";
  if (r.type === "paid_short") return { text: r.count > 1 ? `${r.refText} · paid ${fmtMd(r.payDate)}` : `${po} · paid ${fmtMd(r.payDate)}` };
  if (r.type === "adjustment") return { text: `to invoice ${r.base}${r.po ? ` · PO ${r.po}` : ""}${r.baseSignetAmount != null ? ` · Signet paid ${money(r.baseSignetAmount)}` : ""}`, hot: r.verdict === "over" || r.verdict === "no_balance" };
  if (r.type === "missing") return { text: `${po} · ${r.days} days`, hot: r.days >= 14 };
  if (r.type === "amount_diff") return { text: `${po} · due ${fmtMd(r.due)}` };
  if (r.type === "past_due") return { text: `${po} · due ${fmtMd(r.due)} · ${r.days} days past`, hot: r.days >= 14 };
  return { text: `${r.refText}${r.due ? ` · due ${fmtMd(r.due)}` : ""}` };
}

// What to do with an ADJ line, from its QB open balance. QB shows "QuickBooks" = open balance, "Difference" = what is left after it.
const ADJ_TEXT = (r) => ({
  pending: "Looking up the QuickBooks balance…",
  clear: `Apply ${money(r.signetAmount)} to ${r.base} in QuickBooks. It clears the invoice.`,
  partial: `Apply ${money(r.signetAmount)} to ${r.base}. ${money(r.diff)} stays open.`,
  over: `More than the ${money(r.qbAmount)} open on ${r.base}. Check why QB differs from what Signet paid.`,
  no_balance: `${r.base} has nothing open in QuickBooks (or is not entered yet). Check where this ${money(r.signetAmount)} goes.`,
}[r.verdict] || "");

function Row({ r, notes, onSave, sub }) {
  const [matching, setMatching] = useState(false);
  const [nums, setNums] = useState({});
  const memo = r.items.map((i) => notes[i.key]?.note || notes[`invoice:${i.ref}`]?.note).find(Boolean) || ""; // old Compare memo until one is saved here
  const saveAll = (patch) => r.items.forEach((i) => onSave(i.key, patch));
  const d = detailLine(r);
  const title = r.count > 1 ? (r.type === "paid_short" ? `${r.count} invoices` : `${r.count} Signet lines`) : r.items[0].ref;
  const action = () => {
    if (r.type === "paid_short") {
      if (sub === "done") return null;
      return (<><PostButton>Add to QB</PostButton>{sub === "open" && <button onClick={() => saveAll({ issue_status: "disputed" })} className={btnDanger}>Dispute</button>}</>);
    }
    if (r.type === "not_in_qb") return sub === "done" ? null : <button onClick={() => setMatching(!matching)} className={btnOutline}>Mark matched</button>;
    if (r.type === "adjustment") return <span className={`text-right text-sm ${r.verdict === "over" || r.verdict === "no_balance" ? "font-semibold text-red-700" : MUTED}`}>{ADJ_TEXT(r)}</span>;
    const t = r.type === "missing" ? "Clears when Signet shows it" : r.type === "amount_diff" ? (r.paid ? "Paid. Take it up with Signet." : "Not paid yet. Fix it before they pay.") : "Clears when paid";
    return <span className={`text-right text-sm ${MUTED}`}>{t}</span>;
  };
  const doMatch = () => {
    r.items.forEach((i) => { const n = (nums[i.key] || "").trim(); if (n) onSave(i.key, { linked_ref: n, issue_status: "done" }); });
    setMatching(false);
  };
  return (
    <div className={rowCls}>
      <div className={`${GRID} items-center py-2.5 text-sm`}>
        <span className="font-medium">{ISSUE_LABEL[r.type]}</span>
        <span className="flex flex-col gap-0.5"><span>{title}</span><span className={`text-xs ${d.hot ? "font-semibold text-red-700" : MUTED}`}>{d.text}</span></span>
        <span className={MUTED} title="Signet posting date">{fmtMd(r.posted) || "-"}</span>
        <span className={`text-right tabular-nums ${r.type === "not_in_qb" || (r.type === "adjustment" && r.qbAmount == null) ? MUTED : ""}`} title={r.type === "adjustment" ? "Open balance on the invoice in QuickBooks" : undefined}>{r.type === "not_in_qb" ? "No match" : r.type === "adjustment" && r.qbAmount == null ? "…" : r.qbAmount != null ? money(r.qbAmount) : ""}</span>
        <span className={`text-right tabular-nums ${r.type === "missing" ? MUTED : ""}`}>{r.type === "missing" ? "Not there" : r.signetAmount != null ? money(r.signetAmount) : ""}</span>
        <span className="text-right font-semibold tabular-nums text-red-700" title={r.type === "adjustment" ? "Open balance minus this adjustment" : undefined}>{r.diff ? money(r.diff) : ""}</span>
        <MemoBox value={memo} onSave={(v) => saveAll({ note: v })} />
        <span className="flex justify-end gap-2">{action()}</span>
      </div>
      {matching && (
        <div className="mb-3 ml-4 flex flex-col gap-2 rounded bg-gray-50 p-3 text-sm">
          <span className={MUTED}>Type the QuickBooks invoice number each Signet line belongs to.</span>
          {r.items.map((i) => (
            <label key={i.key} className="flex items-center gap-3">
              <span className="w-48">{i.ref} <span className={MUTED}>{money(i.signetAmount)}</span></span>
              <input value={nums[i.key] || ""} onChange={(e) => setNums({ ...nums, [i.key]: e.target.value })} placeholder="QB invoice #" className="min-h-[32px] w-48 rounded border border-gray-300 px-3 text-sm" />
            </label>
          ))}
          <div className="flex gap-2">
            <button onClick={doMatch} disabled={!r.items.some((i) => (nums[i.key] || "").trim())} className={btnOutline}>Save match</button>
            <button onClick={() => setMatching(false)} className={btnOutline}>Cancel</button>
          </div>
        </div>
      )}
    </div>
  );
}

/** One row per issue, per sub-tab. Used for the tab badge too. */
export function issueRowCounts(issues, notes) {
  const s = splitIssues(issues, notes);
  const g = { grouped: false };
  const rows = { open: groupIssues(s.open, g), disputed: groupIssues(s.disputed, g), done: groupIssues(s.done, g) };
  return { rows, open: rows.open.length, disputed: rows.disputed.length, done: rows.done.length };
}

export default function IssuesTab({ issues, notes, qb, onSave }) {
  const [sub, setSub] = usePersistedState("signetap.issues.sub", "open", (v) => SUBS.includes(v));
  const [q, setQ] = useState("");
  const c = issueRowCounts(issues, notes);
  const list = useMemo(() => c.rows[sub].filter((r) => textMatches([ISSUE_LABEL[r.type], r.type, r.refs, r.po, r.posted, r.payDate, r.due, r.qbAmount, r.signetAmount, r.diff, r.items.map((i) => notes[i.key]?.note || notes[`invoice:${i.ref}`]?.note)], q)), [c.rows, sub, q, notes]);
  return (
    <div className="flex flex-col gap-6">
      {qb.status !== "ok" && (
        <div className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          QuickBooks is not loaded{qb.error ? ` (${qb.error})` : ""}, so only Past due can be shown. The other issue types need the QB side.
        </div>
      )}
      <div className="flex flex-wrap items-center gap-3"><SubTabs value={sub} onChange={setSub} items={[{ id: "open", label: "Open", count: c.open }, { id: "disputed", label: "Disputed" }, { id: "done", label: "Done" }]} />
        <SearchBox value={q} onChange={setQ} label="Search invoice issues" placeholder="Search invoice, PO, issue, memo, amount, date…" />
      </div>
      <div className="overflow-x-auto">
        <div className="min-w-[1170px]">
          <div className={`${GRID} ${headCls}`}><span>Issue</span><span>Invoice</span><span>Posted</span><span className="text-right">QuickBooks</span><span className="text-right">Signet</span><span className="text-right">Difference</span><span>Memo</span><span /></div>
          {list.map((r) => <Row key={r.id} r={r} notes={notes} onSave={onSave} sub={sub} />)}
          {!list.length && <div className="py-8 text-center text-gray-400">{q.trim() ? "No issues match this search." : "Nothing here."}</div>}
        </div>
      </div>
    </div>
  );
}
