// Data + actions for the Signet AP page: loads the saved tables, pulls QB, handles the upload,
// and holds every Supabase write (deduction memo/dispute, issue memo/status, Compare notes).
import { useCallback, useEffect, useRef, useState } from "react";
import * as XLSX from "xlsx";
import { useSupabase } from "../SupaBaseProvider";
import { useAlert } from "../Alerts/AlertContext";
import { useGenericStore } from "../../store/VendorStore";
import { QB_ECOM_CUSTOMER, fetchQbArTxns, fetchQbPayments, findCreditMemo, findInvoice, findPayment, isQbEnabled, isUnknownOutcome, postPayment, postSignetDocument, updateCreditMemoMemo } from "../../utils/qbClient";
import { creditRefsToLookUp, idempotencyKeyForPayment, isRunPosted, paymentLogText, savedFieldsAfterPayment } from "../../utils/signetQbPayment";
import { memoEditSaved, AUTO_CAP, autoCmNumber, buildCreditMemoPayload, duplicateState, groupSkipped, idempotencyKeyFor, planAutoPost, runAutoPost, savedFieldsAfterCreate, txnIdOf } from "../../utils/signetQbPost";
import {
  parseSignetExport, diffSignetRows, derivePaymentRuns, deriveDeductions, planDeductionWrites, planRunWrites, addDays, qbInvoicesFrom, qbWindowStart, splitByDataStart, DATA_START, applyDataStart, isAdjustmentRow,
} from "../../utils/signetAp";
import { adjustmentOf } from "../../utils/signetRef";
import { statusChange } from "../../utils/signetApView";

export const QB_PULL_DAYS = 400; // coverage: Signet lines posted since DATA_START are compared
export const QB_PULL_BUFFER_DAYS = 180; // the QB pull starts this far before DATA_START: Signet posts some invoices months after the QB invoice date
export const QB_DAYS = 150; // how far back the QB pull reaches (Signet lines older than this aren't compared)
export const localToday = () => new Date().toLocaleDateString("en-CA");

const PAGE = 1000;
async function fetchAll(supabase, table, order) {
  const all = [];
  for (let off = 0; ; off += PAGE) {
    const { data, error } = await supabase.from(table).select("*").order(order).range(off, off + PAGE - 1);
    if (error) throw new Error(`${table}: ${error.message}`);
    all.push(...data);
    if (data.length < PAGE) break;
  }
  return all;
}
const num = (v) => (v == null ? v : Number(v));
const normRow = (r) => ({ ...r, amount: num(r.amount), disc1_pct: num(r.disc1_pct), disc2_pct: num(r.disc2_pct) });
const normDed = (r) => ({ ...r, amount: num(r.amount) });
const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

