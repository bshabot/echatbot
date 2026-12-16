// Overview: what is coming in, and what needs a look. Numbers come from utils/signetOverview.js.
import { Fragment, useEffect, useMemo, useState } from "react";
import { useSupabase } from "../SupaBaseProvider";
import { sum } from "../../utils/signetAp";
import { buildOverview, newSinceUpload, openPos } from "../../utils/signetOverview";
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
  const open = useMemo(() => (pos.rows ? openPos(pos.rows) : null), [pos.rows]);
  const o = useMemo(() => buildOverview({ upcoming, missing, issues, deductions, pos: open }), [upcoming, missing, issues, deductions, open]);
  const fresh = useMemo(() => newSinceUpload(deductions, new Map(rows.map((r) => [r.vim_invoice, r])), uploadedAt), [deductions, rows, uploadedAt]);
  const needQb = "Load QuickBooks";
  const lines = [
    ...(o.pastDue.count ? [[`Past due · ${plural(o.pastDue.count, "invoice")}`, o.pastDue.total, "text-red-700 font-semibold"]] : []),
    ...o.runs.map((r) => [`${fmtDowMd(r.monday)} run · ${plural(r.count, "line")}`, r.amount]),
    ...(o.noDate.count ? [[`No due date · ${plural(o.noDate.count, "line")}`, o.noDate.total]] : []),
    ...(o.notTaken ? [["Chargebacks not taken yet", -o.notTaken, "text-gray-600"]] : []),
    ...(o.notProcessed ? [[`Not processed by Signet yet · ${plural(o.notProcessed.count, "invoice")}`, o.notProcessed.total]] : []),
    ...(o.open ? [[`Open POs · ${o.open.count}`, o.open.total]] : []),
  ];

  return (
    <div className="flex flex-col gap-6">
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat label="Coming in" value={o.comingIn == null ? "-" : money(o.comingIn)} sub={o.comingIn == null ? (pos.error ? "Couldn't load POs" : needQb) : "Runs, unprocessed and open POs"} />
        <Stat label="Not processed by Signet yet" value={o.notProcessed ? money(o.notProcessed.total) : "-"} sub={o.notProcessed ? `${plural(o.notProcessed.count, "invoice")}, ${o.notProcessed.late} late` : needQb} onClick={() => goTo("payments")} />
        <Stat label="Processed lower than QuickBooks" value={o.lower ? money(o.lower.total) : "-"} sub={o.lower ? plural(o.lower.count, "invoice") : needQb} onClick={() => goTo("issues")} />
        <Stat label="Unknown chargebacks" value={money(o.unknown.total)} sub={`${o.unknown.count} in QuickBooks, not closed`} onClick={() => goTo("chargebacks", "unknown")} />
      </div>
      <button type="button" onClick={() => goTo("chargebacks", "new")} className={`${cardCls} flex flex-wrap items-baseline gap-x-3 !py-4 text-left hover:border-chabot-gold`}>
        <span className="text-sm text-gray-600">Since last upload</span>
        <span className="text-lg font-semibold">{fresh.length ? `${plural(fresh.length, "new chargeback")}, ${money(sum(fresh, (d) => d.amount))}` : "No new chargebacks"}</span>
      </button>
      <div className="grid gap-4 lg:grid-cols-2">
      <div className={`${cardCls} flex flex-col gap-2.5`}>
        <h2 className="text-base font-semibold">Money coming in</h2>
        <div className="grid grid-cols-[1fr_160px] gap-y-2 text-sm">
          {lines.map(([label, amount, cls = ""]) => (
            <Fragment key={label}><span className={cls}>{label}</span><span className={`text-right tabular-nums ${cls}`}>{money(amount)}</span></Fragment>
          ))}
          {o.comingIn != null && <><span className="border-t pt-2 font-semibold">Total</span><span className="border-t pt-2 text-right font-semibold tabular-nums">{money(o.comingIn)}</span></>}
        </div>
      </div>
      <Missing missing={missing} qb={qb} />
      </div>
    </div>
  );
}
