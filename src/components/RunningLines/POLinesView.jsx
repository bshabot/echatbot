import React, { useEffect, useMemo, useState } from "react";
import { useSupabase } from "../SupaBaseProvider";
import { useMetalPriceStore } from "../../store/MetalPrices";
import {
  backEngineerMetalRate,
  recomputeSignetBill,
  rebillFromActualPrice,
  resolveMetal,
  isFixedNoMetalLock,
  capToSignet,
  DEFAULT_REBILL_UPCHARGE_PCT,
  MAX_OVER_SIGNET_PCT,
} from "../../utils/runningLinesMath";
import {
  publishedLockFor,
  isZeroedPoLine,
  matchTolerance,
  scoreConfidence,
} from "../../utils/reconcilePOLines";
import { getWritableDocFolder, writeToFolder } from "../../utils/docFolder";
import { AlertTriangle, CheckCircle2, Download, RefreshCw } from "lucide-react";
import { useAlert } from "../Alerts/AlertContext";
import { useGenericStore } from "../../store/VendorStore";
import { isQbEnabled } from "../../utils/qbClient";
import { updateSalesOrdersForPos } from "../../utils/qbSalesOrders";
import { useQbSyncJobStore } from "../../store/QbSyncJobStore";


// Metal-weighted median of the implied $/oz across a PO's lines.
//
// Why weighted-median and not a 10¢ mode (old approach, replaced 2026-06-04):
// the old code rounded each implied rate to the nearest 10¢ and picked the
// most-common bucket, unweighted. That broke two ways:
//   1) Light/low-metal lines (sets, black-CZ, plated trinkets) produce a
//      meaningless implied $/oz, yet voted equally with real metal lines.
//   2) On a $78/oz value a 10¢ bucket is far too fine — real lines at 77.6 /
//      77.9 / 78.1 each landed in their OWN bucket and never formed a majority,
//      so a tight junk cluster could win.
// Result: PO 154125 silver lock detected as $247 (one tiny set line) → the
// S7839HE-GP line predicted at $30.67 vs Signet's $14.55 (−$4,594). PO 158256
// detected as $46 (light black-CZ cluster) → N2662NK/CZ-701/SPFB105 under-
// predicted by ~$1,687.
//
// Weighting each line's implied rate by its metal content (qty × net weight)
// and taking the median makes the lines that actually carry the metal set the
// lock, and is immune to outliers. Accepts bare numbers (back-compat) or
// { rate, weight } entries.
function detectModeRate(entries, bounds) {
  let norm = (entries || [])
    .map((e) => (typeof e === "number" ? { rate: e, weight: 1 } : e))
    .filter(
      (e) =>
        e &&
        Number.isFinite(e.rate) &&
        e.rate > 0 &&
        Number.isFinite(e.weight) &&
        e.weight > 0
    );
  if (norm.length === 0) return null;
  // Physical sanity filter (2026-06-04 v2): drop implied rates that can't be a
  // real metal lock. A 2-item set back-engineers to ~$246/oz silver and, with
  // enough metal weight, still won the weighted median on PO 154125. Only
  // applied when it leaves at least one rate, so a genuinely unusual PO still
  // detects from its own lines.
  if (bounds) {
    const inB = norm.filter((e) => e.rate >= bounds.min && e.rate <= bounds.max);
    if (inB.length) norm = inB;
  }
  norm.sort((a, b) => a.rate - b.rate);
  const totalW = norm.reduce((s, e) => s + e.weight, 0);
  let cum = 0;
  for (const e of norm) {
    cum += e.weight;
    if (cum >= totalW / 2) return e.rate;
  }
  return norm[norm.length - 1].rate;
}

