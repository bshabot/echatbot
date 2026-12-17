import React, { useCallback, useEffect, useState } from "react";
import { useSupabase } from "../SupaBaseProvider";
import { Truck, RefreshCw, Trash2 } from "lucide-react";
import { parseShippingEmail, SERVICES } from "../../utils/shippingRules";

// Paste a Signet holiday shipping email -> review the parsed rules -> Activate.
// ups-ship upgrades zales_customer labels to the active rule's service (US only).

const svcName = (country, c) => (c ? `${SERVICES[country]?.[c] || c} (${c})` : "—");
const today = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

export default function ShippingRulesCard() {
  const { supabase } = useSupabase();
  const [rules, setRules] = useState([]);
  const [paste, setPaste] = useState("");
  const [label, setLabel] = useState("");
  const [draft, setDraft] = useState(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    const { data, error } = await supabase.from("shipping_rules").select("*").order("start_date", { ascending: false }).limit(100);
    if (error) setErr(error.message); else setRules(data || []);
  }, [supabase]);
  useEffect(() => { load(); }, [load]);

  const parse = () => {
    setErr("");
    const out = parseShippingEmail(paste);
    if (!out.rules.length) { setErr("Couldn't find any dated ship-method lines. Check the paste."); setDraft(null); return; }
    setDraft(out);
  };
  const editDraft = (i, k, v) => setDraft((d) => ({ ...d, rules: d.rules.map((r, j) => (j === i ? { ...r, [k]: v || null } : r)) }));

  const activate = async () => {
    setBusy(true); setErr("");
    const rows = draft.rules.map((r) => ({ ...r, label: label || "Holiday schedule", note: draft.cutoffs[r.country] ? `last guaranteed ship day ${draft.cutoffs[r.country]}` : null }));
    const { error } = await supabase.from("shipping_rules").insert(rows);
    setBusy(false);
    if (error) { setErr(error.message); return; }
    setDraft(null); setPaste(""); setLabel(""); load();
  };
  const toggle = async (r) => { await supabase.from("shipping_rules").update({ active: !r.active }).eq("id", r.id); load(); };
  const remove = async (r) => { if (!window.confirm("Delete this rule?")) return; await supabase.from("shipping_rules").delete().eq("id", r.id); load(); };

  const t = today();
  const status = (r) => (!r.active ? "Off" : r.end_date < t ? "Expired" : r.start_date > t ? "Scheduled" : "Live");
  const cls = { Live: "bg-green-100 text-green-700", Scheduled: "bg-blue-100 text-blue-700", Expired: "bg-gray-100 text-gray-500", Off: "bg-gray-100 text-gray-500" };

  return (
    <div className="bg-white border border-gray-200 rounded-xl p-5 space-y-5">
      <div className="flex items-center gap-2">
        <Truck className="w-4 h-4 text-[#C5A572]" />
        <h2 className="font-semibold text-gray-900">Holiday shipping rules</h2>
        <button onClick={load} className="ml-auto text-xs text-gray-500 flex items-center gap-1"><RefreshCw className="w-3.5 h-3.5" />Refresh</button>
      </div>
      <p className="text-[12.5px] text-gray-500">Paste Signet's upgrade email. While a rule is live, Zales/Banter dropship labels go out at least at that service (PO boxes are skipped; Signature Required carries over). Rules turn off after their end date.</p>

      <div className="space-y-2">
        <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name, e.g. Christmas 2026" className="w-full border rounded-lg px-3 py-1.5 text-sm" />
        <textarea value={paste} onChange={(e) => setPaste(e.target.value)} rows={6} placeholder="Paste the email here" className="w-full border rounded-lg px-3 py-2 text-sm font-mono" />
        <button onClick={parse} disabled={!paste.trim()} className="px-3 py-1.5 rounded-lg bg-gray-900 text-white text-sm disabled:opacity-40">Read email</button>
      </div>

      {err && <div className="text-sm text-red-600">{err}</div>}

      {draft && (
        <div className="border border-[#C5A572]/40 rounded-lg p-3 space-y-2">
          <div className="text-sm font-medium">Review before activating</div>
          <table className="w-full text-sm">
            <thead><tr className="text-left text-gray-500"><th>Country</th><th>From</th><th>To</th><th>Service</th><th>Fallback</th></tr></thead>
            <tbody>
              {draft.rules.map((r, i) => (
                <tr key={i}>
                  <td>{r.country}</td>
                  <td><input type="date" value={r.start_date} onChange={(e) => editDraft(i, "start_date", e.target.value)} className="border rounded px-1" /></td>
                  <td><input type="date" value={r.end_date} onChange={(e) => editDraft(i, "end_date", e.target.value)} className="border rounded px-1" /></td>
                  {["service", "fallback_service"].map((k) => (
                    <td key={k}>
                      <select value={r[k] || ""} onChange={(e) => editDraft(i, k, e.target.value)} className="border rounded px-1">
                        {k === "fallback_service" && <option value="">—</option>}
                        {Object.entries(SERVICES[r.country]).map(([c, n]) => <option key={c} value={c}>{n}</option>)}
                      </select>
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {Object.entries(draft.cutoffs).map(([c, d]) => <div key={c} className="text-xs text-gray-600">Last guaranteed ship day {c}: {d}</div>)}
          <div className="flex gap-2">
            <button onClick={activate} disabled={busy} className="px-3 py-1.5 rounded-lg bg-[#C5A572] text-white text-sm disabled:opacity-40">Activate</button>
            <button onClick={() => setDraft(null)} className="px-3 py-1.5 rounded-lg border text-sm">Cancel</button>
          </div>
        </div>
      )}

      <table className="w-full text-sm">
        <thead><tr className="text-left text-gray-500"><th>Status</th><th>Name</th><th>Country</th><th>Dates</th><th>Service</th><th>Fallback</th><th></th></tr></thead>
        <tbody>
          {rules.map((r) => { const s = status(r); return (
            <tr key={r.id} className="border-t">
              <td><span className={`px-2 py-0.5 rounded text-xs ${cls[s]}`}>{s}</span></td>
              <td>{r.label}</td><td>{r.country}</td><td>{r.start_date} → {r.end_date}</td>
              <td>{svcName(r.country, r.service)}</td><td>{svcName(r.country, r.fallback_service)}</td>
              <td className="text-right whitespace-nowrap">
                <button onClick={() => toggle(r)} className="text-xs text-gray-600 mr-2">{r.active ? "Turn off" : "Turn on"}</button>
                <button onClick={() => remove(r)} className="text-gray-400 hover:text-red-600"><Trash2 className="w-3.5 h-3.5 inline" /></button>
              </td>
            </tr>); })}
          {!rules.length && <tr><td colSpan={7} className="text-gray-400 py-2">No rules yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
