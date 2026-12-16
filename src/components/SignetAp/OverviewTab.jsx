// Overview: what is coming in, and what needs a look. Numbers come from utils/signetOverview.js.
import { Fragment, useEffect, useMemo, useState } from "react";
import { useSupabase } from "../SupaBaseProvider";
import { buildOverview, openPos, sinceUpload } from "../../utils/signetOverview";
import { fmtDowMd } from "../../utils/signetApView";
import { Missing } from "./PaymentsTab";
import { cardCls, money } from "./ui";

const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

function Stat({ label, value, sub, onClick }) {
  return (
    <button type="button" onClick={onClick} disabled={!onClick} className={`${cardCls} flex flex-col gap-1.5 !py-4 text-left ${onClick ? "hover:border-chabot-gold" : ""}`}>
      <span className="text-sm text-gray-600">{label}</span>
      <span className="text-2xl font-semibold">{value}</span>
      <span className="text-sm text-gray-600">{sub}</span>
    </button>
  );
}

const GROUPS = { paid: "paid", invoices: "new invoice", chargebacks: "new chargeback", amount: "amount change" };

// What the latest upload changed. Chargebacks open their tab; the other groups list their lines right here.
function SinceUpload({ rows, deductions, uploadedAt, goTo }) {
  const { supabase } = useSupabase();
  const [changes, setChanges] = useState({ rows: null, error: null });
  const [shown, setShown] = useState(null);
  useEffect(() => {
    if (!uploadedAt) return undefined;
    let dead = false;
    (async () => {
      const all = [];
      let error = null;
      for (let off = 0; !error; off += 1000) {
        const res = await supabase.from("signet_ap_changes").select("id, vim_invoice, field, old_value, new_value, changed_at").gte("changed_at", uploadedAt).in("field", ["status", "amount"]).order("id").range(off, off + 999);
        error = res.error;
        all.push(...(res.data || []));
        if ((res.data || []).length < 1000) break;
      }
      if (!dead) setChanges({ rows: error ? null : all, error: error?.message || null });
    })();
    return () => { dead = true; };
  }, [supabase, uploadedAt]);
  const groups = useMemo(() => (changes.rows ? sinceUpload({ changes: changes.rows, rows, deductions, uploadedAt }) : null), [changes.rows, rows, deductions, uploadedAt]);
  const open = groups?.find((g) => g.key === shown);
  const label = (g) => (g.key === "paid" ? `${g.count} paid` : plural(g.count, GROUPS[g.key]));
  return (
    <div className={`${cardCls} flex flex-col gap-2 !py-4`}>
      <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
        <span className="text-sm text-gray-600">Since last upload</span>
        {changes.error && <span className="text-sm text-red-700">Couldn&apos;t load changes ({changes.error})</span>}
        {groups && !groups.length && <span>No changes in the last upload</span>}
        {groups?.map((g) => (
          <button type="button" key={g.key} onClick={() => (g.key === "chargebacks" ? goTo("chargebacks", "new") : setShown(shown === g.key ? null : g.key))} className="min-h-[32px] text-lg font-semibold underline decoration-gray-300 underline-offset-4 hover:decoration-chabot-gold">
            {label(g)}, {money(g.total)}
          </button>
        ))}
      </div>
      {open && (
        <div className="grid max-h-64 max-w-md grid-cols-[1fr_160px] gap-y-1 overflow-y-auto text-sm">
          {open.lines.map((l, i) => <Fragment key={`${l.vim}:${i}`}><span>{l.ref}</span><span className="text-right tabular-nums">{money(l.amount)}</span></Fragment>)}
        </div>
      )}
    </div>
  );
}