function csvEscape(v) {
  if (v == null) return "";
  const s = String(v);
  if (/[",\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

// Rebill CSVs go to the picked "rebills" folder when one is set (the OneDrive
// "ReBill From PLM" folder — see docFolder.js); otherwise a normal download.
// Returns "folder" | "download".
async function downloadAsCSV(filename, rows) {
  const csv = rows.map((r) => r.map(csvEscape).join(",")).join("\n");
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
  const dir = await getWritableDocFolder("rebills");
  if (await writeToFolder(dir, filename, blob)) return "folder";
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  return "download";
}

export default function POLinesView({ po, onClose, onUpdate }) {
  const { supabase } = useSupabase();
  const { showAlert, showConfirm } = useAlert();
  const prices = useMetalPriceStore((s) => s.prices);
  // QuickBooks — a single, simple "Update in QB" button for this one PO
  // (the list's checkbox multi-select already covers batches). Pushes the
  // current PLM data onto this PO's existing SO; never creates one. GATED.
  const settings = useGenericStore((state) => state.getEntity("settings"));
  const qbOn = isQbEnabled(settings);
  // Busy state lives in the global QbSyncJobStore now (updateSalesOrdersForPos
  // reports into it internally) — this just reads whether THIS PO's update is
  // the one currently running, so a different page's QB activity doesn't
  // falsely disable this button.
  const qbUpdateBusy = useQbSyncJobStore((s) =>
    s.processes.some((p) => p.status === "running" && p.type === "so-update" && p.poIds?.includes(po.id))
  );
  const [qbUpdateStatus, setQbUpdateStatus] = useState("");

  async function handleUpdateThisSoInQb() {
    if (!qbOn || qbUpdateBusy) return;

    // Confirm BEFORE anything is written — this button both saves the chosen
    // lock date to the PLM and pushes recomputed prices to QuickBooks, and
    // neither is convenient to undo. Show the actual numbers being sent, the
    // same way the batch preview on the PO list does, rather than a bare
    // "are you sure?".
    const priced = reconciled.filter(
      (r) => r.newBill != null && r.line?.sku_number
    );
    const changing = priced.filter(
      (r) =>
        r.line.unit_price == null ||
        Math.abs(Number(r.newBill) - Number(r.line.unit_price)) >= 0.005
    );
    const sample = changing
      .slice(0, 6)
      .map(
        (r) =>
          `  • ${r.line.vendor_style_number || r.line.sku_number}  ` +
          `${r.line.unit_price != null ? Number(r.line.unit_price).toFixed(2) : "—"}` +
          ` → ${Number(r.newBill).toFixed(2)}`
      )
      .join("\n");
    const netDelta = changing.reduce(
      (sum, r) => sum + (Number(r.deltaTotal) || 0),
      0
    );
    const lines = [
      `PO ${po.po_number} — update the QuickBooks sales order?`,
      "",
      changing.length
        ? `${changing.length} of ${priced.length} line${priced.length === 1 ? "" : "s"} reprice:`
        : `No line prices change (${priced.length} line${priced.length === 1 ? "" : "s"} already match).`,
      changing.length ? sample : "",
      changing.length > 6 ? `  …and ${changing.length - 6} more` : "",
      changing.length
        ? `Net change: ${netDelta >= 0 ? "+" : "−"}$${Math.abs(netDelta).toFixed(2)}`
        : "",
      "",
      `Lock date ${lockDate || "(none)"} will be saved to the PLM and written to the Other field.`,
    ]
      .filter((l) => l !== "")
      .join("\n");

    const ok = await showConfirm(lines, {
      title: "Update in QuickBooks",
      confirmText: "Update in QB",
    });
    if (!ok) return;

    setQbUpdateStatus("Updating…");
    try {
      // Lock in whatever lock date is currently chosen in this modal first,
      // so the PLM's own record matches the price we're about to send —
      // "the new lock date we choose" isn't a QB field, it's what the price
      // below is computed AT, and it needs to actually be saved.
      await saveLockDate(lockDate);
      // Use each line's rebilled price (this modal's "new price" — computed
      // at the chosen lock date's silver/gold + upcharge, via the rebill
      // calculator below) instead of the old stored unit_price. That's the
      // whole point of updating after choosing a new lock.
      const priceOverrides = new Map(
        priced.map((r) => [String(r.line.sku_number), r.newBill])
      );
      const res = await updateSalesOrdersForPos([po], {
        supabase,
        settings,
        priceOverridesByPoId: new Map([[po.id, priceOverrides]]),
      });
      if (res.updated?.length) {
        // Report what actually landed on the SO, not just "done" — a line
        // that didn't match an existing QB line gets APPENDED rather than
        // repriced, and that's worth seeing immediately.
        const u = res.updated[0];
        const bits = [`${u.repriced ?? 0} line${(u.repriced ?? 0) === 1 ? "" : "s"} repriced`];
        if (u.added) bits.push(`${u.added} added as new`);
        // Show the custom-field writes by name — if the SO still looks
        // unchanged in QuickBooks after this says it sent one, the mapping is
        // pointing at a field name that doesn't exist in the company file.
        const cf = Object.entries(u.customFields || {});
        if (u.silverLockDate) cf.push(["Silver Lock Date", u.silverLockDate]);
        if (cf.length) bits.push(cf.map(([k, v]) => `${k} → ${v}`).join(", "));
        // Extra QB lines with no PLM counterpart — usually a duplicate from an
        // earlier run. Never touched here, but worth flagging loudly.
        if (u.orphans?.length) {
          bits.push(
            `⚠ ${u.orphans.length} extra QB line${u.orphans.length === 1 ? "" : "s"} left untouched (${u.orphans
              .map((o) => `${o.item ?? "?"} @ ${o.rate ?? "?"}`)
              .join(", ")}) — check for duplicates in QuickBooks`
          );
        }
        setQbUpdateStatus(`✓ QuickBooks: ${bits.join(", ")}`);
      } else if (res.notFound?.length) setQbUpdateStatus("Not in QuickBooks yet — use Create in QB from the list first");
      else if (res.failed?.length) setQbUpdateStatus("Failed: " + res.failed[0].error);
      else setQbUpdateStatus("");
    } catch (e) {
      setQbUpdateStatus("Failed: " + (e?.message || e));
    } finally {
      // Only auto-clear a success. A failure stays on screen until the next
      // attempt — a mapping error that wipes itself after six seconds is how
      // "it just didn't update" happens with no visible reason why.
      setTimeout(
        () => setQbUpdateStatus((s) => (s.startsWith("Failed") ? s : "")),
        6000
      );
    }
  }

  // Re-bill inputs (default to today's spot + the standard upcharge, capped at
  // MAX_OVER_SIGNET_PCT over Signet's PO price per line)
  const [newSilver, setNewSilver] = useState(prices?.silver?.price ?? 30);
  const [newGold, setNewGold] = useState(prices?.gold?.price ?? 2400);
  // Upcharge % used for the REBILL. Stored per PO in rebill_upcharge_percent
  // so a non-default stays put across reopens instead of snapping back to 4.
  // Kept separate from upcharge_percent, which is the upcharge already baked
  // into the PO's existing unit prices (the "old" side of the rebill math).
  //
  // "Add upcharge" checkbox (10/27/26): pre-checked, pre-filled with
  // DEFAULT_REBILL_UPCHARGE_PCT. Unchecking saves 0 (so the CSV export, which
  // reads the same column, bills Signet's price flat); re-checking restores
  // the last non-zero value or the default.
  const storedUpcharge =
    po?.rebill_upcharge_percent != null ? Number(po.rebill_upcharge_percent) : null;
  const [upchargeOn, setUpchargeOn] = useState(storedUpcharge !== 0);
  const [upchargeInput, setUpchargeInput] = useState(
    storedUpcharge > 0 ? storedUpcharge : DEFAULT_REBILL_UPCHARGE_PCT
  );
  useEffect(() => {
    setUpchargeOn(storedUpcharge !== 0);
    setUpchargeInput(storedUpcharge > 0 ? storedUpcharge : DEFAULT_REBILL_UPCHARGE_PCT);
  }, [po?.id, storedUpcharge]);
  const upchargePct = upchargeOn ? Number(upchargeInput) || 0 : 0;
  const [baselineMode, setBaselineMode] = useState("signet"); // 'signet' | 'ssp'
  // Lock date picker — defaults to the PO's order date so opening the modal
  // shows the PO date pre-filled. Whenever the date changes (including the
  // initial mount), query metal_lock_history and auto-fill silver/gold.
  const [lockDate, setLockDate] = useState(po?.lock_date || po?.po_date || "");
  useEffect(() => {
    setLockDate(po?.lock_date || po?.po_date || "");
  }, [po?.id, po?.po_date, po?.lock_date]);
  useEffect(() => {
    if (!supabase || !lockDate) return;
    let dead = false; // a late response for an old date must not overwrite newSilver/newGold
    (async () => {
      const { data } = await supabase
        .from("metal_lock_history")
        .select("silver_lock, gold_lock")
        .eq("date", lockDate)
        .maybeSingle();
      if (dead) return;
      if (data) {
        if (data.silver_lock != null) setNewSilver(Number(data.silver_lock));
        if (data.gold_lock != null) setNewGold(Number(data.gold_lock));
      }
    })();
    return () => { dead = true; };
  }, [supabase, lockDate]);

  const [lines, setLines] = useState([]);
  const [skuById, setSkuById] = useState(new Map());
  const [componentsBySsp, setComponentsBySsp] = useState(new Map());
  const [loading, setLoading] = useState(true);

  // Metal lock context (±10 days around PO date)
  const [lockHistory, setLockHistory] = useState([]);
  const [showLockHistory, setShowLockHistory] = useState(false);

  // Tariff % is no longer an input (dropped 9/23/26). Since 8/21/26 Signet
  // carries the tariff inside the SSP duty rate (16.25% VN silver / 17.05% VN
  // gold), so any % billed on top double-counts — that is what put invoice
  // 692357 12.5% over PO 156480. Brass (fixed no metal lock) lines pick up
  // whatever adder Signet applied through the PO unit price itself (see the
  // newBill branch below). po.tariff_percent is no longer read anywhere.
  const TARIFF_PCT = 0;
  const [openIssue, setOpenIssue] = useState(null); // row whose known-issue popover is open

  // Persist the chosen lock date so reopening the PO restores it instead of
  // snapping back to the order date.
  async function saveLockDate(newDate) {
    const val = newDate || null;
    if (val === (po.lock_date || null)) return;
    const { error } = await supabase
      .from("running_line_purchase_orders")
      .update({ lock_date: val })
      .eq("id", po.id);
    if (error) {
      showAlert(error.message, { title: "Failed to save lock date", variant: "error" });
      return;
    }
    po.lock_date = val;
    onUpdate?.({ id: po.id, lock_date: val });
  }

  // Persist the rebill upcharge on blur — same pattern as the lock date, so
  // the number survives closing the panel / reloading the page.
  async function saveUpcharge(pct) {
    const val = Number.isFinite(Number(pct)) ? Number(pct) : 0;
    if (val === Number(po.rebill_upcharge_percent ?? DEFAULT_REBILL_UPCHARGE_PCT)) return;
    const { error } = await supabase
      .from("running_line_purchase_orders")
      .update({ rebill_upcharge_percent: val })
      .eq("id", po.id);
    if (error) {
      showAlert(error.message, { title: "Failed to save upcharge %", variant: "error" });
      return;
    }
    po.rebill_upcharge_percent = val;
    onUpdate?.({ id: po.id, rebill_upcharge_percent: val });
  }

  // Fetch the ±5d lock window when PO changes
  useEffect(() => {
    if (!supabase || !po?.po_date) {
      setLockHistory([]);
      return;
    }
    (async () => {
      const d = new Date(po.po_date);
      const start = new Date(d); start.setDate(d.getDate() - 10);
      const end = new Date(d); end.setDate(d.getDate() + 10);
      const fmt = (x) => x.toISOString().slice(0, 10);
      const { data } = await supabase
        .from("metal_lock_history")
        .select("date, silver_lock, gold_lock")
        .gte("date", fmt(start))
        .lte("date", fmt(end))
        .order("date", { ascending: true });
      setLockHistory(data ?? []);
    })();
  }, [supabase, po?.po_date]);

  useEffect(() => {
    if (!supabase || !po) return;
    (async () => {
      setLoading(true);
      const { data: lineRows } = await supabase
        .from("running_line_po_items")
        .select("*")
        .eq("po_id", po.id)
        .order("line_number", { ascending: true });
      setLines(lineRows ?? []);

      const skuNumbers = [...new Set((lineRows ?? []).map((l) => l.sku_number).filter(Boolean))];
      const vsns = [...new Set((lineRows ?? []).map((l) => l.vendor_style_number).filter(Boolean))];

      const { data: skuRows } = await supabase
        .from("running_line_skus")
        .select("*")
        .or(
          [
            skuNumbers.length ? `sku_number.in.(${skuNumbers.join(",")})` : null,
            vsns.length ? `vendor_style_number.in.(${vsns.join(",")})` : null,
          ]
            .filter(Boolean)
            .join(",")
        );

      // Build the lookup. When two SKU records share a key (duplicate style —
      // e.g. an old SSP and its re-scraped "-new" twin, or two rows with the
      // exact same vendor_style_number like N2109E / N2224E-SET), keep the most
      // recently scraped/updated one so prediction is deterministic instead of
      // depending on row order. Added 2026-06-04.
      const map = new Map();
      const ts = (s) => Date.parse(s?.last_scraped_at || s?.updated_at || "") || 0;
      const setBest = (key, s) => {
        const cur = map.get(key);
        if (!cur || ts(s) >= ts(cur)) map.set(key, s);
      };
      for (const s of skuRows ?? []) {
        if (s.sku_number) setBest(`sku:${s.sku_number}`, s);
        if (s.vendor_style_number) setBest(`vsn:${s.vendor_style_number}`, s);
      }
      setSkuById(map);

      const sspList = (skuRows ?? []).map((s) => s.ssp_number);
      if (sspList.length) {
        const [
          { data: matRows },
          { data: findRows },
          { data: chainRows },
        ] = await Promise.all([
          supabase
            .from("running_line_materials")
            .select(
              "ssp_number,material_type,metal_purity,metal_karat,metal_color,material_net_weight,metal_base_price,metal_loss_percent,material_cost"
            )
            .in("ssp_number", sspList),
          supabase
            .from("running_line_findings")
            .select(
              "ssp_number,finding_type,finding_net_weight,metal_purity,metal_base_price,metal_loss_percent,finding_material_cost"
            )
            .in("ssp_number", sspList),
          supabase
            .from("running_line_chains")
            .select(
              "ssp_number,chain_type,chain_net_weight,metal_purity,metal_karat,metal_base_price,metal_loss_percent,chain_material_cost"
            )
            .in("ssp_number", sspList),
        ]);
        const m = new Map();
        const push = (rows) => {
          for (const r of rows ?? []) {
            if (!m.has(r.ssp_number)) m.set(r.ssp_number, []);
            m.get(r.ssp_number).push(r);
          }
        };
        push(matRows);
        push(findRows);
        push(chainRows);
        setComponentsBySsp(m);
      }
      setLoading(false);
    })();
  }, [supabase, po]);

  // Step 1: Match each line to its SKU + materials and compute implied rate.
  const enriched = useMemo(() => {
    const tariffPct = TARIFF_PCT;
    const upchargeAtPo = Number(po.upcharge_percent ?? 0);
    return lines.map((line) => {
      const sku =
        (line.sku_number && skuById.get(`sku:${line.sku_number}`)) ||
        (line.vendor_style_number && skuById.get(`vsn:${line.vendor_style_number}`)) ||
        null;
      const components = sku ? componentsBySsp.get(sku.ssp_number) || [] : [];
      const metal = sku ? resolveMetal(components) : null;

      const impliedRate = sku
        ? backEngineerMetalRate(line, sku, components, { tariffPct, upchargePct: upchargeAtPo })
        : null;

      return { line, sku, materials: components, metal, impliedRate };
    });
  }, [lines, skuById, componentsBySsp, po]);

  // Step 2: Detect the PO's metal locks — ONE PER METAL TYPE.
  // Per Brian / SSP: signet updates weekly silver lock + weekly gold lock every
  // Friday. ALL silver SKUs on a PO share the silver lock; ALL gold SKUs share
  // the gold lock. Mixing metals into a single mode is wrong.
  const detectedLocks = useMemo(() => {
    // Two pools per metal: single-item lines are the trusted voters. Set lines
    // (item_count > 1) back-engineer less reliably, so they only vote when the
    // PO has NO single-item line of that metal — e.g. PO 152109 is brass + one
    // silver set; with a hard set-block the silver lock came back null and the
    // set was predicted at no lock. Fallback chain: singles → sets (still
    // sanity-bounded) → published lock for the PO date.
    const pools = {
      Silver: { single: [], set: [] },
      Gold: { single: [], set: [] },
    };
    for (const e of enriched) {
      if (e.impliedRate == null || !e.metal) continue;
      if (isZeroedPoLine(e.line)) continue; // zeroed SKUs are dead — no lock vote
      if (isFixedNoMetalLock(e.sku)) continue; // brass/7117: no metal, no lock to vote on
      if (e.sku?.known_issue) continue; // flagged billing defects don't vote on the lock
      const mt = e.metal.metalType;
      if (!pools[mt]) continue;
      // Weight each line by its metal content (qty × net weight) so the lines
      // that actually carry metal set the lock. Light lines fall to ~0 weight.
      const weight =
        (Number(e.sku?.total_net_weight) || 0.0001) * (Number(e.line?.quantity) || 1);
      const entry = { rate: e.impliedRate, weight };
      (Number(e.sku?.item_count) > 1 ? pools[mt].set : pools[mt].single).push(entry);
    }
    const published = publishedLockFor(
      new Map((lockHistory || []).map((r) => [r.date, r])),
      po?.po_date
    );
    // Sanity bands keep junk implied rates (e.g. $246/oz silver) from setting
    // the lock. DATE-AWARE (2026-06-05): bands scale off the published lock for
    // the PO date (0.6x–1.6x) so 2024-era POs (silver ~$29, gold ~$2,400) don't
    // get their honest votes filtered by 2026-sized static bands. Static bands
    // are the fallback when no published lock exists for the date. Votes still
    // come ONLY from the PO's own lines.
    const boundsFor = (pub, fallback) =>
      pub != null && Number(pub) > 0 ? { min: Number(pub) * 0.6, max: Number(pub) * 1.6 } : fallback;
    const pick = (mt, staticBounds, pubField) => {
      const pub = published && published[pubField] != null ? Number(published[pubField]) : null;
      const bounds = boundsFor(pub, staticBounds);
      // HARD window when published exists (kills $240-style garbage), then
      // corroboration: a LONE vote >15% off published is untrusted -> published;
      // 2+ agreeing votes trusted at any distance (weekly lock lags fast markets).
      const hard = (arr) => (pub != null ? arr.filter((e) => e.rate >= bounds.min && e.rate <= bounds.max) : arr);
      const choose = (arr) => {
        const survivors = hard(arr);
        const m = detectModeRate(survivors, pub != null ? null : bounds);
        if (m == null) return null;
        if (pub != null && survivors.length === 1 && Math.abs(m / pub - 1) > 0.3) return null;
        return m;
      };
      return choose(pools[mt].single) ?? choose(pools[mt].set) ?? pub;
    };
    return {
      silver: pick("Silver", { min: 30, max: 150 }, "silver_lock"),
      gold: pick("Gold", { min: 2500, max: 7000 }, "gold_lock"),
    };
  }, [enriched, lockHistory, po?.po_date]);

  // Editable locks: defaults to detected per metal, Brian can override either
  const [silverLockOverride, setSilverLockOverride] = useState(null);
  const [goldLockOverride, setGoldLockOverride] = useState(null);
  const silverLock =
    silverLockOverride != null ? silverLockOverride : detectedLocks.silver;
  const goldLock =
    goldLockOverride != null ? goldLockOverride : detectedLocks.gold;

  // Reset overrides when PO changes
  useEffect(() => {
    setSilverLockOverride(null);
    setGoldLockOverride(null);
  }, [po?.id]);

  // For backward compatibility with per-line `lock` reference: pick the lock
  // matching the line's metal type
  const lockForLine = (metalType) =>
    metalType === "Gold" ? goldLock : metalType === "Brass" ? null : silverLock;

  // Step 3: Per-line reconciliation + new-bill computation
  const reconciled = useMemo(() => {
    const oldTariff = TARIFF_PCT;
    const oldUpcharge = Number(po.upcharge_percent ?? 0);
    const newTariff = TARIFF_PCT;
    const isReverseDir = po.direction === "reverse";

    return enriched.map((e) => {
      // Pick the lock for THIS line's metal
      const lineLock = e.metal ? lockForLine(e.metal.metalType) : null;

      // Predicted price at the per-metal PO lock, using OUR SSP data + Brian's
      // formula. Goal: match Signet's actual unit_price.
      // Upcharge is INTENTIONALLY 0 here — Signet doesn't add upcharge,
      // that's Brian's markup on top when HE bills. So predicted = piece × (1+tariff).
      // Brass (fixed no metal lock) lines are skipped here: Signet's price on
      // them is merchant unit cost x whatever adder Signet chose (x1.10 or
      // x1.00), which we no longer model — so there is nothing to reconcile.
      let predictedAtLock = null;
      if (e.sku && e.materials.length > 0 && !isFixedNoMetalLock(e.sku)) {
        predictedAtLock = recomputeSignetBill(e.sku, e.materials, {
          silver: silverLock ?? lineLock ?? 0,
          gold: goldLock ?? lineLock ?? 0,
          tariffPct: oldTariff,
          upchargePct: 0, // Signet doesn't apply upcharge — that's Brian's, not theirs
        });
      }
      // Zeroed SKUs (qty + extension wiped, stale unit_price left behind) are
      // excluded from reconciliation entirely — no mismatch, no confidence hit.
      const signetVsOurs =
        predictedAtLock != null && e.line.unit_price && !isZeroedPoLine(e.line)
          ? Number(e.line.unit_price) - predictedAtLock
          : null;

      // Match = within matchTolerance (1% of the line price, 5c floor) — the
      // same rule scoreConfidence uses, so the row colours and the score agree.
      const reconcile =
        signetVsOurs != null
          ? Math.abs(signetVsOurs) <= matchTolerance(e.line.unit_price)
          : null;

      // newBill: depends on baselineMode and direction
      let newBill = null;
      if (e.sku && (e.materials.length > 0 || isFixedNoMetalLock(e.sku))) {
        // For brass (lineLock null), still use the signet-baseline path —
        // rebillFromActualPrice handles no-metal-exposure cases correctly.
        const useSignetBaseline =
          baselineMode === "signet" && isReverseDir && e.line.unit_price;
        if (isFixedNoMetalLock(e.sku) && Number(e.line.unit_price) > 0) {
          // Brass / 7117: no cost sheet to re-float. Signet's PO price already
          // carries whatever adder they applied (x1.10 on the Mar–Jul brass
          // POs, x1.00 on 171334 / 173380), so bill THEIR price plus the
          // upcharge — never rebuild it from merchant unit cost x a tariff.
          newBill = Number(e.line.unit_price) * (1 + Number(upchargePct ?? 0) / 100);
        } else if (useSignetBaseline) {
          newBill = rebillFromActualPrice(e.line, e.sku, e.materials, {
            oldTariffPct: oldTariff,
            oldUpchargePct: oldUpcharge,
            oldLockRate: e.impliedRate || lineLock,
            newSilver,
            newGold,
            newTariffPct: newTariff,
            newUpchargePct: upchargePct,
          });
        } else {
          newBill = recomputeSignetBill(e.sku, e.materials, {
            silver: newSilver,
            gold: newGold,
            tariffPct: newTariff,
            upchargePct,
          });
        }
      }

      // No running-line / cost-sheet match (e.g. sales orders — the running
      // line data is gone): fall back to Signet's PO unit price x upcharge.
      // Only when "Add upcharge %" is ticked; capToSignet below keeps it
      // inside MAX_OVER_SIGNET_PCT.
      if (
        newBill == null &&
        !e.sku &&
        upchargeOn &&
        Number(e.line.unit_price) > 0
      ) {
        newBill = Number(e.line.unit_price) * (1 + upchargePct / 100);
      }

      // Signet-price floor (Brian's rule, 2026-06-05): if Signet's own PO price
      // is HIGHER than our computed new bill, bill THEIR number — never hand a
      // billing mistake back. Applies to every line, including ones where the
      // metal lock dropped (intentional). Diagnostics (predicted / reconcile /
      // anomaly detection) are NOT floored — only the bill.
      let flooredToSignet = false;
      if (
        newBill != null &&
        e.line.unit_price != null &&
        Number(e.line.unit_price) > newBill
      ) {
        newBill = Number(e.line.unit_price);
        flooredToSignet = true;
      }

      // Upcharge cap (Brian, 10/27/26): never bill more than
      // MAX_OVER_SIGNET_PCT over Signet's PO unit price, whatever the lock /
      // upcharge inputs say. Keeps every line inside Signet's 5% audit band.
      let cappedToSignet = false;
      if (newBill != null && e.line.unit_price != null) {
        const c = capToSignet(newBill, e.line.unit_price);
        newBill = c.bill;
        cappedToSignet = c.capped;
      }

      const newExtension =
        newBill != null && e.line.quantity ? newBill * Number(e.line.quantity) : null;
      const deltaPerUnit =
        newBill != null && e.line.unit_price != null
          ? newBill - Number(e.line.unit_price)
          : null;
      const deltaTotal =
        deltaPerUnit != null && e.line.quantity != null
          ? deltaPerUnit * Number(e.line.quantity)
          : null;

      return {
        ...e,
        reconcile,
        predictedAtLock,
        signetVsOurs,
        newBill,
        flooredToSignet,
        cappedToSignet,
        newExtension,
        deltaPerUnit,
        deltaTotal,
      };
    });
  }, [enriched, silverLock, goldLock, po, newSilver, newGold, upchargePct, upchargeOn, baselineMode]);

  // PO-level reconciliation summary
  const summary = useMemo(() => {
    let matched = 0,
      mismatched = 0,
      unmatched = 0;
    let oldTotal = 0,
      newTotal = 0;
    let dollarGap = 0;
    for (const r of reconciled) {
      if (!r.sku) unmatched++;
      else if (r.reconcile === true) matched++;
      else if (r.reconcile === false) mismatched++;
      oldTotal += Number(r.line.total_price ?? r.line.unit_price * (r.line.quantity || 1)) || 0;
      newTotal += Number(r.newExtension) || 0;
      if (r.signetVsOurs != null && r.line.quantity) {
        dollarGap += Math.abs(r.signetVsOurs) * Number(r.line.quantity);
      }
    }
    // Confidence 0-100 — shared formula (reconcilePOLines.scoreConfidence):
    // metal lines only, 1%/5c tolerance, 5 pts per miss (1 per known-issue
    // line), size penalty 10 pts per 1% the worst miss sits beyond tolerance.
    // Same function scores the PO list, the upload and the weekly importer.
    const score = scoreConfidence(
      reconciled
        .filter((r) => r.signetVsOurs != null && r.sku)
        .map((r) => ({
          price: r.line.unit_price,
          predicted: r.predictedAtLock,
          knownIssue: !!r.sku.known_issue,
        }))
    );
    const confidence = score.confidence;
    const confidenceLabel = score.label;
    return {
      matched,
      mismatched,
      unmatched,
      total: reconciled.length,
      oldTotal,
      newTotal,
      delta: newTotal - oldTotal,
      dollarGap,
      confidence,
      confidenceLabel,
    };
  }, [reconciled]);

  // Persist the confidence score back to the PO record so the list view shows
  // it without having to open every PO. Debounced — only writes when the
  // computed score differs from what's stored.
  useEffect(() => {
    if (!supabase || !po?.id) return;
    if (summary.confidence == null) return;
    const stored = po.confidence_score == null ? null : Number(po.confidence_score);
    const next = Math.round(summary.confidence);
    if (stored === next) return;
    const handle = setTimeout(async () => {
      const { error } = await supabase
        .from("running_line_purchase_orders")
        .update({ confidence_score: next })
        .eq("id", po.id);
      if (!error) {
        onUpdate?.({ id: po.id, confidence_score: next });
      }
    }, 800);
    return () => clearTimeout(handle);
  }, [supabase, po?.id, po?.confidence_score, summary.confidence]);

  const handleDownloadCSV = async () => {
    // Export date (ET) — stamped into the Memo cell per Brian (not the QB
    // import date). Same 11-column format as the multi-PO "Export all lines".
    const exportMD = (() => {
      const iso = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
      const p = iso.split("-");
      return p.length === 3 ? `${Number(p[1])}/${Number(p[2])}` : iso;
    })();
    const memoCell = po.memo ? `updated ${exportMD} ${po.memo}` : "";
    const header = [
      "PO #",
      "PO Date",
      "Ship Date",
      "Due Date",
      "Lock Date Used",
      "SKU",
      "Style #",
      "Qty",
      "Signet Price",
      "New Price",
      "Memo",
    ];
    // New Price = this PO's current rebill (newBill already respects the chosen
    // lock date, metals, upcharge, and the Signet-price floor).
    const rows = reconciled.map((r) => [
      po.po_number || "",
      po.po_date || "",
      po.ship_date || "",
      po.due_date || "",
      lockDate || po.lock_date || po.po_date || "",
      r.line.sku_number || "",
      r.line.vendor_style_number || "",
      r.line.quantity ?? "",
      r.line.unit_price ?? "",
      r.newBill != null ? r.newBill.toFixed(2) : "",
      memoCell,
    ]);
    const stamp = new Date().toISOString().slice(0, 10);
    const filename = `PO_${po.po_number || po.id.slice(0, 8)}_rebill_${stamp}.csv`;
    const where = await downloadAsCSV(filename, [header, ...rows]);
    if (where === "folder") showAlert(`Saved ${filename} to your rebills folder`, { variant: "success" });
  };

  const dollar = (n) =>
    n == null || !Number.isFinite(Number(n))
      ? "—"
      : Number(n).toLocaleString("en-US", { style: "currency", currency: "USD" });
  const pct = (n) => (n == null ? "—" : `${n.toFixed(2)}%`);

  const isReverse = po.direction === "reverse";

  return (
    <div className="fixed inset-0 bg-black/40 z-50 flex items-start justify-center p-4 overflow-y-auto max-md:p-2">
      <div className="bg-white rounded-lg shadow-xl max-w-7xl w-full my-8 max-md:my-2">
        {/* Header */}
        <div className="flex items-start justify-between p-4 border-b">
          <div>
            <h3 className="text-lg font-semibold text-gray-900">
              PO {po.po_number || po.id.slice(0, 8)}
              {/* Forward is the norm, so it says nothing (Brian 8/18: drop the
                  "Factory → me (forward)" noise); only the rare reverse PO
                  gets called out. */}
              {isReverse && <span className="text-gray-500"> · Signet → me (reverse)</span>}
            </h3>
            <div className="text-sm text-gray-500 mt-1 flex items-center gap-2 flex-wrap">
              <span className="font-semibold text-gray-800">{po.po_date || "—"}</span>
              <span>·</span>
              <span>{po.supplier || "—"}</span>
              <span>·</span>
              <span>
                ship <b className="text-gray-700 font-semibold">{po.ship_date || "—"}</b>
              </span>
              <span>·</span>
              <span>
                cancel <b className="text-gray-700 font-semibold">{po.due_date || "—"}</b>
              </span>
              <span>·</span>
              <span>{po.line_count ?? lines.length} lines</span>
            </div>
          </div>
          <div className="flex items-center gap-2 max-md:flex-wrap max-md:justify-end">
            {qbUpdateStatus && (
              <span className="text-xs text-gray-500 whitespace-nowrap">{qbUpdateStatus}</span>
            )}
            {qbOn && (
              <button
                onClick={handleUpdateThisSoInQb}
                disabled={qbUpdateBusy}
                className="text-xs px-3 py-1.5 bg-white border border-[#4B5563] text-[#4B5563] hover:bg-gray-50 rounded inline-flex items-center gap-1 disabled:opacity-50 whitespace-nowrap"
                title="Push this PO's current data (dates, memo, lines) onto its existing QB Sales Order — never creates one"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${qbUpdateBusy ? "animate-spin" : ""}`} />
                {qbUpdateBusy ? "Updating…" : "Update in QB"}
              </button>
            )}
            <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-xl px-2 max-md:p-2">
              ×
            </button>
          </div>
        </div>

        {/* PO-level summary tiles */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3 p-4 border-b bg-gray-50">
          <div>
            <div className="text-xs text-gray-500 uppercase tracking-wider">PO silver lock</div>
            <input
              type="number"
              value={silverLock != null ? silverLock.toFixed(2) : ""}
              onChange={(e) => setSilverLockOverride(Number(e.target.value) || null)}
              className="input text-xl font-semibold text-gray-900 w-full mt-1"
              step="0.01"
            />
            <div className="text-xs text-gray-500 mt-1">
              detected: {detectedLocks.silver ? `$${detectedLocks.silver.toFixed(2)}` : "—"}
              {silverLockOverride != null && (
                <button
                  onClick={() => setSilverLockOverride(null)}
                  className="ml-2 text-blue-600 hover:underline"
                >
                  reset
                </button>
              )}
            </div>
          </div>
          <div>
            <div className="text-xs text-gray-500 uppercase tracking-wider">PO gold lock</div>
            <input
              type="number"
              value={goldLock != null ? goldLock.toFixed(2) : ""}
              onChange={(e) => setGoldLockOverride(Number(e.target.value) || null)}
              className="input text-xl font-semibold text-gray-900 w-full mt-1"
              step="0.01"
            />
            <div className="text-xs text-gray-500 mt-1">
              detected: {detectedLocks.gold ? `$${detectedLocks.gold.toFixed(2)}` : "—"}
              {goldLockOverride != null && (
                <button
                  onClick={() => setGoldLockOverride(null)}
                  className="ml-2 text-blue-600 hover:underline"
                >
                  reset
                </button>
              )}
            </div>
          </div>
          <div>
            <div className="text-xs text-gray-500 uppercase tracking-wider">Data confidence</div>
            <div
              className={`text-xl font-semibold ${
                summary.confidence == null
                  ? "text-gray-400"
                  : summary.confidence >= 90
                  ? "text-green-600"
                  : summary.confidence >= 70
                  ? "text-amber-600"
                  : "text-red-600"
              }`}
            >
              {summary.confidence != null ? `${summary.confidence.toFixed(0)}%` : "—"}{" "}
              <span className="text-sm text-gray-500">{summary.confidenceLabel}</span>
            </div>
            <div className="text-xs text-gray-500">
              {summary.matched}/{summary.total} clean · {summary.mismatched} mismatch · ±${summary.dollarGap.toFixed(2)} total gap
            </div>
          </div>
          <div>
            <div className="text-xs text-gray-500 uppercase tracking-wider">Original total</div>
            <div className="text-xl font-semibold text-gray-900">{dollar(summary.oldTotal)}</div>
          </div>
          <div>
            <div className="text-xs text-gray-500 uppercase tracking-wider">New total</div>
            <div className="text-xl font-semibold text-gray-900">{dollar(summary.newTotal)}</div>
            <div
              className={`text-xs ${
                summary.delta >= 0 ? "text-green-600" : "text-red-600"
              }`}
            >
              {summary.delta >= 0 ? "+" : ""}
              {dollar(summary.delta)} vs original
            </div>
          </div>
        </div>

        {/* Metal lock context: ±5 days around PO date (collapsible) */}
        {po.po_date && (
          <div className="border-b">
            <button
              onClick={() => setShowLockHistory((v) => !v)}
              className="w-full px-4 py-2 text-left text-xs font-medium text-gray-600 hover:bg-gray-50 flex items-center justify-between"
            >
              <span>
                Metal lock context · 10 days before/after {po.po_date}
                {lockHistory.length > 0 && (
                  <span className="text-gray-400 ml-2">({lockHistory.length} days)</span>
                )}
              </span>
              <span className="text-gray-400">{showLockHistory ? "▾ hide" : "▸ show"}</span>
            </button>
            {showLockHistory && (
              <div className="px-4 pb-3">
                {lockHistory.length === 0 ? (
                  <div className="text-xs text-gray-500 italic">
                    No metal lock records for this date range. Add them on /metal-locks.
                  </div>
                ) : (
                  <table className="text-xs w-full max-w-lg">
                    <thead className="text-gray-500 uppercase tracking-wider">
                      <tr>
                        <th className="text-left py-1">Date</th>
                        <th className="text-left py-1">Day</th>
                        <th className="text-right py-1">Silver $/oz</th>
                        <th className="text-right py-1">Gold $/oz</th>
                      </tr>
                    </thead>
                    <tbody>
                      {lockHistory.map((r) => {
                        const isOrderDate = r.date === po.po_date;
                        // Parse YYYY-MM-DD as local date (avoid UTC shift)
                        const [yy, mm, dd] = r.date.split("-").map(Number);
                        const dayName = new Date(yy, mm - 1, dd).toLocaleDateString("en-US", { weekday: "short" });
                        const isWeekend = dayName === "Sat" || dayName === "Sun";
                        return (
                          <tr
                            key={r.date}
                            className={
                              isOrderDate
                                ? "bg-amber-50 font-semibold text-gray-900"
                                : isWeekend
                                ? "text-gray-400"
                                : "text-gray-700"
                            }
                          >
                            <td className="font-mono py-0.5">
                              {r.date}
                              {isOrderDate && (
                                <span className="ml-2 text-amber-700 text-[10px] uppercase">
                                  order date
                                </span>
                              )}
                            </td>
                            <td className="py-0.5">{dayName}</td>
                            <td className="text-right py-0.5">
                              {r.silver_lock != null ? `$${Number(r.silver_lock).toFixed(2)}` : "—"}
                            </td>
                            <td className="text-right py-0.5">
                              {r.gold_lock != null ? `$${Number(r.gold_lock).toFixed(2)}` : "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            )}
          </div>
        )}

        {/* Re-bill controls */}
        <div className="p-4 border-b flex flex-wrap items-end gap-3">
          <div>
            <label className="block text-xs text-gray-600 mb-1">
              Lock date
              <span className="text-gray-400 ml-1">(fills silver/gold)</span>
            </label>
            <input
              type="date"
              value={lockDate}
              onChange={(e) => {
                setLockDate(e.target.value);
                saveLockDate(e.target.value);
              }}
              className="input w-40"
            />
          </div>
          <div>
            <label className="block text-xs text-gray-600 mb-1">New silver $/oz</label>
            <input
              type="number"
              value={newSilver}
              onChange={(e) => setNewSilver(Number(e.target.value) || 0)}
              className="input w-32"
              step="0.01"
            />
          </div>
          <div>
            <label className="block text-xs text-gray-600 mb-1">New gold $/oz</label>
            <input
              type="number"
              value={newGold}
              onChange={(e) => setNewGold(Number(e.target.value) || 0)}
              className="input w-32"
              step="0.01"
            />
          </div>
          <div>
            <label
              className="flex items-center gap-1.5 text-xs text-gray-600 mb-1 cursor-pointer select-none"
              title={`Bill capped at ${MAX_OVER_SIGNET_PCT}% over Signet's PO price per line`}
            >
              <input
                type="checkbox"
                checked={upchargeOn}
                onChange={(e) => {
                  const on = e.target.checked;
                  setUpchargeOn(on);
                  saveUpcharge(on ? Number(upchargeInput) || DEFAULT_REBILL_UPCHARGE_PCT : 0);
                }}
              />
              Add upcharge % <span className="text-gray-400">(max {MAX_OVER_SIGNET_PCT}% over Signet)</span>
            </label>
            <input
              type="number"
              value={upchargeInput}
              disabled={!upchargeOn}
              onChange={(e) => setUpchargeInput(Number(e.target.value) || 0)}
              onBlur={(e) => upchargeOn && saveUpcharge(Number(e.target.value) || 0)}
              className={`input w-24 ${upchargeOn ? "" : "opacity-50"}`}
              step="0.1"
              min="0"
            />
          </div>
          {isReverse && (
            <div>
              <label className="block text-xs text-gray-600 mb-1">Rebill baseline</label>
              <div className="flex gap-1 text-xs">
                <button
                  onClick={() => setBaselineMode("signet")}
                  className={`px-2 py-1.5 rounded border ${
                    baselineMode === "signet"
                      ? "bg-[#C5A572] text-white border-[#C5A572]"
                      : "bg-white text-gray-700 border-gray-300"
                  }`}
                >
                  Signet's price
                </button>
                <button
                  onClick={() => setBaselineMode("ssp")}
                  className={`px-2 py-1.5 rounded border ${
                    baselineMode === "ssp"
                      ? "bg-[#C5A572] text-white border-[#C5A572]"
                      : "bg-white text-gray-700 border-gray-300"
                  }`}
                >
                  Our SSP data
                </button>
              </div>
            </div>
          )}
          <div className="ml-auto max-md:ml-0 max-md:w-full">
            <button
              onClick={handleDownloadCSV}
              className="px-4 py-2 bg-[#C5A572] hover:bg-[#B89660] text-white rounded text-sm flex items-center gap-2 max-md:w-full max-md:justify-center"
            >
              <Download className="w-4 h-4" />
              Download CSV
            </button>
          </div>
        </div>

        {/* Lines table */}
        {loading ? (
          <div className="p-8 text-center text-gray-500">loading...</div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-left text-xs uppercase tracking-wider text-gray-500">
                <tr>
                  <th className="px-3 py-2">SKU</th>
                  <th className="px-3 py-2">Style #</th>
                  <th className="px-3 py-2">Metal</th>
                  <th className="px-3 py-2 text-right">Qty</th>
                  <th className="px-3 py-2 text-right">Signet Unit</th>
                  <th className="px-3 py-2 text-right">Predicted (ours)</th>
                  <th className="px-3 py-2 text-right">Signet vs Ours</th>
                  <th className="px-3 py-2 text-right">Implied $/oz</th>
                  <th className="px-3 py-2 text-center">Reconcile</th>
                  <th className="px-3 py-2 text-right">New Unit</th>
                  <th className="px-3 py-2 text-right">Δ Unit</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {reconciled.map((r) => {
                  const rowLock = r.metal ? lockForLine(r.metal.metalType) : null;
                  const impliedPct =
                    rowLock != null && r.impliedRate != null
                      ? ((r.impliedRate - rowLock) / rowLock) * 100
                      : null;
                  return (
                    <tr key={r.line.id} className="hover:bg-gray-50">
                      <td className="px-3 py-2 font-mono">{r.line.sku_number || "—"}</td>
                      <td className="px-3 py-2 font-mono">{r.line.vendor_style_number || "—"}</td>
                      <td className="px-3 py-2 text-xs text-gray-600">
                        {r.metal ? `${r.metal.metalType} ${r.metal.karat ?? ""}`.trim() : "?"}
                      </td>
                      <td className="px-3 py-2 text-right">{r.line.quantity ?? "—"}</td>
                      <td className="px-3 py-2 text-right">{dollar(r.line.unit_price)}</td>
                      <td className="px-3 py-2 text-right text-gray-700">
                        {dollar(r.predictedAtLock)}
                      </td>
                      <td
                        className={`px-3 py-2 text-right ${
                          r.signetVsOurs == null
                            ? ""
                            : Math.abs(r.signetVsOurs) < 0.05
                            ? "text-gray-500"
                            : r.signetVsOurs > 0
                            ? "text-green-600"
                            : "text-red-600"
                        }`}
                      >
                        {r.signetVsOurs == null
                          ? "—"
                          : `${r.signetVsOurs >= 0 ? "+" : ""}${dollar(r.signetVsOurs)}`}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {isFixedNoMetalLock(r.sku) ? (
                          <span
                            className="text-xs text-gray-500"
                            title="Fixed no metal lock — no metal exposure. Billed at Signet's PO unit price (their adder already in it) x upcharge; no cost sheet, so there is no lock to imply."
                          >
                            fixed
                          </span>
                        ) : r.impliedRate ? (
                          `$${r.impliedRate.toFixed(2)}`
                        ) : (
                          "—"
                        )}
                        {impliedPct != null && Math.abs(impliedPct) > 0.01 && (
                          <span
                            className={`block text-xs ${
                              Math.abs(impliedPct) < 1 ? "text-gray-500" : "text-red-500"
                            }`}
                          >
                            {impliedPct >= 0 ? "+" : ""}
                            {pct(impliedPct)} vs lock
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-center">
                        {!r.sku ? (
                          <span className="text-xs text-amber-600 inline-flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" /> no match
                          </span>
                        ) : r.reconcile === true ? (
                          <span className="text-xs text-green-600 inline-flex items-center gap-1">
                            <CheckCircle2 className="w-3 h-3" /> ok
                          </span>
                        ) : r.sku?.known_issue ? (
                          <span className="relative inline-block">
                            <button
                              type="button"
                              onClick={() => setOpenIssue(openIssue === r ? null : r)}
                              className="text-xs text-amber-600 inline-flex items-center gap-1 underline decoration-dotted cursor-pointer"
                            >
                              <AlertTriangle className="w-3 h-3" /> known issue
                            </button>
                            {openIssue === r && (
                              <div className="absolute z-50 right-0 top-5 w-64 max-md:w-56 max-md:max-w-[75vw] p-2 bg-amber-50 border border-amber-300 rounded shadow-lg text-left text-xs text-amber-900 whitespace-normal">
                                {r.sku.known_issue_exact
                                  ? r.sku.known_issue
                                  : "Known issue — flagged; root cause not confirmed to the penny yet"}
                              </div>
                            )}
                          </span>
                        ) : (
                          <span className="text-xs text-red-600 inline-flex items-center gap-1">
                            <AlertTriangle className="w-3 h-3" /> mismatch
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {dollar(r.newBill)}
                        {r.flooredToSignet && (
                          <span
                            className="text-amber-600 cursor-help"
                            title="Floored to Signet's billed price (their number was higher than our computed bill)"
                          >
                            *
                          </span>
                        )}
                        {r.cappedToSignet && (
                          <span
                            className="text-blue-600 cursor-help"
                            title={`Capped at ${MAX_OVER_SIGNET_PCT}% over Signet's PO price`}
                          >
                            ^
                          </span>
                        )}
                      </td>
                      <td
                        className={`px-3 py-2 text-right ${
                          r.deltaPerUnit == null
                            ? ""
                            : r.deltaPerUnit > 0
                            ? "text-green-600"
                            : "text-red-600"
                        }`}
                      >
                        {r.deltaPerUnit == null
                          ? "—"
                          : `${r.deltaPerUnit >= 0 ? "+" : ""}${dollar(r.deltaPerUnit)}`}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}

        <div className="p-4 border-t flex justify-end">
          <button
            onClick={onClose}
            className="px-4 py-2 text-sm text-gray-700 hover:bg-gray-100 rounded"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
