import { Fragment, useMemo, useState } from "react";
import usePersistedState from "../../Hooks/usePersistedState";
import { sum, DEDUCTION_LABEL } from "../../utils/signetAp";
import { closedInfo, disputedSubtitle, filterDeductions, fmtMd, fmtMdy, forText, isInQb, isRepaid, lineItemRows, markDoneConfirm, pruneSelection, qbLineInfo, repaymentLine, repaymentsComing, repaymentsSubtitle, selectionState, toggleItems } from "../../utils/signetApView";
import { repaymentEligibility } from "../../utils/signetQbPost";
import { CONFIDENCE, REASONS, reasonOf, totalsByReason } from "../../utils/signetReason";
import QbPostDialog from "./QbPostDialog";
import QbMemoDialog from "./QbMemoDialog";
import { Chip, MemoBox, SearchBox, SubTabs, btnDanger, btnOutline, btnPrimary, cardCls, headCls, money, rowCls } from "./ui";

// Flow: Not in QB (status new, no credit memo) -> Unknown (in QB, still not closed) -> Done once fixed (Mark done).
// Disputed is separate. Repaid is its own tab, set only by the Repaid button.
const SUBS = ["new", "unknown", "disputed", "done", "repaid"];
const DONE_LABEL = { repaid: "Closed · repaid", added_to_qb: "Closed · added to QB", history: "Closed · old, repaid", manual: "Closed · marked done" };
const doneLabel = (d) => DONE_LABEL[d.done_reason || "manual"] || d.done_reason; // done_reason is empty when a person marked it done
const paidBack = (d, rowsByVim) => rowsByVim.get(d.repayment_vim_invoice)?.status === "PAID";
const comingOf = (d, rowsByVim) => d.status !== "done" && !!d.repayment_vim_invoice && !paidBack(d, rowsByVim);
const gridOf = (sel) => (sel ? "grid grid-cols-[28px_240px_110px_80px_minmax(220px,1fr)_250px] gap-4" : "grid grid-cols-[240px_110px_80px_minmax(220px,1fr)_250px] gap-4");
const Check = ({ state, onChange, label }) => <input type="checkbox" aria-label={label} checked={state === "all"} ref={(el) => { if (el) el.indeterminate = state === "some"; }} onChange={onChange} className="h-4 w-4" />;
const stop = (e) => e.stopPropagation();
const OFF_TIP = "Turn on the QuickBooks integration in Settings first";