export default function useSignetAp() {
  const { supabase, session } = useSupabase();
  const { showAlert } = useAlert();
  const settings = useGenericStore((s) => s.getEntity("settings"));
  const err = useCallback((m) => showAlert(m, { variant: "error" }), [showAlert]);
  const who = session?.user?.email ?? null;
  const [data, setData] = useState({ rows: [], runs: [], deductions: [], notes: {}, loaded: false });
  const [qb, setQb] = useState({ status: "idle", invoices: null, error: null, payments: null });
  const [busy, setBusy] = useState("");
  const [autoPrompt, setAutoPrompt] = useState(null); // plan waiting for the "Post / Skip this time" answer
  const [autoResult, setAutoResult] = useState(null);
  const [autoBusy, setAutoBusy] = useState(false);
  const autoAfterUpload = useRef(null);
  const qbTried = useRef(false);

  const load = useCallback(async () => {
    if (!supabase) return;
    try {
      const [rows, runs, deductions, notes] = await Promise.all([
        fetchAll(supabase, "signet_ap_rows", "vim_invoice"), fetchAll(supabase, "signet_payment_runs", "sap_payment_no"),
        fetchAll(supabase, "signet_deductions", "vim_invoice"), fetchAll(supabase, "invoice_match_notes", "note_key"),
      ]);
      const f = applyDataStart(rows.map(normRow), deductions.map(normDed)); // nothing before DATA_START, even if old rows are in the DB
      setData({
        rows: f.rows, runs, deductions: f.deductions, loaded: true,
        notes: Object.fromEntries(notes.map((n) => [n.note_key, { note: n.note ?? "", status: n.status ?? "", linked_ref: n.linked_ref ?? "", issue_status: n.issue_status ?? "" }])),
      });
    } catch (e) {
      err(`Couldn't load Signet data (have the migrations been run?): ${e.message}`);
      setData((d) => ({ ...d, loaded: true }));
    }
  }, [supabase, err]);
  useEffect(() => { load(); }, [load]);

  // Payments and open balances go onto the saved copy separately from the invoices, so one failing never loses the other.
  const saveQbPart = useCallback(async (patch) => {
    const { error } = await supabase.from("signet_qb_snapshot").update(patch).eq("id", 1);
    if (error) console.warn("Couldn't save the QuickBooks copy:", error.message);
  }, [supabase]);
  // Payments already entered in QuickBooks (read-only GET /payments, same window). A failure here leaves payments = null,
  // which blocks "Approve and post" (we can't rule out a duplicate) but never breaks the invoice pull.
  const loadQbPayments = useCallback(async () => {
    const today = localToday();
    try {
      const res = await fetchQbPayments({ settings, dateFrom: qbWindowStart(today, QB_DAYS), dateTo: today });
      if (res.skipped) return null;
      setQb((q) => ({ ...q, payments: res.rows, paymentsError: null }));
      saveQbPart({ payments: res.rows });
      return res.rows;
    } catch (e) {
      setQb((q) => ({ ...q, paymentsError: e.message })); // the saved list stays on screen; posting re-checks QuickBooks itself
      return null;
    }
  }, [settings, saveQbPart]);
  // Open balance in QuickBooks of each invoice an ADJ line tops up (read-only GET /invoices?ref_number=). A handful of lookups.
  const [qbBalances, setQbBalances] = useState(() => new Map());
  const adjKey = (data.rows || []).filter(isAdjustmentRow).map((r) => adjustmentOf(r.vendor_invoice).base).sort().join(",");
  useEffect(() => {
    if (!adjKey || qb.status !== "ok") return undefined;
    let dead = false;
    (async () => {
      const m = new Map();
      for (const base of adjKey.split(",")) {
        try { const inv = await findInvoice(base); if (inv) m.set(base, { balance: Number(inv.balance), total: Number(inv.total) }); } catch { /* stays "looking up" */ }
      }
      if (!dead && m.size) { setQbBalances(m); saveQbPart({ balances: [...m] }); }
    })();
    return () => { dead = true; };
  }, [adjKey, qb.status, saveQbPart]);
  // The last good pull is saved (one row), so the page opens from it and never goes blank when QB is unreachable.
  useEffect(() => {
    if (!supabase) return;
    (async () => {
      const { data: snap, error } = await supabase.from("signet_qb_snapshot").select("*").eq("id", 1).maybeSingle();
      if (error || !snap) return; // table not created yet, or nothing saved
      setQb((q) => (q.pulledAt ? q : { ...q, invoices: snap.invoices, payments: q.payments || snap.payments || null, ecom: new Map((snap.ecom || []).map((x) => [x.num, x])), pulledAt: snap.pulled_at }));
      if (snap.balances) setQbBalances((m) => (m.size ? m : new Map(snap.balances)));
    })();
  }, [supabase]);
  const saveQbSnapshot = useCallback(async (invoices, ecom, pulledAt) => {
    if (!invoices.length) return; // never replace a good copy with an empty pull
    const row = { id: 1, invoices, pulled_at: pulledAt, pulled_by: who, ...(ecom ? { ecom } : {}) };
    const { error } = await supabase.from("signet_qb_snapshot").upsert(row);
    if (error) console.warn("Couldn't save the QuickBooks copy:", error.message);
  }, [supabase, who]);
  const fetchQb = useCallback(async () => {
    if (!isQbEnabled(settings)) return setQb((q) => ({ ...q, status: "off", error: null }));
    setQb((q) => ({ ...q, status: "loading", error: null }));
    try {
      const today = localToday();
      const res = await fetchQbArTxns({ settings, dateFrom: addDays(DATA_START, -QB_PULL_BUFFER_DAYS), dateTo: today }); // matched by invoice number, so the QB invoice date may be well before the Signet posting date
      const invoices = qbInvoicesFrom(res.rows), pulledAt = new Date().toISOString();
      let ecomList = null;
      setQb((q) => ({ ...q, status: "ok", invoices, pulledAt, error: null }));
      // Dropship / ecom invoices live under a second QB customer (ECOM ZALES). Only used to answer "is this number in QB?",
      // so a failure here just leaves those numbers unchecked as before.
      try {
        const ec = await fetchQbArTxns({ settings, dateFrom: addDays(DATA_START, -QB_PULL_BUFFER_DAYS), dateTo: today, entity: QB_ECOM_CUSTOMER });
        ecomList = qbInvoicesFrom(ec.rows);
        setQb((q) => ({ ...q, ecom: new Map(ecomList.map((x) => [x.num, x])) }));
      } catch { /* leave ecom as it was */ }
      await saveQbSnapshot(invoices, ecomList, pulledAt);
      await loadQbPayments();
    } catch (e) {
      setQb((q) => ({ ...q, status: "error", error: e.message })); // keep the saved invoices
      err(`QuickBooks: ${e.message} (needs the office network). Signet-only parts still work.`);
    }
  }, [settings, err, loadQbPayments, saveQbSnapshot]);
  useEffect(() => { // pull QB once, automatically, when the saved data is in and QB is on
    if (data.loaded && settings && !qbTried.current) { qbTried.current = true; fetchQb(); }
  }, [data.loaded, settings, fetchQb]);

  // ── upload: parse → diff/upsert rows → write changes → derive runs + deductions (never clobber user fields) ──
  const upload = async (file) => {
    setBusy("upload");
    try {
      const wb = XLSX.read(await file.arrayBuffer(), { cellDates: true });
      const raw = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { raw: true, defval: "" });
      if (!raw.length || !("Vim Invoice#" in raw[0])) throw new Error("This doesn't look like the Signet export (no Vim Invoice# column).");
      const parsed = parseSignetExport(raw);
      const { kept, skipped: tooOld } = splitByDataStart(parsed.rows);
      if (!kept.length) throw new Error(`No lines on or after the data start date (${DATA_START}).`);
      const now = new Date().toISOString();
      const existing = (await fetchAll(supabase, "signet_ap_rows", "vim_invoice")).map(normRow);
      const d = diffSignetRows(kept, existing, now);
      const must = (r, what) => { if (r.error) throw new Error(`${what}: ${r.error.message}`); };
      for (const c of chunks(d.inserts, 500)) must(await supabase.from("signet_ap_rows").upsert(c), "Saving new Signet lines");
      for (const c of chunks(d.updates, 500)) must(await supabase.from("signet_ap_rows").upsert(c), "Saving changed Signet lines");
      for (const c of chunks(d.touched, 300)) must(await supabase.from("signet_ap_rows").update({ last_seen_at: now }).in("vim_invoice", c), "Marking lines seen");
      for (const c of chunks(d.changes, 500)) must(await supabase.from("signet_ap_changes").insert(c), "Saving change history");

      const fresh = applyDataStart((await fetchAll(supabase, "signet_ap_rows", "vim_invoice")).map(normRow)).rows;
      const [exRuns, exDed, noteRows] = await Promise.all([
        fetchAll(supabase, "signet_payment_runs", "sap_payment_no"), fetchAll(supabase, "signet_deductions", "vim_invoice"), fetchAll(supabase, "invoice_match_notes", "note_key"),
      ]);
      const runPlan = planRunWrites(derivePaymentRuns(fresh), exRuns);
      for (const c of chunks(runPlan.upserts, 500)) must(await supabase.from("signet_payment_runs").upsert(c), "Saving payment runs");
      const plan = planDeductionWrites(deriveDeductions(fresh), exDed.map(normDed), { notes: Object.fromEntries(noteRows.map((n) => [n.note_key, n])), now });
      for (const c of chunks(plan.inserts, 500)) must(await supabase.from("signet_deductions").insert(c), "Saving new chargebacks");
      for (const c of chunks(plan.updates, 500)) must(await supabase.from("signet_deductions").upsert(c), "Updating chargebacks");
      for (const c of chunks(plan.logs, 500)) must(await supabase.from("signet_deduction_log").insert(c), "Saving log");
      await load();
      showAlert(`Signet export: ${d.inserts.length} new, ${d.updates.length} changed, ${d.touched.length} unchanged lines${parsed.skipped ? `, ${parsed.skipped} skipped (no Vim Invoice#)` : ""}${tooOld.length ? `, ${tooOld.length} skipped (before ${DATA_START})` : ""}. ${plan.inserts.length} new chargebacks.`);
      autoAfterUpload.current?.(); // only asks: "Post N chargebacks?" when there are eligible ones (no-op if QB is off)
    } catch (e) {
      err(`Upload failed: ${e.message}`);
    } finally {
      setBusy("");
    }
  };

  // ── chargebacks (signet_deductions): memo + dispute, applied to every row in a PO group; each click is logged ──
  const patchDeductions = async (items, patch, logOf) => {
    const vims = items.map((x) => x.vim_invoice), at = new Date().toISOString();
    setData((s) => ({ ...s, deductions: s.deductions.map((x) => (vims.includes(x.vim_invoice) ? { ...x, ...patch } : x)) }));
    for (const c of chunks(vims, 200)) {
      const { error } = await supabase.from("signet_deductions").update({ ...patch, updated_at: at }).in("vim_invoice", c);
      if (error) { err(`Couldn't save: ${error.message}`); return load(); }
    }
    const logs = items.map((x) => ({ vim_invoice: x.vim_invoice, who, at, ...logOf(x) }));
    for (const c of chunks(logs, 500)) {
      const { error } = await supabase.from("signet_deduction_log").insert(c);
      if (error) err(`Saved, but couldn't write the log: ${error.message}`);
    }
  };
  // Dispute works from New or Done (a closed / added-to-QB row we now contest); "Back to New" takes it back.
  const disputeDeductions = (items) => patchDeductions(items, statusChange(items[0], "disputed").patch, (x) => statusChange(x, "disputed").log);
  const undisputeDeductions = (items) => patchDeductions(items, statusChange(items[0], "new").patch, (x) => statusChange(x, "new").log);
  // "Mark done" by hand: status -> done with no done_reason (the DB only allows repaid/added_to_qb/history, so no migration);
  // the log line says it was by hand and whether it was in QuickBooks.
  const markDone = (items) => patchDeductions(items, { status: "done", done_reason: null }, (x) => ({ from_value: x.status, to_value: `done (marked done by hand${x.qb_cm_ref || x.qb_txn_id ? `, in QuickBooks ${x.qb_cm_ref || ""}`.trimEnd() : ", not in QuickBooks"})` }));
  // Repaid is a person's click only (an upload never sets it). done_reason "repaid" is what the Repaid tab lists.
  const markRepaid = (items) => patchDeductions(items, { status: "done", done_reason: "repaid" }, (x) => ({ from_value: x.status, to_value: "repaid (marked by hand)" }));
  const setReason = (items, reason) => patchDeductions(items, { reason, reason_by: who, reason_at: new Date().toISOString() }, (x) => ({ from_value: `reason: ${x.reason || "default"}`, to_value: `reason: ${reason}` }));
  const setConfidence = (items, value) => patchDeductions(items, { memo_confidence: value || null }, (x) => ({ from_value: `how sure: ${x.memo_confidence || "none"}`, to_value: `how sure: ${value || "none"}` }));
  const saveDeductionNote = (items, note) => patchDeductions(items, { note: note || null }, (x) => ({ from_value: `note: ${(x.note || "").slice(0, 300)}`, to_value: `note: ${note.slice(0, 300)}` }));

  // ── QuickBooks: credit memo per chargeback / invoice per repayment. DRY RUN unless the confirm click calls createInQb. ──
  const qbEnabled = isQbEnabled(settings);
  const previewQb = useCallback((kind, payload) => postSignetDocument(kind, payload, { settings, dryRun: true }), [settings]);
  const createInQb = async (kind, d, payload, _rp, { by } = {}) => {
    const number = payload.ref_number, label = kind === "so" ? "invoice" : "credit memo";
    try {
      // Re-check right before writing: QuickBooks is the source of truth for "does this number exist".
      const existing = kind === "so" ? await findInvoice(number) : await findCreditMemo(number);
      if (existing) return { ok: false, message: `QuickBooks already has ${label} ${number}. Nothing was created.` };
      const created = await postSignetDocument(kind, payload, { settings, dryRun: false, idempotencyKey: idempotencyKeyFor(kind, number) });
      if (created?.skipped) return { ok: false, message: "The QuickBooks integration is off in Settings." };
      const txnId = txnIdOf(created), at = new Date().toISOString();
      const fields = savedFieldsAfterCreate(kind, { number, txnId: txnId || null, who: by || who, at, memo: payload.memo });
      setData((s) => ({ ...s, deductions: s.deductions.map((x) => (x.vim_invoice === d.vim_invoice ? { ...x, ...fields } : x)) }));
      let saveError = "";
      const up = await supabase.from("signet_deductions").update({ ...fields, updated_at: at }).eq("vim_invoice", d.vim_invoice);
      if (up.error) saveError = up.error.message;
      const lg = await supabase.from("signet_deduction_log").insert({
        vim_invoice: d.vim_invoice, who: by || who, at, from_value: kind === "so" ? "repayment" : d.status,
        to_value: kind === "so" ? `repayment added to QB as invoice ${number}` : `done (added to QB as credit memo ${number})`,
      });
      if (lg.error && !saveError) saveError = `log: ${lg.error.message}`;
      return { ok: true, number, txnId, saveError };
    } catch (e) {
      if (isUnknownOutcome(e)) return { ok: false, unknown: true, message: `QuickBooks did not answer in time. ${label} ${number} may or may not have been created. Check QuickBooks for ${number} before trying again.` };
      return { ok: false, message: e.message };
    }
  };

  // ── Approve and post: ONE QuickBooks payment per SAP Payment#. Manual, one run at a time (never automatic).
  //    Dialog: look up the credit memos -> plan -> dry run -> explicit click -> createPaymentInQb (re-checks QB first). ──
  const lookUpCreditMemos = async (lines, deductions) => {
    const m = new Map();
    for (const ref of creditRefsToLookUp(lines, deductions)) {
      const cm = await findCreditMemo(ref);
      if (cm) m.set(ref, cm);
    }
    return m;
  };
  const previewPayment = useCallback((payload) => postPayment(payload, { settings, dryRun: true }), [settings]);
  const createPaymentInQb = async (run, plan, payload, { by } = {}) => {
    const number = plan.sap_payment_no;
    try {
      const fresh = (data.runs || []).find((r) => r.sap_payment_no === number);
      if (isRunPosted(fresh || run)) return { ok: false, message: `Payment ${number} is already posted to QuickBooks. Nothing was created.` };
      // Re-check right before writing: QuickBooks is the source of truth for "does this payment number exist".
      const existing = await findPayment(number, payload.customer);
      if (existing) return { ok: false, message: `QuickBooks already has a payment ${number}. Nothing was created.` };
      const created = await postPayment(payload, { settings, dryRun: false, idempotencyKey: idempotencyKeyForPayment(number) });
      if (created?.skipped) return { ok: false, message: "The QuickBooks integration is off in Settings." };
      const txnId = created?.txn_id || created?.TxnID || "", at = new Date().toISOString();
      const fields = savedFieldsAfterPayment({ ref: number, txnId, amount: Number(payload.amount), who: by || who, at });
      setData((st) => ({ ...st, runs: st.runs.map((r) => (r.sap_payment_no === number ? { ...r, ...fields } : r)) }));
      let saveError = "";
      const up = await supabase.from("signet_payment_runs").update(fields).eq("sap_payment_no", number);
      if (up.error) saveError = up.error.message;
      const lg = await supabase.from("signet_ap_changes").insert({ vim_invoice: `payment:${number}`, field: "qb_payment", old_value: run.status || "new", new_value: paymentLogText(plan, number), changed_at: at });
      if (lg.error && !saveError) saveError = `log: ${lg.error.message}`;
      return { ok: true, number, txnId, saveError };
    } catch (e) {
      // A timeout means QuickBooks MAY have created it: do not mark the run posted, tell the user to look.
      if (isUnknownOutcome(e)) return { ok: false, unknown: true, message: `QuickBooks did not answer in time. Payment ${number} may or may not have been created. Check QuickBooks for payment ${number} before trying again.` };
      return { ok: false, message: e.status === 404 && /not found/i.test(String(e.message)) && !e.detail ? "The QuickBooks connector doesn't know this request (too old: needs 0.13.2)." : e.message };
    }
  };

  // ── Edit the memo of a credit memo already in QuickBooks (memo == description). Dry run first, explicit confirm. ──
  const loadCmForMemo = async (d) => {
    const cm = await findCreditMemo(d.qb_cm_ref);
    return cm ? { txnId: d.qb_txn_id || cm.txn_id, memo: cm.memo || "", ref: cm.ref_number } : null;
  };
  const previewMemoEdit = useCallback((txnId, memo) => updateCreditMemoMemo(txnId, memo, { settings, dryRun: true }), [settings]);
  const updateMemoInQb = async (d, txnId, memo, expectedEditSequence) => {
    try {
      const res = await updateCreditMemoMemo(txnId, memo, { settings, dryRun: false, expectedEditSequence });
      if (res?.skipped) return { ok: false, message: "The QuickBooks integration is off in Settings." };
      const at = new Date().toISOString(), s = memoEditSaved(d, memo, { who, at });
      setData((st) => ({ ...st, deductions: st.deductions.map((x) => (x.vim_invoice === d.vim_invoice ? { ...x, note: s.patch.note } : x)) }));
      let saveError = "";
      const up = await supabase.from("signet_deductions").update(s.patch).eq("vim_invoice", d.vim_invoice);
      if (up.error) saveError = up.error.message;
      const lg = await supabase.from("signet_deduction_log").insert(s.log);
      if (lg.error && !saveError) saveError = `log: ${lg.error.message}`;
      return { ok: true, saveError };
    } catch (e) {
      if (isUnknownOutcome(e)) return { ok: false, unknown: true, message: `QuickBooks did not answer in time. The memo may or may not have changed. Check credit memo ${d.qb_cm_ref} in QuickBooks before trying again.` };
      return { ok: false, error: e };
    }
  };

  // ── AUTO-POST after an upload (OFF unless switched on). Same safe path as the manual dialog:
  //    dry run -> must be valid with no duplicate -> re-check QB -> create with key cm:{ref} -> save ids + log.
  //    The first failure or unknown outcome stops the batch. Repayments are never auto-posted. ──
  const planNow = async () => {
    const [rows, deds] = await Promise.all([fetchAll(supabase, "signet_ap_rows", "vim_invoice"), fetchAll(supabase, "signet_deductions", "vim_invoice")]);
    const f = applyDataStart(rows.map(normRow), deds.map(normDed));
    const byVim = new Map(f.rows.map((r) => [r.vim_invoice, r]));
    const used = deds.map((x) => x.qb_cm_ref).filter(Boolean);
    const plan = planAutoPost(f.deductions, used, { cap: AUTO_CAP, postedOn: (x) => byVim.get(x.vim_invoice)?.posting_date, dataStart: DATA_START });
    return { plan, used };
  };
  const postOneAuto = async ({ item, number }, usedSet) => {
    let num = number;
    for (let tries = 0; tries < 6; tries++) {
      const b = buildCreditMemoPayload(item, item.note, { number: num });
      if (!b.ok) return { skip: true, message: b.errors.join("; ") };
      let res;
      try { res = await previewQb("cm", b.payload); } catch (e) { return { ok: false, message: `Dry run failed: ${e.message}` }; }
      if (res?.skipped) return { ok: false, message: "The QuickBooks integration is off in Settings." };
      const dup = duplicateState(res?.duplicate_check, "credit memo", num);
      if (dup.state === "duplicate") {
        if (item.type !== "late") return { skip: true, message: `${num} is already in QuickBooks, needs a look` };
        usedSet.add(num.toUpperCase()); // LP counter taken in QB: move to the next free one
        const nx = autoCmNumber(item, usedSet);
        if (nx.skip) return { skip: true, message: nx.skip };
        num = nx.number; usedSet.add(num.toUpperCase());
        continue;
      }
      if (dup.state !== "clear") return { ok: false, message: dup.message };
      if (!res?.valid) return { ok: false, message: `QuickBooks rejected the preview for ${num}: ${(res?.errors || []).join("; ")}` };
      return createInQb("cm", item, b.payload, null, { by: "auto (upload)" });
    }
    return { skip: true, message: "Couldn't find a free number" };
  };
  const runAuto = async ({ plan, used }) => {
    setAutoBusy(true);
    try {
      const usedSet = new Set([...used, ...plan.toPost.map((x) => x.number)].map((x) => String(x).toUpperCase()));
      const r = await runAutoPost(plan.toPost, (entry) => postOneAuto(entry, usedSet));
      const out = {
        posted: r.posted.map((x) => ({ number: x.result.number, reference: x.entry.item.reference, amount: x.entry.item.amount, saveError: x.result.saveError })),
        skippedLater: r.skippedLater.map((x) => ({ reference: x.entry.item.reference, reason: x.reason })),
        stopped: r.stoppedAt ? { reference: r.stoppedAt.entry.item.reference, number: r.stoppedAt.entry.number, message: r.stoppedAt.result.message, unknown: !!r.stoppedAt.result.unknown } : null,
        notAttempted: r.notAttempted.length, skipped: groupSkipped(plan.skipped), waiting: plan.waiting,
      };
      setAutoResult(out);
      const need = plan.skipped.length + out.skippedLater.length + (out.stopped ? 1 : 0) + out.notAttempted;
      showAlert(`Posted ${out.posted.length} to QuickBooks, ${need} need a look.`, out.stopped ? { variant: "error" } : undefined);
      await load();
    } catch (e) {
      err(`Auto-post failed: ${e.message}`);
    } finally {
      setAutoBusy(false);
    }
  };
  // Plan, then ask ("Post / Not now").
  const autoPostNow = async () => {
    if (!isQbEnabled(settings)) return;
    try {
      const planned = await planNow();
      if (!planned.plan.toPost.length) { setAutoResult({ posted: [], skippedLater: [], stopped: null, notAttempted: 0, skipped: [], waiting: planned.plan.waiting, empty: true }); return; }
      setAutoPrompt(planned); // nothing posts without the click on this question
    } catch (e) {
      err(`Auto-post couldn't start: ${e.message}`);
    }
  };
  autoAfterUpload.current = () => autoPostNow(); // always the latest closure (settings)
  const confirmAuto = async () => {
    const shown = autoPrompt;
    setAutoPrompt(null);
    if (!shown) return;
    const fresh = await planNow(); // data may have changed while the question was open
    if (fresh.plan.toPost.length !== shown.plan.toPost.length || fresh.plan.total !== shown.plan.total) { setAutoPrompt(fresh); return; }
    await runAuto(fresh);
  };

  // ── invoice issues + Compare notes (invoice_match_notes) ──
  const saveNoteRow = async (key, patch) => {
    const cur = { note: "", status: "", linked_ref: "", issue_status: "", ...data.notes[key], ...patch };
    setData((s) => ({ ...s, notes: { ...s.notes, [key]: cur } }));
    const { error } = await supabase.from("invoice_match_notes").upsert({
      note_key: key, note: cur.note, status: cur.status || null, linked_ref: cur.linked_ref || null, issue_status: cur.issue_status || null,
      updated_by: who, updated_at: new Date().toISOString(),
    });
    if (error) err(`Couldn't save: ${error.message}`);
  };
  const setNoteStatus = async (keys, status) => {
    const at = new Date().toISOString();
    setData((s) => { const n = { ...s.notes }; keys.forEach((k) => { n[k] = { note: "", ...n[k], status }; }); return { ...s, notes: n }; });
    const recs = keys.map((k) => ({ note_key: k, note: data.notes[k]?.note ?? "", status: status || null, updated_by: who, updated_at: at }));
    const { error } = await supabase.from("invoice_match_notes").upsert(recs);
    if (error) err(`Couldn't save status: ${error.message}`);
    return !error;
  };

  return { ...data, qb, qbBalances, fetchQb, busy, upload, reload: load, disputeDeductions, undisputeDeductions, markDone, markRepaid, setReason, setConfidence, saveDeductionNote, saveNoteRow, setNoteStatus, who, qbEnabled, previewQb, createInQb, loadCmForMemo, previewMemoEdit, updateMemoInQb, lookUpCreditMemos, loadQbPayments, previewPayment, createPaymentInQb, autoPost: { prompt: autoPrompt, result: autoResult, busy: autoBusy, runNow: () => autoPostNow(), confirm: confirmAuto, skip: () => setAutoPrompt(null), dismiss: () => setAutoResult(null) } };
}