export default function OverviewTab({ rows, deductions, qb, upcoming, missing, issues, uploadedAt, goTo }) {
  const { supabase } = useSupabase();
  const [pos, setPos] = useState({ rows: null, error: null });
  useEffect(() => {
    let dead = false;
    (async () => {
      const all = [];
      let error = null;
      for (let off = 0; !error; off += 1000) {
        const res = await supabase.from("signet_pos_latest").select("po_number, sku, order_qty, unit_cost, order_status").order("po_number").order("sku").range(off, off + 999);
        error = res.error;
        all.push(...(res.data || []));
        if ((res.data || []).length < 1000) break;
      }
      if (!dead) setPos({ rows: error ? null : all, error: error?.message || null });
    })();
    return () => { dead = true; };
  }, [supabase]);
  const open = useMemo(() => (pos.rows ? openPos(pos.rows, qb.invoices) : null), [pos.rows, qb.invoices]);
  const o = useMemo(() => buildOverview({ upcoming, missing, issues, deductions, pos: open }), [upcoming, missing, issues, deductions, open]);
  const needQb = "Load QuickBooks";
  const lines = [
    ...(o.pastDue.count ? [[`Past due · ${plural(o.pastDue.count, "invoice")}`, o.pastDue.total, "text-red-700 font-semibold"]] : []),
    ...o.runs.map((r) => [`${fmtDowMd(r.monday)} run · ${plural(r.count, "line")}`, r.amount]),
    ...(o.noDate.count ? [[`No due date · ${plural(o.noDate.count, "line")}`, o.noDate.total]] : []),
    ...(o.notTaken ? [["Chargebacks not taken yet", -o.notTaken, "text-gray-600"]] : []),
    ...(o.notProcessed ? [[`Not processed by Signet yet · ${plural(o.notProcessed.count, "invoice")}`, o.notProcessed.total]] : []),
  ];

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Coming in" value={o.comingIn == null ? "-" : money(o.comingIn)} sub={o.comingIn == null ? needQb : "Approved and not processed"} onClick={() => goTo("payments")} />
        <Stat label="Not processed by Signet yet" value={o.notProcessed ? money(o.notProcessed.total) : "-"} sub={o.notProcessed ? `${plural(o.notProcessed.count, "invoice")}, ${o.notProcessed.late} late` : needQb} onClick={() => goTo("payments")} />
        <Stat label="Processed lower than QuickBooks" value={o.lower ? money(o.lower.total) : "-"} sub={o.lower ? plural(o.lower.count, "invoice") : needQb} onClick={() => goTo("issues")} />
        <Stat label="Unknown chargebacks" value={money(o.unknown.total)} sub={`${o.unknown.count} in QuickBooks, not closed`} onClick={() => goTo("chargebacks", "unknown")} />
      </div>
      <SinceUpload rows={rows} deductions={deductions} uploadedAt={uploadedAt} goTo={goTo} />
      <div className="grid gap-4 lg:grid-cols-2">
      <div className={`${cardCls} flex flex-col gap-2.5`}>
        <h2 className="text-base font-semibold">Money coming in</h2>
        <div className="grid grid-cols-[1fr_160px] gap-y-2 text-sm">
          {lines.map(([label, amount, cls = ""]) => (
            <Fragment key={label}><span className={cls}>{label}</span><span className={`text-right tabular-nums ${cls}`}>{money(amount)}</span></Fragment>
          ))}
          {o.comingIn != null && <><span className="border-t pt-2 font-semibold">Billed, coming in</span><span className="border-t pt-2 text-right font-semibold tabular-nums">{money(o.comingIn)}</span></>}
          {o.open && <><span>Open POs · {o.open.count}</span><span className="text-right tabular-nums">{money(o.open.total)}</span></>}
          {o.withOpenPos != null && <><span className="border-t pt-2 font-semibold">With open POs</span><span className="border-t pt-2 text-right font-semibold tabular-nums">{money(o.withOpenPos)}</span></>}
          {pos.error && <span className="col-span-full text-red-700">Couldn&apos;t load open POs ({pos.error}).</span>}
        </div>
      </div>
      <Missing missing={missing} qb={qb} />
      </div>
    </div>
  );
}