function Detail({ d, rowsByVim, dedByVim, qbEnabled, onRepay, onDispute, onUndispute, onEditMemo }) {
  const row = rowsByVim.get(d.vim_invoice), rp = d.repayment_vim_invoice ? rowsByVim.get(d.repayment_vim_invoice) : null;
  const inv = d.linked_invoice ? [...rowsByVim.values()].find((r) => r.vendor_invoice === d.linked_invoice && r.type !== "CREDIT") : null;
  const before = d.charged_before_of ? dedByVim.get(d.charged_before_of) : null;
  const Item = ({ k, children }) => <div><div className="text-xs text-gray-600">{k}</div><div>{children || "-"}</div></div>;
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-2 rounded bg-gray-50 px-4 py-3 text-sm md:grid-cols-4">
      <Item k="Reference">{d.reference}</Item>
      <Item k="Type">{DEDUCTION_LABEL[d.type]}</Item>
      <Item k="For">{forText(d)}</Item>
      <Item k="PO / line / SKU">{[d.po_number, d.line, d.sku].filter(Boolean).join(" / ")}</Item>
      <Item k="Amount deducted">{money(d.amount)}</Item>
      <Item k="Posted">{row?.posting_date}</Item>
      <Item k="Payment run">{row?.sap_payment_no ? `${row.sap_payment_no} on ${row.payment_date}` : row?.status === "APPROVED" ? "not netted yet (approved)" : ""}</Item>
      <Item k="First seen">{d.first_seen_at?.slice(0, 10)}</Item>
      <Item k="Related invoice">{inv ? `${inv.vendor_invoice}: Signet ${money(inv.amount)}` : d.linked_invoice}</Item>
      <Item k="Repayment">{rp ? <>{rp.vendor_invoice}<br />{money(rp.amount)} · {rp.status === "PAID" ? `paid ${fmtMdy(rp.payment_date) || "(date missing)"}` : `${rp.status || "pending"}, due ${fmtMdy(rp.net_due_date) || "?"}`}</> : d.repayment_vim_invoice ? "RP line not in saved data" : ""}</Item>
      <Item k="Charged before">{before ? `${before.reference} (${money(before.amount)})` : d.charged_before_of}</Item>
      <Item k="Status">{d.status}{d.status === "done" ? ` (${doneLabel(d)})` : ""}{d.status !== "new" && <><br />{d.status === "done" ? <button onClick={() => onDispute([d])} className={`${btnDanger} !min-h-[28px] !px-3`} title="We are contesting this back to Signet">Dispute</button> : <button onClick={() => onUndispute([d])} className={`${btnOutline} !min-h-[28px] !px-3`}>Back to New</button>}</>}</Item>
      <Item k="Follow up">{d.follow_up_date}</Item>
      <Item k="QuickBooks credit memo">{d.qb_cm_ref ? <span title={d.qb_posted_at ? `Added ${d.qb_posted_at.slice(0, 10)} by ${d.qb_posted_by || "?"}` : ""}>{d.qb_cm_ref}</span> : ""}{d.qb_cm_ref && <><br /><button disabled={!qbEnabled} title={qbEnabled ? "Change the memo (and description) of this credit memo in QuickBooks" : OFF_TIP} onClick={() => onEditMemo(d)} className={`${btnOutline} !min-h-[28px] !px-3`}>Edit memo in QB</button></>}</Item>
      <Item k="QuickBooks repayment">{d.qb_repayment_ref ? <Chip tone="green">Repayment added to QB {d.qb_repayment_ref}</Chip> : repayBtn(d, rp, qbEnabled, onRepay)}</Item>
    </div>
  );
}

// Explicit trigger: the repayment can be added only once Signet has PAID the RP line (status PAID), and only after the credit memo is in QB.
function repayBtn(d, rp, qbEnabled, onRepay) {
  if (!d.qb_cm_ref && !d.qb_txn_id) return "";
  const el = repaymentEligibility(d, rp);
  const tip = !qbEnabled ? OFF_TIP : el.ok ? "Signet has paid the repayment line. Add it to QuickBooks as an invoice." : el.reason;
  return <span title={tip} className="inline-block"><button disabled={!qbEnabled || !el.ok} onClick={() => onRepay(d, rp)} className={`${btnOutline} !min-h-[28px] !px-3`}>Add repayment to QB</button>{!el.ok && <span className="ml-2 text-xs text-gray-600">{el.reason}</span>}</span>;
}

function Flags({ items, dedByVim, rowsByVim }) {
  const coming = items.filter((d) => comingOf(d, rowsByVim)), paid = items.filter((d) => d.status !== "done" && paidBack(d, rowsByVim)), before = items.filter((d) => d.charged_before_of);
  const due = coming.map((d) => d.repayment_due_date).filter(Boolean).sort()[0];
  return (
    <span className="flex flex-wrap gap-1">
      {coming.length > 0 && <Chip tone="sky" title={`Repayment of ${coming.map((d) => d.reference).join(", ")} coming${due ? ` ${due}` : ""}`}>repayment coming{coming.length > 1 ? ` (${coming.length})` : ""}{due ? ` ${due}` : ""}</Chip>}
      {paid.length > 0 && <Chip tone="green" title="Signet paid the repayment line. Click Repaid to close it.">Signet paid it back{paid.length > 1 ? ` (${paid.length})` : ""}</Chip>}
      {before.length > 0 && <Chip tone="amber" title={`Same PO, line and amount as ${dedByVim.get(before[0].charged_before_of)?.reference || "an earlier charge"}`}>charged before{before.length > 1 ? ` (${before.length})` : ""}</Chip>}
    </span>
  );
}

const selectCls = "min-h-[28px] rounded-lg border border-gray-300 bg-white px-2 text-xs text-gray-900";

// Reason (defaults from the reference until a person picks) and how sure the memo is.
function ReasonRow({ items, onReason, onConfidence }) {
  const same = (get) => (items.every((d) => get(d) === get(items[0])) ? get(items[0]) : "");
  return (
    <span className="mt-1 flex flex-wrap gap-1">
      <select aria-label="Reason" className={selectCls} value={same(reasonOf)} onChange={(e) => e.target.value && onReason(items, e.target.value)}>
        {!same(reasonOf) && <option value="">Mixed</option>}
        {Object.entries(REASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>
      <select aria-label="How sure" className={selectCls} value={same((d) => d.memo_confidence || "")} onChange={(e) => onConfidence(items, e.target.value)}>
        <option value="">How sure?</option>
        {Object.entries(CONFIDENCE).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
      </select>
    </span>
  );
}

function Group({ g, sub, rowsByVim, dedByVim, onDispute, onUndispute, onMarkDone, onRepaid, onReason, onConfidence, onNote, qbEnabled, onAdd, onRepay, onEditMemo, selectable, selected, onToggle }) {
  const [open, setOpen] = useState(false);
  const [det, setDet] = useState(null);
  const single = g.count === 1;
  const latest = g.items.map((d) => rowsByVim.get(d.vim_invoice)?.posting_date).filter(Boolean).sort().pop();
  const memo = g.items.map((d) => d.note).find(Boolean) || "";
  // Closed chip says just "Closed"; why (and the repayment date) is in its tooltip and in the row detail.
  const closed = closedInfo(g.items, (d) => rowsByVim.get(d.repayment_vim_invoice)?.payment_date);
  const qbLine = qbLineInfo(g.items), allInQb = g.items.every(isInQb);
  return (
    <div className={rowCls}>
      <div onClick={() => setOpen(!open)} className={`${gridOf(selectable)} cursor-pointer items-center py-2.5 text-sm hover:bg-gray-50`}>
        {selectable && <span onClick={stop}><Check state={selectionState(selected, g.items)} onChange={() => onToggle(g.items)} label={`Select ${single ? g.items[0].reference : `${g.count} lines`}`} /></span>}
        <span className="flex flex-col items-start gap-1"><span>{g.po || "No PO"}</span><span className="text-xs text-gray-600">{single ? g.items[0].reference : `${g.count} lines`}</span>
          <Flags items={g.items} dedByVim={dedByVim} rowsByVim={rowsByVim} />{repaymentLine(g.items, rowsByVim) && <span className="text-xs text-gray-600">{repaymentLine(g.items, rowsByVim)}</span>}
          {qbLine && <span className="flex items-center gap-1 text-xs text-gray-600" title={qbLine.title}>{qbLine.text}{single && <button disabled={!qbEnabled} onClick={(e) => { stop(e); onEditMemo(g.items[0]); }} aria-label="Edit memo in QB" title="Edit memo in QB" className="px-1 text-sm leading-none disabled:opacity-40">&#9998;</button>}</span>}</span>
        <span className="text-right tabular-nums">{money(g.total)}</span>
        <span className="text-gray-600">{fmtMd(latest)}</span>
        <span onClick={stop}><MemoBox value={memo} onSave={(v) => onNote(g.items, v)} /><ReasonRow items={g.items} onReason={onReason} onConfidence={onConfidence} /></span>
        <span className="flex min-w-0 flex-wrap items-center justify-end gap-2" onClick={stop}>
          {sub !== "repaid" && <button onClick={() => onRepaid(g.items)} className={btnOutline} title="Signet repaid it: move to Repaid">Repaid</button>}
          {sub === "repaid" ? <><Chip tone="green" title={closed.title}>{"✓ "}Repaid</Chip><button onClick={() => onUndispute(g.items)} className={btnOutline} title="Marked by mistake: the chargeback returns to open">Not repaid</button></> : sub === "done" ? <><Chip tone="green" title={closed.title}>{"✓ "}{closed.text}</Chip><button onClick={() => onDispute(g.items)} className={btnDanger} title="We are contesting this back to Signet. It moves to Disputed.">Dispute</button></> : (
            <>
              {!allInQb && <span title={qbEnabled ? "Preview, then create one credit memo per chargeback in QuickBooks" : OFF_TIP} className="inline-block"><button disabled={!qbEnabled} onClick={() => onAdd(g.items)} className={`${btnPrimary} px-4 disabled:cursor-not-allowed disabled:opacity-40`}>Add to QB</button></span>}
              {(sub === "new" || sub === "unknown") && <button onClick={() => onDispute(g.items)} className={btnDanger}>Dispute</button>}
              {sub === "unknown" && <button onClick={() => onMarkDone(g.items)} className={btnOutline} title="Fixed: close it">Mark done</button>}
              {sub === "disputed" && <button onClick={() => onUndispute(g.items)} className={btnOutline} title="Take the dispute back: the chargeback returns to New">Back to New</button>}
            </>
          )}
        </span>
      </div>
      {open && (
        <div className="mb-3 ml-4 flex flex-col gap-1 rounded bg-gray-50 p-2">
          {g.items.map((d) => (
            <Fragment key={d.vim_invoice}>
              {!single && (
                <div onClick={() => setDet(det === d.vim_invoice ? null : d.vim_invoice)} className="grid cursor-pointer grid-cols-[1fr_110px_80px_1fr] gap-4 rounded px-2 py-1.5 text-xs hover:bg-gray-100">
                  <span>{d.reference}</span><span className="text-right tabular-nums">{money(d.amount)}</span>
                  <span className="text-gray-600">{fmtMd(rowsByVim.get(d.vim_invoice)?.posting_date)}</span><Flags items={[d]} dedByVim={dedByVim} rowsByVim={rowsByVim} />
                </div>
              )}
              {(single || det === d.vim_invoice) && <Detail d={d} rowsByVim={rowsByVim} dedByVim={dedByVim} qbEnabled={qbEnabled} onRepay={onRepay} onDispute={onDispute} onUndispute={onUndispute} onEditMemo={onEditMemo} />}
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

export default function ChargebacksTab({ deductions, rowsByVim, onDispute, onUndispute, onNote, onMarkDone, onRepaid, onReason, onConfidence, qbEnabled = false, onQbPreview, onQbCreate, memoEdit }) {
  const [sub, setSub] = usePersistedState("signetap.cb.sub", "new", (v) => SUBS.includes(v));
  const [q, setQ] = useState("");
  const [limit, setLimit] = useState(150);
  const [sel, setSel] = useState(() => new Set()); // selected vim_invoice ids
  const [confirmDone, setConfirmDone] = useState(null); // text of the "not in QuickBooks yet" question
  const [memoDlg, setMemoDlg] = useState(null); // the chargeback whose QuickBooks memo is being edited
  const [dlg, setDlg] = useState(null); // { kind: "cm" | "so", items: [{ d, rp }] }
  const addCm = (items) => setDlg({ kind: "cm", items: items.filter((d) => !d.qb_txn_id && !d.qb_cm_ref).map((d) => ({ d, rp: null })) });
  const addSo = (d, rp) => setDlg({ kind: "so", items: [{ d, rp }] });
  const dedByVim = useMemo(() => new Map(deductions.map((d) => [d.vim_invoice, d])), [deductions]);
  const shown = useMemo(() => filterDeductions(deductions, q), [deductions, q]); // the search filters the lists AND the cards
  const filtered = q.trim() !== "";
  const by = useMemo(() => ({ new: shown.filter((d) => d.status === "new" && !isInQb(d)), unknown: shown.filter((d) => d.status === "new" && isInQb(d)), disputed: shown.filter((d) => d.status === "disputed"), done: shown.filter((d) => d.status === "done" && !isRepaid(d)), repaid: shown.filter(isRepaid) }), [shown]);
  const arrange = useMemo(() => (items) => lineItemRows(items, (d) => rowsByVim.get(d.vim_invoice)?.posting_date), [rowsByVim]);
  const groups = useMemo(() => ({ new: arrange(by.new), unknown: arrange(by.unknown), disputed: arrange(by.disputed) }), [by, arrange]);
  const coming = useMemo(() => repaymentsComing(shown, rowsByVim), [shown, rowsByVim]);
  const list = useMemo(() => {
    return groups[sub] || arrange(by[sub]);
  }, [by, groups, sub, arrange]);
  const selectable = true;
  const open = sub !== "done" && sub !== "repaid";
  const listItems = useMemo(() => list.flatMap((g) => g.items), [list]); // every row in the current (filtered) list
  const selection = useMemo(() => pruneSelection(sel, selectable ? listItems : []), [sel, listItems, selectable]);
  const selected = useMemo(() => deductions.filter((d) => selection.has(d.vim_invoice)), [deductions, selection]);
  const onToggle = (items) => setSel(toggleItems(selection, items));
  const markDone = async () => { setConfirmDone(null); await onMarkDone(selected); setSel(new Set()); };
  const askMarkDone = () => { const c = markDoneConfirm(selected); if (c.needsConfirm) setConfirmDone(c.message); else markDone(); };
  const Card = ({ label, value, sub: s }) => (
    <div className={`${cardCls} flex flex-col gap-1.5 !py-4`}><span className="text-sm text-gray-600">{label}</span><span className="text-2xl font-semibold">{value}</span><span className="text-sm text-gray-600">{s}</span></div>
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-5 gap-4">
        <Card label={`Not in QB${filtered ? " (filtered)" : ""}`} value={money(sum(by.new, (d) => d.amount))} sub={`${groups.new.length} line items`} />
        <Card label={`Unknown${filtered ? " (filtered)" : ""}`} value={money(sum(by.unknown, (d) => d.amount))} sub={`${groups.unknown.length} in QB, not closed`} />
        <Card label={`Disputed${filtered ? " (filtered)" : ""}`} value={money(sum(by.disputed, (d) => d.amount))} sub={disputedSubtitle(by.disputed)} />
        <Card label={`Done${filtered ? " (filtered)" : ""}`} value={money(sum(by.done, (d) => d.amount))} sub={`${arrange(by.done).length} line items`} />
        <Card label={`Repayment coming${filtered ? " (filtered)" : ""}`} value={money(sum(coming, (r) => r.amount))} sub={repaymentsSubtitle(coming)} />
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <SubTabs value={sub} onChange={(v) => { setSub(v); setLimit(150); }} items={[{ id: "new", label: "Not in QB", count: groups.new.length }, { id: "unknown", label: "Unknown", count: groups.unknown.length }, { id: "disputed", label: "Disputed", count: groups.disputed.length }, { id: "done", label: "Done" }, { id: "repaid", label: "Repaid", count: arrange(by.repaid).length }]} />
        <SearchBox value={q} onChange={(v) => { setQ(v); setLimit(150); }} label="Search chargebacks" placeholder="Search reference, PO, type, SKU, memo, amount…" />
      </div>
      {filtered && <div className="-mt-3 text-sm text-gray-600">Filtered by &quot;{q.trim()}&quot;: the totals above and the lists show only matching chargebacks.</div>}
      {selectable && selected.length > 0 && (
        <div className="flex flex-wrap items-center gap-3 rounded border border-gray-300 bg-gray-50 px-4 py-2 text-sm">
          <span className="font-semibold">{selected.length} selected</span>
          <select aria-label="Set reason for selected" className={selectCls} value="" onChange={(e) => e.target.value && onReason(selected, e.target.value)}>
            <option value="">Set reason…</option>
            {Object.entries(REASONS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </select>
          {sub !== "repaid" && <button onClick={async () => { await onRepaid(selected); setSel(new Set()); }} className={btnOutline}>Repaid</button>}
          {sub === "repaid" && <button onClick={async () => { await onUndispute(selected); setSel(new Set()); }} className={btnOutline}>Not repaid</button>}
          {open && <button onClick={askMarkDone} className={btnOutline}>Mark done</button>}
          {(sub === "new" || sub === "unknown") && <button onClick={async () => { await onDispute(selected); setSel(new Set()); }} className={btnDanger}>Dispute</button>}
          {sub === "disputed" && <button onClick={async () => { await onUndispute(selected); setSel(new Set()); }} className={btnOutline}>Back to New</button>}
          {open && (<span title={qbEnabled ? "Preview, then create one credit memo per selected chargeback that is not in QuickBooks yet" : OFF_TIP} className="inline-block">
            <button disabled={!qbEnabled || selected.every(isInQb)} onClick={() => addCm(selected)} className={`${btnPrimary} px-4 disabled:cursor-not-allowed disabled:opacity-40`}>Add to QB</button>
          </span>)}
          <button onClick={() => setSel(new Set())} className="min-h-[32px] text-sm underline">Clear selection</button>
          {confirmDone && (
            <span className="flex flex-wrap items-center gap-2 rounded bg-amber-50 px-3 py-1 text-amber-900">
              {confirmDone}
              <button onClick={markDone} className={`${btnPrimary} !min-h-[28px]`}>Mark done anyway</button>
              <button onClick={() => setConfirmDone(null)} className={`${btnOutline} !min-h-[28px]`}>Cancel</button>
            </span>
          )}
        </div>
      )}
      {listItems.length > 0 && (
        <div className="-mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm text-gray-600">
          {totalsByReason(listItems).map((t) => <span key={t.reason}>{t.label}: <span className="font-semibold text-gray-900">{money(t.total)}</span> ({t.count})</span>)}
        </div>
      )}
      <div className="overflow-x-auto">
        <div className="min-w-[1150px]">
          <div className={`${gridOf(selectable)} ${headCls}`}>{selectable && <Check state={selectionState(selection, listItems)} onChange={() => onToggle(listItems)} label="Select all shown" />}<span>PO</span><span className="text-right">Amount</span><span>Posted</span><span>Memo</span><span /></div>
          {list.slice(0, limit).map((g) => <Group key={`${sub}:${g.items[0].vim_invoice}:${g.count}`} g={g} sub={sub} rowsByVim={rowsByVim} dedByVim={dedByVim} onDispute={onDispute} onUndispute={onUndispute} onMarkDone={onMarkDone} onRepaid={onRepaid} onReason={onReason} onConfidence={onConfidence} onNote={onNote} qbEnabled={qbEnabled} selectable={selectable} selected={selection} onToggle={onToggle} onAdd={addCm} onRepay={(d) => addSo(d, rowsByVim.get(d.repayment_vim_invoice) || null)} onEditMemo={setMemoDlg} />)}
          {!list.length && <div className="py-8 text-center text-gray-400">{filtered ? "No chargebacks match this search." : sub === "new" ? "Nothing waiting for QuickBooks." : sub === "unknown" ? "Nothing unknown." : "Nothing here."}</div>}
          {list.length > limit && <button onClick={() => setLimit(limit + 150)} className="mt-2 min-h-[32px] text-sm text-blue-600 underline">Show more ({list.length - limit} more rows)</button>}
        </div>
      </div>
      {memoDlg && memoEdit && <QbMemoDialog d={memoDlg} enabled={qbEnabled} onClose={() => setMemoDlg(null)} onLoad={memoEdit.load} onPreview={memoEdit.preview} onUpdate={memoEdit.update} />}
      {dlg && dlg.items.length > 0 && <QbPostDialog kind={dlg.kind} items={dlg.items} enabled={qbEnabled} usedRefs={deductions.flatMap((x) => [x.qb_cm_ref, x.qb_repayment_ref]).filter(Boolean)} onClose={() => setDlg(null)} onPreview={onQbPreview} onCreate={onQbCreate} />}
    </div>
  );
}
