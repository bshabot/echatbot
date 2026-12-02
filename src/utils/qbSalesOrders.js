// src/utils/qbSalesOrders.js
//
// Orchestrates the Purchase Orders page's QuickBooks buttons on top of qbClient:
//   - createSalesOrdersForPos: create a QB Sales Order per selected Signet PO,
//     skipping (and reporting) any that already exist ("error out if it exists"
//     handled per-PO so one duplicate never aborts the batch). The payload is
//     built from a configurable mapping (see qbMapping.js) instead of a fixed
//     shape — settings.options.qbIntegration.mappings.salesOrderCreate, a
//     plain "QB Field,Source" text block edited on the Settings page.
//   - syncMemosFromQb: pull the live memos view from the connector and write
//     memos onto matching POs — same effect as the xlsx memo upload, sourced
//     from QuickBooks directly. Also flags any PO number that doesn't show up
//     in that report AT ALL (not just "no memo") as possibly missing from QB.
//   - updateSalesOrdersForPos: push the current PLM PO data onto an SO that's
//     ALREADY in QuickBooks. Never creates one — POs with no SO yet are
//     skipped and reported so you can "Create in QB" first. Like create, the
//     payload is built from a configurable mapping (see qbMapping.js) —
//     settings.options.qbIntegration.mappings.salesOrderUpdate, the same
//     Field,Source DSL as create, against the update field vocabulary (no
//     Customer; adds "manually closed"). A caller can also pass
//     priceOverridesByPoId (sku_number -> new price) to send a freshly
//     recomputed price — e.g. the rebill calculator's price at a newly
//     chosen lock date — INSTEAD of whatever the mapping's Price source
//     resolves to for that line (see POLinesView.jsx's
//     handleUpdateThisSoInQb, the only current caller that passes this).
//
// Everything here is GATED through qbClient — no QuickBooks calls happen unless
// the integration is turned ON in Settings.

import {
  createSalesOrder,
  ensureSalesOrderCreated,
  ensureSalesOrderUpdated,
  fetchMemosReport,
  fetchSalesOrders,
  fetchWriteResult,
  findSalesOrder,
  isQbEnabled,
  isUnknownOutcome,
  QbError,
  QB_SALES_ORDER_CUSTOMER,
  refreshQbTransportTuning,
} from "./qbClient";
import {
  buildSalesOrderCreatePayloadFromMapping,
  buildSalesOrderUpdatePayloadFromMapping,
  getSoCreateMappingText,
  getSoUpdateMappingText,
  SO_UPDATE_HEADER_FIELD_KEYS,
  SO_UPDATE_LINE_FIELD_KEYS,
} from "./qbMapping";
import { persistSyncResult, runPool, QB_SYNC_CONCURRENCY, trackQbProcess, capDetail } from "./qbSyncStatus";
import { useQbSyncJobStore } from "../store/QbSyncJobStore";

// ---------- "U <date>" update marker on the memo ----------
//
// Kevin 8/13: "in sales order if we update a record, can you update the
// memo to be U Date + what the memo is." Whenever a real change actually
// goes out to QuickBooks on an existing sales order (not just a no-op
// prepare/check), the memo gets stamped with "U <M/D>" so anyone glancing
// at the SO in QuickBooks — or the PLM's own memo column — can see it was
// touched by our update flow and when, without digging through sync_logs.
// It's pushed IN the same PATCH as the rest of the update (not a separate
// write), so it lands atomically with whatever else changed, and mirrors
// the existing "updated <date> <memo>" convention already used in the
// rebill xlsx export (see PurchaseOrders.jsx's exportMD).
//
// Replaces rather than stacks: re-stamping strips any prior "U <date> "
// this same marker wrote before prepending the new one, so a PO updated on
// several different days shows only the most recent date, not a growing
// trail of markers.
//
// Hardcoded here rather than added to the Settings mapping DSL — this is
// an internal bookkeeping convention, not something that should vary per
// company file, and it needs to apply with zero Settings.jsx changes.
const MEMO_UPDATE_STAMP_RE = /^U \d{1,2}\/\d{1,2}\s*/;

function todayEasternMD() {
  const iso = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
  const p = iso.split("-");
  return p.length === 3 ? `${Number(p[1])}/${Number(p[2])}` : iso;
}

function todayEasternISO() {
  return new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });
}

/** "U 8/13 <memo without any prior U-stamp>" — see doc block above. */
function stampUpdatedMemo(currentMemo) {
  const base = (currentMemo || "").replace(MEMO_UPDATE_STAMP_RE, "").trim();
  const md = todayEasternMD();
  return base ? `U ${md} ${base}` : `U ${md}`;
}

/**
 * Best-effort: keep the PLM's own memo column in sync with what was just
 * written to QuickBooks, so it doesn't sit stale until the next scheduled
 * syncMemosFromQb pull. Never throws — a failure here must never be mistaken
 * for the actual sales-order update failing (that already succeeded by the
 * time this runs).
 */
async function persistLocalMemo(supabase, po, memo) {
  if (!supabase || !po?.id || memo == null) return false;
  try {
    // supabase-js reports failures as { error } rather than throwing.
    const { error } = await supabase
      .from("running_line_purchase_orders")
      .update({ memo, memo_updated_at: todayEasternISO() })
      .eq("id", po.id);
    if (error) throw error;
    return true;
  } catch (e) {
    console.warn("[QB] local memo persist failed for PO " + (po.po_number || po.id), e);
    return false;
  }
}

/**
 * A4 — decide what a WRITE timeout actually meant.
 *
 * A 130s abort does NOT mean the write didn't happen: the connector's job can
 * still be delivered to QuickBooks after we gave up, and QB commits it (real
 * case: PO 170942 on 8/10, stamped `failed` while the SO existed). So instead
 * of recording `failed`, wait for the connector to catch up and look:
 *
 *   1. GET /write-results/{key} — the connector records late outcomes now (K3).
 *   2. Fall back to reading the sales order itself: does it exist, and does
 *      its memo carry today's "U <date>" stamp?
 *
 * Returns "created" | "synced" | "unknown" — never "failed". `unknown` is a
 * real, honest state (grey "QB ?" chip); the next run resolves it.
 */
const TIMEOUT_RECHECK_DELAY_MS = 15000;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function reconcileTimedOutWrite(
  refNumber,
  { action = "update", writeKey, expectMemo, delayMs = TIMEOUT_RECHECK_DELAY_MS } = {}
) {
  await sleep(delayMs);

  if (writeKey) {
    const rec = await fetchWriteResult(writeKey);
    if (rec?.status === "done" || rec?.status === "late-done") {
      return action === "create" ? "created" : "synced";
    }
    if (rec?.status === "error" || rec?.status === "late-error") return "failed";
  }

  try {
    const so = await findSalesOrder(refNumber);
    if (!so) return "unknown";
    if (action === "create") return "created";
    // An update only counts as landed if today's stamp is on the memo —
    // the SO existing proves nothing, it existed before we started.
    if (expectMemo && sameValue(so.memo, expectMemo)) return "synced";
    return "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Every selected PO's line items in ONE Supabase query (chunked), keyed by
 * po_id.
 *
 * This was `.eq("po_id", po.id)` inside the per-PO loop — one network round
 * trip per PO, before QuickBooks was touched at all. On a 50-PO batch that's
 * 50 sequential Supabase calls, which is most of the "I pressed the button
 * and nothing happened" gap. Same data, one call.
 *
 * Chunked because PostgREST puts the `.in()` list in the URL and a few
 * hundred UUIDs will blow past the URL length limit.
 */
const PO_ID_CHUNK = 200;

async function fetchPoLinesBulk(supabase, pos) {
  const byPo = new Map();
  const ids = (pos || []).map((p) => p.id).filter(Boolean);
  for (const id of ids) byPo.set(id, []);
  if (!supabase || !ids.length) return byPo;
  for (let i = 0; i < ids.length; i += PO_ID_CHUNK) {
    const { data, error } = await supabase
      .from("running_line_po_items")
      .select(
        "po_id,line_number,sku_number,vendor_style_number,description,quantity,unit_price,raw_data"
      )
      .in("po_id", ids.slice(i, i + PO_ID_CHUNK));
    if (error) throw error;
    for (const row of data || []) {
      const bucket = byPo.get(row.po_id);
      if (bucket) bucket.push(row);
    }
  }
  return byPo;
}

/** Same idea for the metal locks: one query for every distinct lock date. */
async function fetchLocksBulk(supabase, pos) {
  const byDate = new Map();
  const dates = [
    ...new Set((pos || []).map((p) => p.lock_date).filter(Boolean).map(String)),
  ];
  if (!supabase || !dates.length) return byDate;
  const { data } = await supabase
    .from("metal_lock_history")
    .select("date,silver_lock,gold_lock")
    .in("date", dates);
  for (const row of data || []) byDate.set(String(row.date), row);
  return byDate;
}

// Pull every existing Zales SO number in ONE report call (the all-so-zales
// view) so a batch can check existence locally instead of a per-PO
// GET /sales-orders/{ref} — each of which, over the Web Connector transport,
// can wait a full poll cycle and time out (the 130s failures). Returns a Set of
// ref-number strings, or null if the bulk fetch fails (callers fall back to the
// per-PO check so nothing regresses). Bounded by the view's date range.
/**
 * Is the "does this already exist in QuickBooks?" pre-check worth its cost?
 *
 * Measured on this company file (2026-08-17): the all-so-zales view took
 * 71 SECONDS inside QuickBooks, and a single GET /sales-orders/{ref} took
 * 42s. So clicking "Create in QB" spent over a minute asking a question
 * before sending the request the button is actually for — which is exactly
 * why the same create feels instant from /docs, where nothing asks first.
 *
 * OFF by default now. What replaces it:
 *   - The PLM's own qb_so_status / qb_so_ref columns already record every
 *     sales order this app created — checked locally, instantly, no QB call.
 *   - The connector dedupes creates on `so:{ref_number}` (K3), in SQLite,
 *     so even a double-click or a retry cannot post a second sales order.
 *
 * What it gives up: an SO created directly IN QuickBooks by a person, that
 * this app has never seen, is no longer detected up front — QuickBooks gets
 * the create and answers "duplicate", which is handled as `existed`.
 *
 * Turn it back on with settings.options.qbIntegration.precheckExisting = true
 * (Settings -> QuickBooks integration) if that trade stops being worth it.
 */
function soPrecheckEnabled(settings) {
  return settings?.options?.qbIntegration?.precheckExisting === true;
}

/**
 * The instant version of the existence check: what WE already know, from
 * the PO rows in hand. No QuickBooks call at all.
 */
function localExistingSoRefs(pos) {
  const refs = new Set();
  for (const po of pos || []) {
    const known =
      po?.qb_so_status === "created" ||
      po?.qb_so_status === "existed" ||
      po?.qb_so_status === "synced";
    if (known && po?.po_number) refs.add(String(po.po_number));
  }
  return refs;
}

async function fetchExistingSoRefs(settings) {
  // The report view, NOT the full sales-order query: a create only needs the
  // NUMBERS, and the full query drags back up to 1000 sales orders WITH all
  // their lines — a far heavier QuickBooks call for data this path throws
  // away. (The update path genuinely needs those lines, and uses
  // fetchSalesOrderMap for exactly that reason.)
  //
  // The view is date-bounded, so a very old PO can look absent. That used to
  // risk a duplicate create; it no longer does — the connector dedupes
  // creates on `so:{ref_number}` (K3), so a replay returns the original
  // result instead of posting a second sales order.
  try {
    const { rows } = await fetchMemosReport({ settings });
    return new Set(
      (rows || [])
        .map((r) => String(r?.Num ?? r?.num ?? "").trim())
        .filter(Boolean)
    );
  } catch {
    return null;
  }
}

/**
 * ONE call for every Zales sales order WITH its lines, keyed by ref number.
 *
 * This replaces the per-PO GET /sales-orders/{ref} in the update prepare
 * loop. That loop's cost was one QuickBooks round trip per PO — on the Web
 * Connector each of those could wait a poll cycle, and even on COM (~200-300ms
 * a call) fifty POs is fifty trips for data a single query returns.
 *
 * Returns { map, truncated } or null if the query failed (callers fall back
 * to the per-PO check, so nothing regresses). `truncated` means we hit the
 * row cap and the absence of a ref proves nothing — the caller must still
 * check those individually rather than reporting "not in QuickBooks".
 */
const SO_BULK_LIMIT = 1000;
// SalesOrderQueryRq takes a repeated <RefNumber>; keep each envelope modest.
const SO_REF_CHUNK = 50;

async function fetchSalesOrderMap(settings, pos) {
  if (!isQbEnabled(settings)) return null;
  const refs = [
    ...new Set(
      (pos || [])
        .map((p) => String(p?.po_number ?? "").trim())
        .filter(Boolean)
    ),
  ];
  try {
    const map = new Map();
    if (refs.length) {
      // Ask for exactly the selected POs — one round trip per 50, not one
      // per PO, and not the customer's entire order history.
      let got = 0;
      for (let i = 0; i < refs.length; i += SO_REF_CHUNK) {
        const chunk = refs.slice(i, i + SO_REF_CHUNK);
        const rows = await fetchSalesOrders({ refs: chunk, limit: SO_BULK_LIMIT });
        got += rows.length;
        for (const so of rows) {
          const ref = String(so?.ref_number ?? "").trim();
          if (ref) map.set(ref, so);
        }
      }
      // QuickBooks errors (rather than returning empty) when a listed
      // RefNumber doesn't exist, and the connector turns that into []. So
      // "asked for some, got none" is inconclusive — say so, and the caller
      // falls back to per-PO checks instead of reporting them all missing.
      return { map, truncated: got === 0 && refs.length > 0 };
    }
    const rows = await fetchSalesOrders({
      customer: QB_SALES_ORDER_CUSTOMER,
      limit: SO_BULK_LIMIT,
    });
    for (const so of rows) {
      const ref = String(so?.ref_number ?? "").trim();
      if (ref) map.set(ref, so);
    }
    return { map, truncated: rows.length >= SO_BULK_LIMIT };
  } catch (e) {
    console.warn("[QB] bulk sales-order fetch failed — falling back to per-PO", e);
    return null;
  }
}

/**
 * Create QB Sales Orders for the given PO rows. Fetches each PO's line items
 * from running_line_po_items (including vendor_style_number + raw_data, so
 * the mapping's line-level sources — "Manufacturer's Model #", any raw
 * Signet export column — have something to resolve against), builds the
 * payload from the configured Sales-Order-Create mapping, then calls
 * ensureSalesOrderCreated per PO. Never throws for a single PO — existing
 * and failed rows are collected so the whole batch finishes.
 *
 * Returns { enabled, created[], existed[], failed[], total } where each entry
 * is { po } (and failed entries also carry { error }).
 */
export async function createSalesOrdersForPos(pos, { supabase, settings, onProgress } = {}) {
  if (!isQbEnabled(settings)) {
    return { enabled: false, created: [], existed: [], failed: [], total: 0 };
  }
  const list = pos || [];
  return trackQbProcess(
    supabase,
    {
      type: "create-direct",
      label: `Creating ${list.length} sales order${list.length === 1 ? "" : "s"} in QuickBooks`,
      total: list.length,
      poIds: list.map((p) => p.id).filter(Boolean),
      source: "qb-sales-order",
      action: "create-direct",
      // Safe to blind-retry: every path here checks for an existing SO
      // (the bulk existingRefs set, or ensureSalesOrderCreated's own check)
      // before POSTing, so replaying the same list just re-skips what
      // already went through.
      retry: () => createSalesOrdersForPos(pos, { supabase, settings, onProgress }),
      initiator: { pos },
    },
    async (procId) => {
      const store = useQbSyncJobStore.getState();
      const created = [];
      const existed = [];
      const failed = [];
      const mappingText = getSoCreateMappingText(settings);

      // The QuickBooks existence pre-check is opt-in (soPrecheckEnabled): the
      // report took 71s on this company file. Off by default, creates go
      // straight out with the connector's so:{ref} idempotency key as the
      // duplicate guard (ensureSalesOrderCreatedFast). When on, ONE bulk fetch
      // (fetchExistingSoRefs) answers existence for the whole batch locally;
      // if that fetch fails it returns null and each PO falls back to a live
      // per-PO check.
      const existingRefs = soPrecheckEnabled(settings)
        ? await fetchExistingSoRefs(settings)
        : null;

      // One Supabase query for every selected PO's lines (and one for the
      // metal locks) instead of two per PO inside the loop below.
      const linesByPo = await fetchPoLinesBulk(supabase, list);
      let cancelled = false;
      for (let i = 0; i < list.length; i++) {
        if (store.shouldCancel(procId)) {
          cancelled = true;
          break;
        }
        const po = list[i];
        const label = po.po_number || (po.id ? String(po.id).slice(0, 8) : "?");
        try {
          const lines = linesByPo.get(po.id) || [];  // one batch query, see above
          const { payload, unrecognizedFields } = buildSalesOrderCreatePayloadFromMapping(
            po,
            lines,
            mappingText
          );
          if (unrecognizedFields.length) {
            throw new Error(
              `Mapping has unrecognized QB field(s): ${unrecognizedFields.join(", ")}`
            );
          }

          try {
            const res = await ensureSalesOrderCreatedFast(payload, existingRefs, settings);
            if (res.created) created.push({ po: label });
            else if (res.existed) existed.push({ po: label });
            else failed.push({ po: label, error: res.reason || "skipped" });
          } catch (e) {
            // A4 — a timed-out create is "unknown", not "failed": QuickBooks
            // may still commit it, and a retry is how a duplicate gets made.
            if (!isUnknownOutcome(e)) throw e;
            store.updateProcess(procId, { phase: `Verifying ${label}` });
            const verdict = await reconcileTimedOutWrite(payload?.ref_number, {
              action: "create",
              writeKey: payload?.ref_number ? `so:${payload.ref_number}` : undefined,
            });
            if (verdict === "created") {
              created.push({ po: label, lateConfirmed: true });
            } else if (verdict === "unknown") {
              failed.push({
                po: label,
                error:
                  "timed out — QuickBooks may or may not have created this SO. " +
                  "Left as unknown; check QB before resending.",
                unknown: true,
              });
            } else {
              throw e;
            }
          }
        } catch (e) {
          failed.push({ po: label, error: e?.message || String(e) });
        }
        store.updateProcess(procId, { done: i + 1, total: list.length, phase: "Creating in QuickBooks" });
        if (typeof onProgress === "function") onProgress(i + 1, list.length);
      }

      return { enabled: true, created, existed, failed, total: list.length, cancelled };
    },
    (result) => ({
      status: result.cancelled ? "cancelled" : "done",
      message: `Created ${result.created.length}, ${result.existed.length} already existed, ${result.failed.length} failed (of ${result.total})`,
      summary: {
        created: result.created.length,
        existed: result.existed.length,
        failed: result.failed.length,
        // [{ po, error }] — which PO and the actual QB/connector error.
        failedDetail: capDetail(result.failed),
      },
    })
  );
}

/**
 * Flatten a built payload's header fields into [{ field, label, value }] for
 * display. Used by the create preview, where there's nothing to diff against
 * — the sales order doesn't exist yet, so every value is simply "what will be
 * written".
 */
export function summarizeCreatePayload(payload) {
  const header = [];
  for (const [field, value] of Object.entries(payload || {})) {
    if (field === "lines" || field === "add_lines" || field === "custom_fields") continue;
    header.push({
      field,
      label: PREVIEW_HEADER_LABELS[field] || field,
      value: typeof value === "boolean" ? (value ? "Yes" : "No") : value,
    });
  }
  for (const [name, value] of Object.entries(payload?.custom_fields || {})) {
    header.push({ field: `custom:${name}`, label: `${name} (custom field)`, value });
  }
  return { header, lines: payload?.lines || [] };
}

/** Header fields worth showing in a preview, with friendly labels. */
const PREVIEW_HEADER_LABELS = {
  customer: "Customer",
  ref_number: "SO number",
  other: "Other (lock date)",
  ship_date: "Ship date",
  due_date: "Due date",
  po_number: "PO number",
  memo: "Memo",
  txn_date: "Transaction date",
  class_name: "Class",
  template: "Template",
  ship_method: "Ship method",
  silver_lock_date: "Silver Lock Date",
};

// QuickBooks surfaces the built-in Other field under custom_fields on a read
// (see _so_to_dict in qb_connector.py), so a payload's `other` has to be
// compared against that rather than a top-level property.
function existingHeaderValue(existingSo, apiField) {
  if (apiField === "other") {
    return existingSo?.other ?? existingSo?.custom_fields?.Other ?? null;
  }
  if (apiField === "silver_lock_date") {
    return existingSo?.silver_lock_date ?? null;
  }
  return existingSo?.[apiField] ?? null;
}

const sameValue = (a, b) =>
  (a == null ? "" : String(a).trim()) === (b == null ? "" : String(b).trim());

/**
 * Diff a built payload against the sales order QuickBooks currently has, so a
 * batch can be shown before it's sent. Pure — touches nothing.
 *
 * Returns { header[], lines[], addLines[], orphans[], changeCount } where each
 * header entry is { field, label, from, to } and each line entry is
 * { txn_line_id, item, fields: [{ field, from, to }] } — only fields that
 * actually differ are included, so an unchanged PO shows changeCount 0 and can
 * be skipped instead of burning a QuickBooks round trip.
 */
export function diffSalesOrderUpdate(payload, existingSo, matchReport = []) {
  const header = [];
  for (const [field, to] of Object.entries(payload || {})) {
    if (field === "lines" || field === "add_lines" || field === "custom_fields") continue;
    const from = existingHeaderValue(existingSo, field);
    if (!sameValue(from, to)) {
      header.push({ field, label: PREVIEW_HEADER_LABELS[field] || field, from, to });
    }
  }
  // custom_fields are a map — diff each named field on its own.
  for (const [name, to] of Object.entries(payload?.custom_fields || {})) {
    const from = existingSo?.custom_fields?.[name] ?? null;
    if (!sameValue(from, to)) {
      header.push({ field: `custom:${name}`, label: `${name} (custom field)`, from, to });
    }
  }

  const existingById = new Map(
    (existingSo?.lines || [])
      .filter((l) => l && l.txn_line_id)
      .map((l) => [String(l.txn_line_id), l])
  );
  const byLineId = new Map(
    (matchReport || []).map((m) => [String(m.txn_line_id), m])
  );

  const lines = [];
  for (const l of payload?.lines || []) {
    const cur = existingById.get(String(l.txn_line_id));
    const fields = [];
    for (const f of ["item", "quantity", "rate", "description", "other1", "other2"]) {
      if (!(f in l)) continue;
      const from = cur?.[f] ?? null;
      if (!sameValue(from, l[f])) fields.push({ field: f, from, to: l[f] });
    }
    if (fields.length) {
      lines.push({
        txn_line_id: l.txn_line_id,
        item: l.item ?? cur?.item ?? null,
        sku: byLineId.get(String(l.txn_line_id))?.sku ?? null,
        fields,
      });
    }
  }

  const addLines = (payload?.add_lines || []).map((l) => ({
    item: l.item ?? null,
    quantity: l.quantity ?? null,
    rate: l.rate ?? null,
  }));

  return {
    header,
    lines,
    addLines,
    changeCount: header.length + lines.length + addLines.length,
  };
}

/**
 * Build (but do NOT send) the update for each selected PO, and diff it against
 * what QuickBooks currently has. This is the first half of the batch flow:
 * everything is computed up front so the whole batch can be reviewed before
 * any of it lands, and the prepared payloads are handed back so the send step
 * transmits EXACTLY what was shown — no rebuild in between, no chance of the
 * preview and the write disagreeing.
 *
 * Returns { enabled, prepared[], notFound[], failed[], unchanged[], total }.
 * Each prepared entry is { po, label, payload, diff, matchReport, orphans }.
 */
export async function prepareSalesOrderUpdatesForPos(
  pos,
  { supabase, settings, onProgress, forceMemoStamp = true } = {}
) {
  if (!isQbEnabled(settings)) {
    return { enabled: false, prepared: [], notFound: [], failed: [], unchanged: [], total: 0 };
  }
  const list = pos || [];
  return trackQbProcess(
    supabase,
    {
      type: "update-prepare",
      label: `Checking ${list.length} PO${list.length === 1 ? "" : "s"} against QuickBooks`,
      total: list.length,
      poIds: list.map((p) => p.id).filter(Boolean),
      source: "qb-sales-order",
      action: "update-prepare",
    },
    async (procId) => {
      const store = useQbSyncJobStore.getState();
      const prepared = [];
      const notFound = [];
      const failed = [];
      const unchanged = [];
      const mappingText = getSoUpdateMappingText(settings);

      // ONE bulk query for every Zales sales order WITH its lines, instead of
      // a per-PO GET. The diff needs each SO's line txn_line_ids, and this
      // returns them — so the whole prepare pass now costs a single
      // QuickBooks round trip regardless of how many POs are selected.
      // Falls back to the per-PO path when the bulk query fails or was capped.
      refreshQbTransportTuning();  // fire-and-forget: never block the click
      const bulk = await fetchSalesOrderMap(settings, list);
      store.updateProcess(procId, {
        phase: bulk
          ? `Loaded ${bulk.map.size} sales orders from QuickBooks`
          : "Checking QuickBooks per PO",
      });

      // One Supabase query for every selected PO's lines (and one for the
      // metal locks) instead of two per PO inside the loop below.
      const linesByPo = await fetchPoLinesBulk(supabase, list);
      const locksByDate = await fetchLocksBulk(supabase, list);
      let cancelled = false;
      for (let i = 0; i < list.length; i++) {
        if (store.shouldCancel(procId)) {
          cancelled = true;
          break;
        }
        const po = list[i];
        const label = po.po_number || (po.id ? String(po.id).slice(0, 8) : "?");
        try {
          if (!po.po_number) throw new Error("PO has no PO number");
          const ref = String(po.po_number);
          let existingSo = bulk ? bulk.map.get(ref) : undefined;
          if (!existingSo) {
            // Absent from a COMPLETE bulk result really means "not in QB".
            // Absent from a capped (or failed) one proves nothing — check
            // that one PO directly rather than wrongly reporting it missing.
            if (bulk && !bulk.truncated) {
              notFound.push({ po: label });
              continue;
            }
            existingSo = await findSalesOrder(ref);
            if (!existingSo) {
              notFound.push({ po: label });
              continue;
            }
          }
          // Pre-fetched above in two queries for the whole batch — this used
          // to be two Supabase round trips PER PO, which is what made the
          // button feel slow before QuickBooks was even involved.
          const lines = linesByPo.get(po.id) || [];
          const lockInfo = po.lock_date
            ? locksByDate.get(String(po.lock_date)) || { date: po.lock_date }
            : null;
          const { payload, unrecognizedFields, matchReport, orphanQbLines } =
            buildSalesOrderUpdatePayloadFromMapping(
              po,
              lines,
              existingSo,
              mappingText,
              undefined,
              lockInfo
            );
          if (unrecognizedFields.length) {
            throw new Error(
              `Mapping has unrecognized QB field(s): ${unrecognizedFields.join(", ")}`
            );
          }
          // A1 — Kevin 8/13: "when I update or click the update then it
          // should allow an update": a deliberate click shouldn't come back
          // empty-handed just because the mapped fields already match QB.
          // That needs a FLAG, not the removal of the diff. Stamping the
          // memo unconditionally routed every PO to `prepared`, so every
          // send re-PATCHed every line (silently reverting hand-edits made
          // in QB), Resume re-sent everything, and a same-day re-click fired
          // a batch of no-op PATCHes.
          //
          //   forceMemoStamp true  (button click) — always send something,
          //     unless the memo already carries today's stamp, in which case
          //     there is genuinely nothing left to do.
          //   forceMemoStamp false (Resume / background) — only POs with a
          //     real change are sent.
          const stamped = stampUpdatedMemo(existingSo?.memo ?? po.memo ?? "");
          const memoAlreadyStamped = sameValue(existingSo?.memo, stamped);
          let diff = diffSalesOrderUpdate(payload, existingSo, matchReport);
          if (diff.changeCount === 0 && (!forceMemoStamp || memoAlreadyStamped)) {
            unchanged.push({ po: label });
            continue;
          }
          payload.memo = stamped;
          diff = diffSalesOrderUpdate(payload, existingSo, matchReport);
          prepared.push({
            po,
            label,
            payload,
            existingSo, // A2 — the send step reuses this instead of re-GETting
            preparedAt: Date.now(), // B8 — previews go stale
            diff,
            matchReport: matchReport || [],
            orphans: orphanQbLines || [],
          });
        } catch (e) {
          console.warn("[QB] prepare failed for PO " + label, e);
          failed.push({ po: label, error: e?.message || String(e) });
        }
        store.updateProcess(procId, { done: i + 1, total: list.length, phase: "Checking QuickBooks" });
        if (typeof onProgress === "function") onProgress(i + 1, list.length);
      }

      return { enabled: true, prepared, notFound, failed, unchanged, total: list.length, cancelled };
    },
    (result) => ({
      status: result.cancelled ? "cancelled" : "done",
      message: `Checked ${result.total}: ${result.prepared.length} have changes, ${result.unchanged.length} already up to date, ${result.notFound.length} not in QB, ${result.failed.length} failed`,
      summary: {
        prepared: result.prepared.length,
        unchanged: result.unchanged.length,
        notFound: result.notFound.length,
        failed: result.failed.length,
        // [{ po, error }] — e.g. "Mapping has unrecognized QB field(s): ..."
        failedDetail: capDetail(result.failed),
        // [{ po }] — which POs QuickBooks doesn't have an SO for yet.
        notFoundDetail: capDetail(result.notFound),
      },
    })
  );
}

// Sales orders with an update on the wire right now, keyed by SO/PO number.
// add_lines carry no txn_line_id, so the same PATCH sent twice appends the
// same lines twice; this stops a double-click / second Send / overlapping
// Resume from sending one PO concurrently. Module-level on purpose: the batch
// sender and the single "Update this SO" path must see each other.
const soSendsInFlight = new Set();

const lineIdSignature = (so) =>
  (so?.lines || [])
    .map((l) => String(l?.txn_line_id ?? ""))
    .filter(Boolean)
    .sort()
    .join("|");

/**
 * ONE guarded PATCH for one sales order, shared by the batch sender and the
 * single-SO update. Returns { outcome, ... } instead of throwing for the
 * outcomes it understands:
 *   outcome "updated"  { res, lateConfirmed? }  (lateConfirmed = timed out, then verified)
 *   outcome "notFound"
 *   outcome "unknown"  { error }  timed out and could not be verified (A4)
 *   outcome "failed"   { error, blocked? }  blocked = refused before sending
 * Other errors are thrown for the caller to record as failures.
 *
 * Duplicate guards:
 *   - in-flight: the same SO is never PATCHed twice concurrently.
 *   - add_lines: when the payload appends lines, re-read the SO and refuse if
 *     its line set changed since the snapshot (prepare time). A PATCH that
 *     applied but whose response was lost, or a second Send on the same
 *     preview, shows up as new txn_line_ids, so the lines are never re-added.
 *     `recheckAddLines: false` skips this for callers whose snapshot was read
 *     moments ago (the single-SO path).
 */
async function sendSoUpdateGuarded(
  po,
  payload,
  { settings, existingSo, onVerifying, recheckAddLines = true } = {}
) {
  const key = String(po.po_number);
  if (soSendsInFlight.has(key)) {
    return {
      outcome: "failed",
      blocked: true,
      error: "an update for this sales order is already being sent — not sent twice",
    };
  }
  soSendsInFlight.add(key);
  try {
    let snapshot = existingSo;
    if (recheckAddLines && payload?.add_lines?.length) {
      let live;
      try {
        live = await findSalesOrder(po.po_number);
      } catch (e) {
        return {
          outcome: "failed",
          blocked: true,
          error:
            `couldn't re-read the sales order before adding lines (${e?.message || e}) — ` +
            "nothing was sent. Run the update check again.",
        };
      }
      if (!live) return { outcome: "notFound" };
      if (existingSo && lineIdSignature(live) !== lineIdSignature(existingSo)) {
        return {
          outcome: "failed",
          blocked: true,
          error:
            "the sales order's lines changed in QuickBooks since the preview (possibly an " +
            "earlier send that already applied) — nothing was sent so lines aren't added " +
            "twice. Run the update check again.",
        };
      }
      snapshot = live;
    }
    try {
      const res = await ensureSalesOrderUpdated(po.po_number, payload, {
        settings,
        existingSo: snapshot ?? undefined,
      });
      if (res.updated) return { outcome: "updated", res };
      if (res.notFound) return { outcome: "notFound", res };
      return { outcome: "failed", error: res.reason || "skipped", res };
    } catch (e) {
      // A4 — a timeout is "we don't know", not "it failed".
      if (!isUnknownOutcome(e)) throw e;
      if (typeof onVerifying === "function") onVerifying();
      const verdict = await reconcileTimedOutWrite(po.po_number, {
        action: "update",
        expectMemo: payload?.memo,
      });
      if (verdict === "synced") return { outcome: "updated", lateConfirmed: true };
      if (verdict === "unknown") {
        return { outcome: "unknown", error: e?.message || String(e) };
      }
      return { outcome: "failed", error: e?.message || String(e) };
    }
  } finally {
    soSendsInFlight.delete(key);
  }
}

/**
 * Second half of the batch flow: send payloads that were already built and
 * reviewed by prepareSalesOrderUpdatesForPos. Sends them verbatim, so what
 * was approved in the preview is what QuickBooks receives. One PO failing
 * never stops the rest.
 *
 * Returns { enabled, updated[], failed[], total, cancelled }.
 */
export async function sendPreparedSalesOrderUpdates(
  prepared,
  { supabase, settings, onProgress, concurrency = QB_SYNC_CONCURRENCY } = {}
) {
  if (!isQbEnabled(settings)) {
    return { enabled: false, updated: [], failed: [], total: 0, cancelled: false };
  }
  const list = prepared || [];
  return trackQbProcess(
    supabase,
    {
      type: "update-send",
      label: `Updating ${list.length} sales order${list.length === 1 ? "" : "s"} in QuickBooks`,
      total: list.length,
      poIds: list.map((p) => p.po?.id).filter(Boolean),
      source: "qb-sales-order",
      action: "update-send",
    },
    async (procId) => {
      const store = useQbSyncJobStore.getState();
      const updated = [];
      const failed = [];
      // Match client timeouts to the live transport (COM = seconds, Web
      // Connector = up to two minutes). Deliberately NOT awaited — it's a
      // tuning hint, not a dependency, and awaiting it put an extra HTTP
      // round trip between the click and the first real request.
      refreshQbTransportTuning();

      // Bounded concurrency: several PATCHes in flight at once so the connector's
      // queue stays fed (QuickBooks still serializes the writes). Each result is
      // persisted as it settles, so a browser close mid-batch keeps what succeeded.
      const { cancelled } = await runPool(
        list,
        async ({ po, label, payload, diff, matchReport, orphans, existingSo }) => {
          const poLabel = label || po?.po_number || "?";
          const entry = () => ({
            po: poLabel,
            matched: matchReport?.length || 0,
            repriced: (diff?.lines || []).filter((l) =>
              l.fields.some((f) => f.field === "rate")
            ).length,
            added: (diff?.addLines || []).length,
            headerChanges: diff?.header || [],
            orphans: orphans || [],
          });
          try {
            console.info("[QB] PATCH /sales-orders/" + po.po_number, payload);
            // A2 — prepare already fetched this SO; passing it through skips a
            // redundant per-PO GET and halves every update batch. Payloads
            // carrying add_lines are re-checked against live QB first (see
            // sendSoUpdateGuarded) so a replay can't append them twice.
            const r = await sendSoUpdateGuarded(po, payload, {
              settings,
              existingSo,
              onVerifying: () => store.updateProcess(procId, { phase: `Verifying ${poLabel}` }),
            });
            if (r.outcome === "updated") {
              updated.push(r.lateConfirmed ? { ...entry(), lateConfirmed: true } : entry());
              await persistSyncResult(supabase, po, {
                action: "update",
                result: "synced",
                soRef: po.po_number,
              });
              // Keep our own memo column in step with what QuickBooks now has
              // (payload.memo was stamped in prepareSalesOrderUpdatesForPos)
              // instead of waiting on the next scheduled memo pull.
              await persistLocalMemo(supabase, po, payload.memo);
            } else if (r.outcome === "notFound") {
              failed.push({ po: poLabel, error: "sales order no longer in QuickBooks" });
              await persistSyncResult(supabase, po, { action: "update", result: "not_found" });
            } else if (r.outcome === "unknown") {
              failed.push({
                po: poLabel,
                error:
                  "timed out — QuickBooks may or may not have applied this. " +
                  "Left as unknown; re-check before resending.",
                unknown: true,
              });
              await persistSyncResult(supabase, po, {
                action: "update",
                result: "unknown",
                soRef: po.po_number,
                error: r.error,
              });
            } else if (r.blocked) {
              // Refused before anything was sent: it did not fail, it was held
              // back, so the PO's stored QB status is left alone.
              failed.push({ po: poLabel, error: r.error });
            } else {
              failed.push({ po: poLabel, error: r.error || "skipped" });
              await persistSyncResult(supabase, po, {
                action: "update",
                result: "failed",
                error: r.error || "skipped",
              });
            }
          } catch (e) {
            console.warn("[QB] send failed for PO " + poLabel, e);
            failed.push({ po: poLabel, error: e?.message || String(e) });
            await persistSyncResult(supabase, po, {
              action: "update",
              result: "failed",
              error: e?.message || String(e),
            });
          }
        },
        {
          concurrency,
          onProgress: (done, total) => {
            store.updateProcess(procId, { done, total, phase: "Sending to QuickBooks" });
            if (typeof onProgress === "function") onProgress(done, total);
          },
          shouldCancel: () => store.shouldCancel(procId),
        }
      );

      return { enabled: true, updated, failed, total: list.length, cancelled };
    },
    (result) => ({
      status: result.cancelled ? "cancelled" : "done",
      message: `Updated ${result.updated.length}, ${result.failed.length} failed (of ${result.total})`,
      summary: {
        updated: result.updated.length,
        failed: result.failed.length,
        // [{ po, error }] — the actual PATCH failure per PO (or "sales order
        // no longer in QuickBooks" if it vanished between prepare and send).
        failedDetail: capDetail(result.failed),
      },
    })
  );
}

/**
 * Build (but do NOT send) a Sales Order create for each selected PO, and
 * check which ones QuickBooks already has. Same two-phase shape as the update
 * flow: nothing is written until the prepared payloads are approved, and the
 * send step transmits them verbatim.
 *
 * A PO whose SO already exists goes to `existed` and is NOT prepared — create
 * never overwrites.
 *
 * Returns { enabled, prepared[], existed[], failed[], total }, where each
 * prepared entry is { po, label, payload, summary }.
 */
export async function prepareSalesOrderCreatesForPos(pos, { supabase, settings, onProgress } = {}) {
  if (!isQbEnabled(settings)) {
    return { enabled: false, prepared: [], existed: [], failed: [], total: 0 };
  }
  const list = pos || [];
  return trackQbProcess(
    supabase,
    {
      type: "create-prepare",
      label: `Checking ${list.length} PO${list.length === 1 ? "" : "s"} against QuickBooks`,
      total: list.length,
      poIds: list.map((p) => p.id).filter(Boolean),
      source: "qb-sales-order",
      action: "create-prepare",
    },
    async (procId) => {
      const store = useQbSyncJobStore.getState();
      const prepared = [];
      const existed = [];
      const failed = [];
      const mappingText = getSoCreateMappingText(settings);

      // One existence call for the whole batch instead of a per-PO GET (the per-PO
      // GET is what was taking ~130s each and stalling big runs). Falls back to the
      // per-PO check only if this bulk fetch fails.
      refreshQbTransportTuning();  // fire-and-forget: never block the click
      // Instant by default: what we already know, locally. The QuickBooks
      // pre-check is opt-in (soPrecheckEnabled) because it cost 40-70s per
      // click on this company file — see that function's comment.
      const existingRefs = soPrecheckEnabled(settings)
        ? await fetchExistingSoRefs(settings)
        : localExistingSoRefs(list);

      // One Supabase query for every selected PO's lines (and one for the
      // metal locks) instead of two per PO inside the loop below.
      const linesByPo = await fetchPoLinesBulk(supabase, list);
      // POs skipped purely because OUR OWN records say they were created.
      const skippedLocally = [];
      let cancelled = false;
      for (let i = 0; i < list.length; i++) {
        if (store.shouldCancel(procId)) {
          cancelled = true;
          break;
        }
        const po = list[i];
        const label = po.po_number || (po.id ? String(po.id).slice(0, 8) : "?");
        try {
          const lines = linesByPo.get(po.id) || [];  // one batch query, see above
          const { payload, unrecognizedFields } = buildSalesOrderCreatePayloadFromMapping(
            po,
            lines,
            mappingText
          );
          if (unrecognizedFields.length) {
            throw new Error(
              `Mapping has unrecognized QB field(s): ${unrecognizedFields.join(", ")}`
            );
          }
          if (!payload.ref_number) {
            throw new Error(
              "mapping produced no RefNumber — the existence check needs it"
            );
          }
          // "Already exists?" — local membership when we have the batch set,
          // otherwise the per-PO GET as a fallback. Shown in the review rather than
          // discovered mid-send.
          const already =
            existingRefs != null
              ? existingRefs.has(String(payload.ref_number))
              : Boolean(await findSalesOrder(payload.ref_number));
          if (already) {
            existed.push({
              po: label,
              // Say WHY it was skipped. A PO skipped purely on our own
              // records (rather than a live QuickBooks answer) is a claim
              // that can be wrong, and the user deserves to see which it is.
              reason: soPrecheckEnabled(settings)
                ? "already in QuickBooks"
                : `PLM records show this was already created${
                    po.qb_created_at
                      ? " on " + new Date(po.qb_created_at).toLocaleDateString()
                      : ""
                  }`,
            });
            // Keep the payload so we can still send it if the local records
            // turn out to be wrong (see the verification pass below).
            skippedLocally.push({
              po,
              label,
              payload,
              summary: summarizeCreatePayload(payload),
            });
          } else {
            prepared.push({ po, label, payload, summary: summarizeCreatePayload(payload) });
          }
        } catch (e) {
          console.warn("[QB] prepare-create failed for PO " + label, e);
          failed.push({ po: label, error: e?.message || String(e) });
        }
        store.updateProcess(procId, { done: i + 1, total: list.length, phase: "Checking QuickBooks" });
        if (typeof onProgress === "function") onProgress(i + 1, list.length);
      }

      // A deliberate click must never come back having done nothing on the
      // strength of our own bookkeeping alone. If EVERY selected PO was
      // skipped because the PLM believes it already created it, ask
      // QuickBooks once and let it settle the question — a status column can
      // be wrong (an SO deleted in QB, a status written when the write
      // actually failed), and silently doing nothing hides that. The cost is
      // one report call, paid only when the alternative is an empty result.
      if (!cancelled && prepared.length === 0 && skippedLocally.length > 0
          && !soPrecheckEnabled(settings)) {
        store.updateProcess(procId, {
          phase: "All look already-created — verifying with QuickBooks",
        });
        const liveRefs = await fetchExistingSoRefs(settings);
        // If QuickBooks couldn't be asked, don't fall back to "nothing to
        // create" on our own records alone -- that's how a PO whose create
        // never landed got stuck. Offer them all for sending instead: the
        // connector's so:{ref} key replays a real earlier success rather than
        // posting twice, and QB itself rejects a duplicate SO number.
        {
          const stillMissing = skippedLocally.filter(
            (e) => liveRefs == null || !liveRefs.has(String(e.payload.ref_number))
          );
          if (stillMissing.length) {
            const missingLabels = new Set(stillMissing.map((e) => e.label));
            for (const entry of stillMissing) prepared.push(entry);
            for (let j = existed.length - 1; j >= 0; j--) {
              if (missingLabels.has(existed[j].po)) existed.splice(j, 1);
            }
            console.warn(
              "[QB] PLM status said created, QuickBooks disagrees:",
              [...missingLabels]
            );
          }
        }
      }

      return { enabled: true, prepared, existed, failed, total: list.length, cancelled };
    },
    (result) => ({
      status: result.cancelled ? "cancelled" : "done",
      message: `Checked ${result.total}: ${result.prepared.length} ready to create, ${result.existed.length} already exist, ${result.failed.length} failed`,
      summary: {
        prepared: result.prepared.length,
        existed: result.existed.length,
        failed: result.failed.length,
        failedDetail: capDetail(result.failed),
      },
    })
  );
}

/**
 * Same contract as qbClient.js's ensureSalesOrderCreated — resolves to
 * { existed: true } or { created: true, item } — but the existence check
 * comes from a pre-fetched `existingRefs` Set (see fetchExistingSoRefs)
 * instead of a live GET /sales-orders/{ref}.
 *
 * Why this exists: a live per-item GET, over the QuickBooks Web Connector's
 * poll-based transport, can wait a full poll cycle and time out (qbFetch's
 * own 130s limit — see qbClient.js's `timeoutMs`, sized to outlive the
 * connector's 120s server-side wait). Doing that once per PO turns a
 * 20-PO batch into 20 individual round trips, any one of which can time out
 * the whole item — Kevin 8/13: "it sends a request for a report, then sends
 * the gets for each of the records... my requests timeout." Prepare already
 * dodges this exact problem by fetching the all-so-zales view ONCE and
 * checking membership locally (fetchExistingSoRefs) instead of GETting every
 * PO — Send never got the same fix until now.
 *
 * Trade-off, accepted deliberately: the check is only as fresh as
 * `existingRefs`, fetched once right before this whole batch sends. An SO
 * created by someone else after that fetch but before this PO's turn in the
 * batch won't be caught here, and QuickBooks gets a second POST for the same
 * ref_number. That's the SAME category of race Prepare-then-Send already
 * accepts today (an SO created between reviewing the batch and hitting Send
 * isn't caught either) — just narrower: bounded to how long this batch takes
 * to send, not however long the review sat open, and refetched fresh right
 * here rather than reusing Prepare's now-stale copy.
 *
 * `existingRefs == null` (the bulk fetch failed) or no ref_number to check
 * falls back to the live per-item GET — same fallback Prepare already uses.
 */
async function ensureSalesOrderCreatedFast(payload, existingRefs, settings) {
  if (payload?.ref_number == null) {
    return ensureSalesOrderCreated(payload, { settings });
  }
  if (existingRefs && existingRefs.has(String(payload.ref_number))) {
    return { existed: true };
  }
  // existingRefs == null now means "no pre-check" (see soPrecheckEnabled) —
  // send the create straight out. The duplicate protection has moved to the
  // connector: the Idempotency-Key means a replay of the same sales-order
  // number returns the original result instead of posting a second one, and
  // that survives restarts (it's in SQLite, not memory).
  try {
    const item = await createSalesOrder(payload, {
      idempotencyKey: `so:${payload.ref_number}`,
    });
    return { created: true, item };
  } catch (e) {
    // A 409 does NOT mean "already created". The connector answers a
    // replay of a SUCCESSFUL create with 200 and the original result; it
    // only sends 409 when an earlier attempt is still in flight or never
    // confirmed (e.g. QuickBooks was unreachable, so it couldn't check).
    // Treating that as "existed" is how a create that never reached QB got
    // marked done and then skipped forever (PO 177662, 10/1 -> 10/5). Ask
    // QuickBooks directly instead.
    if (e instanceof QbError && e.status === 409) {
      let live;
      try {
        live = await findSalesOrder(payload.ref_number);
      } catch {
        live = undefined; // couldn't reach QB to check
      }
      if (live) return { existed: true, item: live };
      return {
        skipped: true,
        reason:
          live === null
            ? "not in QuickBooks; an earlier attempt never confirmed, so the " +
              "connector held this one back. Send it again."
            : "an earlier attempt never confirmed and QuickBooks couldn't be " +
              "reached to check. Make sure QuickBooks is open, then send again.",
      };
    }
    const text = `${e?.message || ""} ${
      typeof e?.detail === "string" ? e.detail : JSON.stringify(e?.detail ?? "")
    }`;
    // "could not be locked" (QB 3175) also says "already in use" but means
    // the record was busy, not that the SO exists.
    if (
      /duplicate|already (exists|in use)|ref.?number.*use/i.test(text) &&
      !/could not be locked/i.test(text)
    ) {
      return { existed: true };
    }
    throw e;
  }
}

/**
 * Send Sales Order creates that were already built and reviewed by
 * prepareSalesOrderCreatesForPos. Re-checks existence for the whole batch
 * with ONE fresh bulk fetch right before sending (ensureSalesOrderCreatedFast
 * above) instead of a live GET per PO, so an SO created by someone else
 * between the review and the send is still caught and reported instead of
 * duplicated — just without turning a 20-PO batch into 20 round trips that
 * can each individually time out.
 *
 * Returns { enabled, created[], existed[], failed[], total, cancelled }.
 */
export async function sendPreparedSalesOrderCreates(
  prepared,
  { supabase, settings, onProgress, concurrency = QB_SYNC_CONCURRENCY } = {}
) {
  if (!isQbEnabled(settings)) {
    return { enabled: false, created: [], existed: [], failed: [], total: 0, cancelled: false };
  }
  const list = prepared || [];
  return trackQbProcess(
    supabase,
    {
      type: "create-send",
      label: `Creating ${list.length} sales order${list.length === 1 ? "" : "s"} in QuickBooks`,
      total: list.length,
      poIds: list.map((p) => p.po?.id).filter(Boolean),
      source: "qb-sales-order",
      action: "create-send",
    },
    async (procId) => {
      const store = useQbSyncJobStore.getState();
      const created = [];
      const existed = [];
      const failed = [];

      // ONE fresh existence check for the whole batch, right before sending —
      // see ensureSalesOrderCreatedFast's doc comment for the reasoning and
      // the trade-off. Falls back to a live per-PO check (the old behavior)
      // only if this bulk fetch itself fails.
      refreshQbTransportTuning();  // fire-and-forget: never block the click
      // Instant by default: what we already know, locally. The QuickBooks
      // pre-check is opt-in (soPrecheckEnabled) because it cost 40-70s per
      // click on this company file — see that function's comment.
      const existingRefs = soPrecheckEnabled(settings)
        ? await fetchExistingSoRefs(settings)
        : localExistingSoRefs(list);

      // Bounded concurrency (several POSTs in flight) + per-record persistence: each
      // PO's outcome is stamped onto its row and logged the moment it settles, so a
      // partial run is fully recorded and a re-run skips what already got created.
      const { cancelled } = await runPool(
        list,
        async ({ po, label, payload }) => {
          const poLabel = label || po?.po_number || "?";
          try {
            console.info("[QB] POST /sales-orders " + poLabel, payload);
            const res = await ensureSalesOrderCreatedFast(
              payload,
              // null = "don't consult a snapshot, just send it" — the
              // connector's idempotency key is the duplicate guard.
              soPrecheckEnabled(settings) ? existingRefs : null,
              settings
            );
            if (res.created) {
              created.push({ po: poLabel });
              await persistSyncResult(supabase, po, {
                action: "create",
                result: "created",
                soRef: payload?.ref_number,
              });
            } else if (res.existed) {
              existed.push({ po: poLabel });
              await persistSyncResult(supabase, po, {
                action: "create",
                result: "existed",
                soRef: payload?.ref_number,
              });
            } else {
              failed.push({ po: poLabel, error: res.reason || "skipped" });
              await persistSyncResult(supabase, po, {
                action: "create",
                result: "failed",
                error: res.reason || "skipped",
                soRef: payload?.ref_number,
              });
            }
          } catch (e) {
            // A4 — a timed-out create is "unknown", never "failed": the
            // connector may still deliver it and QB may still commit it.
            // Recording it as failed is how a duplicate SO gets created on
            // the retry.
            if (isUnknownOutcome(e)) {
              store.updateProcess(procId, { phase: `Verifying ${poLabel}` });
              const verdict = await reconcileTimedOutWrite(payload?.ref_number, {
                action: "create",
                writeKey: payload?.ref_number ? `so:${payload.ref_number}` : undefined,
              });
              if (verdict === "created") {
                created.push({ po: poLabel, lateConfirmed: true });
                await persistSyncResult(supabase, po, {
                  action: "create",
                  result: "created",
                  soRef: payload?.ref_number,
                });
                return;
              }
              if (verdict === "unknown") {
                failed.push({
                  po: poLabel,
                  error:
                    "timed out — QuickBooks may or may not have created this SO. " +
                    "Left as unknown; check QB before resending.",
                  unknown: true,
                });
                await persistSyncResult(supabase, po, {
                  action: "create",
                  result: "unknown",
                  soRef: payload?.ref_number,
                  error: e?.message || String(e),
                });
                return;
              }
            }
            console.warn("[QB] create failed for PO " + poLabel, e);
            failed.push({ po: poLabel, error: e?.message || String(e) });
            await persistSyncResult(supabase, po, {
              action: "create",
              result: "failed",
              error: e?.message || String(e),
              soRef: payload?.ref_number,
            });
          }
        },
        {
          concurrency,
          onProgress: (done, total) => {
            store.updateProcess(procId, { done, total, phase: "Creating in QuickBooks" });
            if (typeof onProgress === "function") onProgress(done, total);
          },
          shouldCancel: () => store.shouldCancel(procId),
        }
      );

      return { enabled: true, created, existed, failed, total: list.length, cancelled };
    },
    (result) => ({
      status: result.cancelled ? "cancelled" : "done",
      message: `Created ${result.created.length}, ${result.existed.length} already existed, ${result.failed.length} failed (of ${result.total})`,
      summary: {
        created: result.created.length,
        existed: result.existed.length,
        failed: result.failed.length,
        failedDetail: capDetail(result.failed),
      },
    })
  );
}

/**
 * Pull the live memos view from the connector and write memos onto matching
 * running_line_purchase_orders (matched by po_number). Mirrors the page's
 * handleMemoUpload parse, but sourced from QuickBooks instead of an xlsx.
 * Never clears a memo (blank memos are ignored), matching Brian's rule.
 *
 * `poNumbers` (optional): every PO number the caller wants checked against
 * the report. Any of those NOT present in the report at all (regardless of
 * whether it has a memo) comes back in `notFound` — that's the "possibly not
 * in QB" signal, distinct from "in QB but no memo yet".
 *
 * Returns { enabled, updated, seen, pairs, today, notFound }.
 */
export async function syncMemosFromQb({ supabase, settings, poNumbers = [] } = {}) {
  if (!isQbEnabled(settings)) {
    return { enabled: false, updated: 0, seen: 0, pairs: [], today: null, notFound: [] };
  }
  return trackQbProcess(
    supabase,
    {
      type: "memo-sync",
      label: "Syncing PO memos from QuickBooks",
      source: "qb-memos",
      action: "memo-sync",
      // Safe to blind-retry: it just re-reads the report and re-writes
      // whatever memo is live right now, same as re-clicking the button.
      retry: () => syncMemosFromQb({ supabase, settings, poNumbers }),
      initiator: { poNumbers },
    },
    () => syncMemosFromQbInner({ supabase, settings, poNumbers }),
    (result) => ({
      status: "done",
      message: `Memo sync: ${result.updated} PO memo${result.updated === 1 ? "" : "s"} updated (${result.seen} resolved, ${result.notFound?.length || 0} not in report, ${result.conflicts?.length || 0} conflicts)` +
        (result.writeErrors ? `, ${result.writeErrors} save error${result.writeErrors === 1 ? "" : "s"}` : ""),
      summary: {
        updated: result.updated,
        resolved: result.seen,
        notFound: result.notFound?.length || 0,
        conflicts: result.conflicts?.length || 0,
        ...(result.writeErrors ? { writeErrors: result.writeErrors } : {}),
        // plain PO-number strings — checked for but not in the report at all.
        notFoundDetail: capDetail(result.notFound),
        // [{ po, chosen, options, resolved }] — which POs had more than one
        // candidate memo and how it was (or wasn't) resolved.
        conflictDetail: capDetail(result.conflicts),
      },
    })
  );
}

async function syncMemosFromQbInner({ supabase, settings, poNumbers = [] }) {
  const { rows } = await fetchMemosReport({ settings });
  const today = new Date().toLocaleDateString("en-CA", { timeZone: "America/New_York" });

  // Group the report by PO number FIRST. Several rows can collapse onto one
  // PO — the number match is a prefix (so 167896, 167896R and 167896-2 all
  // land on 167896), and a company file can carry more than one sales order
  // for the same PO. The old code pushed every row into a flat list and wrote
  // them in order, so whichever row came last silently won: PO 167896 has two
  // SOs and "replacement" overwrote "not confirmed yet" with nothing reported.
  const byPo = new Map();
  const seenPoNumbers = new Set();
  for (const r of rows || []) {
    const numRaw = r?.Num ?? r?.num;
    const memoRaw = r?.Memo ?? r?.memo;
    const typeRaw = r?.Type ?? r?.type;
    if (numRaw == null) continue;
    // The view is meant to be sales orders only, but a report that ever
    // returned another transaction type under the same Num would otherwise
    // overwrite the SO's memo.
    if (typeRaw != null && !/sales\s*order/i.test(String(typeRaw))) continue;
    const num = String(numRaw).trim();
    const m = num.match(/^(\d{4,})/);
    if (!m) continue;
    const po = m[1];
    seenPoNumbers.add(po);
    const memo = memoRaw == null ? "" : String(memoRaw).trim();
    if (!memo) continue; // never clear a memo
    if (!byPo.has(po)) byPo.set(po, []);
    byPo.get(po).push({ num, memo });
  }

  // Resolve each PO to at most one memo, deterministically.
  const pairs = [];
  const conflicts = [];
  for (const [po, rowsForPo] of byPo) {
    if (rowsForPo.length === 1) {
      pairs.push({ po, memo: rowsForPo[0].memo });
      continue;
    }
    const distinct = [...new Set(rowsForPo.map((r) => r.memo))];
    if (distinct.length === 1) {
      pairs.push({ po, memo: distinct[0] });
      continue;
    }
    // An exact Num match beats a prefix match — "167896" outranks "167896R".
    const exact = rowsForPo.filter((r) => r.num === po);
    if (exact.length === 1) {
      pairs.push({ po, memo: exact[0].memo });
      conflicts.push({ po, chosen: exact[0], options: rowsForPo, resolved: "exact-num" });
      continue;
    }
    // Genuinely ambiguous: leave the existing memo alone rather than pick one
    // at random, and report it so it can be settled in QuickBooks.
    conflicts.push({ po, chosen: null, options: rowsForPo, resolved: "skipped" });
  }

  // Write the resolved memos back onto the matching POs (never clearing one).
  // This loop + `updated` were dropped in a refactor, leaving `updated`
  // undefined at the return below (a ReferenceError every call) — restored here.
  let updated = 0;
  let writeErrors = 0;
  if (supabase && pairs.length) {
    // Read what's stored first so unchanged memos aren't rewritten (a memo
    // pull used to issue one UPDATE per PO every time, changed or not).
    // Chunked: the .in() list rides in the URL.
    const stored = new Map(); // po_number -> [memo, ...]
    const poList = pairs.map((p) => p.po);
    for (let i = 0; i < poList.length; i += PO_ID_CHUNK) {
      const { data, error } = await supabase
        .from("running_line_purchase_orders")
        .select("po_number,memo")
        .in("po_number", poList.slice(i, i + PO_ID_CHUNK));
      if (error) {
        // Can't compare this chunk — its POs have no stored entry, so they
        // are written as before.
        console.warn("[QB] memo sync: couldn't read stored memos", error);
        continue;
      }
      for (const row of data || []) {
        const key = String(row.po_number);
        if (!stored.has(key)) stored.set(key, []);
        stored.get(key).push(row.memo);
      }
    }
    for (const { po, memo } of pairs) {
      const have = stored.get(po);
      if (have && have.every((m) => sameValue(m, memo))) continue; // unchanged
      const { data, error } = await supabase
        .from("running_line_purchase_orders")
        .update({ memo, memo_updated_at: today })
        .eq("po_number", po)
        .select("id");
      if (error) {
        writeErrors++;
        console.warn("[QB] memo sync: couldn't save memo for PO " + po, error);
      } else if (data?.length) {
        updated++;
      }
    }
  }

  const notFound = (poNumbers || [])
    .map((p) => String(p ?? "").trim())
    .filter((p) => p && !seenPoNumbers.has(p));

  // Start/finish logging for this whole operation is handled by the
  // trackQbProcess wrapper in syncMemosFromQb above — this inner function
  // just returns the numbers for its summarize() callback to report.
  return { enabled: true, updated, seen: pairs.length, pairs, today, notFound, conflicts, writeErrors };
}

/**
 * Push current PLM data onto each selected PO's EXISTING QB Sales Order,
 * built from the configured Sales-Order-Update mapping (same mechanism as
 * createSalesOrdersForPos — see qbMapping.js). POs with no SO in QB yet are
 * skipped and reported — this never creates one (use createSalesOrdersForPos
 * / the "Create in QB" button for that). Never throws for a single PO — one
 * failure doesn't abort the batch.
 *
 * `priceOverridesByPoId` (optional): Map of po.id -> Map(sku_number -> new
 * price). Lets a caller that already has newly-computed per-line prices
 * (e.g. POLinesView's rebill calculator at a newly chosen lock date) push
 * THOSE instead of whatever the mapping's Price source resolves to for that
 * line, without changing behavior for callers that don't pass it (they get
 * whatever the mapping resolves, same as create).
 *
 * Returns { enabled, updated[], notFound[], failed[], total }.
 */
export async function updateSalesOrdersForPos(pos, { supabase, settings, onProgress, priceOverridesByPoId } = {}) {
  if (!isQbEnabled(settings)) {
    return { enabled: false, updated: [], notFound: [], failed: [], total: 0 };
  }
  const list = pos || [];
  return trackQbProcess(
    supabase,
    {
      type: "so-update",
      label:
        list.length === 1
          ? `Updating sales order for PO ${list[0]?.po_number || list[0]?.id || "?"}`
          : `Updating ${list.length} sales orders in QuickBooks`,
      total: list.length,
      poIds: list.map((p) => p.id).filter(Boolean),
      source: "qb-sales-order",
      action: "so-update",
    },
    (procId) => updateSalesOrdersForPosInner(list, { supabase, settings, onProgress, priceOverridesByPoId, procId }),
    (result) => ({
      status: result.cancelled ? "cancelled" : "done",
      message: `Updated ${result.updated.length}, ${result.notFound.length} not in QB, ${result.failed.length} failed (of ${result.total})`,
      summary: {
        updated: result.updated.length,
        notFound: result.notFound.length,
        failed: result.failed.length,
        failedDetail: capDetail(result.failed),
        notFoundDetail: capDetail(result.notFound),
      },
    })
  );
}

async function updateSalesOrdersForPosInner(list, { supabase, settings, onProgress, priceOverridesByPoId, procId }) {
  const store = useQbSyncJobStore.getState();
  const updated = [];
  const notFound = [];
  const failed = [];
  const mappingText = getSoUpdateMappingText(settings);

  // Same bulk reads as the prepare flow: one QuickBooks query for the SOs
  // (with lines), one Supabase query for every PO's lines, one for the metal
  // locks — instead of two GETs and two queries PER PO.
  refreshQbTransportTuning();  // fire-and-forget: never block the click
  const bulk = await fetchSalesOrderMap(settings, list);
  const linesByPo = await fetchPoLinesBulk(supabase, list);
  const locksByDate = await fetchLocksBulk(supabase, list);

  let cancelled = false;
  for (let i = 0; i < list.length; i++) {
    if (store.shouldCancel(procId)) {
      cancelled = true;
      break;
    }
    const po = list[i];
    const label = po.po_number || (po.id ? String(po.id).slice(0, 8) : "?");
    try {
      if (!po.po_number) throw new Error("PO has no PO number");
      const ref = String(po.po_number);
      let existingSo = bulk ? bulk.map.get(ref) : undefined;
      if (!existingSo) {
        // Absent from a COMPLETE bulk result really means "not in QB"; absent
        // from a capped/failed one proves nothing, so check that PO directly.
        if (bulk && !bulk.truncated) {
          notFound.push({ po: label });
          continue;
        }
        existingSo = await findSalesOrder(ref);
        if (!existingSo) {
          notFound.push({ po: label });
          continue;
        }
      }
      const lines = linesByPo.get(po.id) || [];
      // The metal lock the price was computed at, so the mapping can stamp it
      // onto the line (default: Other1 = Silver Lock Date). Keyed on the PO's
      // chosen lock_date — POLinesView saves that before pushing, so this
      // reads the lock the new price actually came from. Best-effort: a
      // missing row just leaves the rate sources empty and the date falling
      // back to po.lock_date.
      const lockInfo = po.lock_date
        ? locksByDate.get(String(po.lock_date)) || { date: po.lock_date }
        : null;
      const priceOverrides = priceOverridesByPoId?.get(po.id);
      const { payload, unrecognizedFields, matchReport, addedCount, orphanQbLines } =
        buildSalesOrderUpdatePayloadFromMapping(
          po,
          lines,
          existingSo,
          mappingText,
          priceOverrides,
          lockInfo
        );
      if (unrecognizedFields.length) {
        throw new Error(
          `Mapping has unrecognized QB field(s): ${unrecognizedFields.join(", ")} — ` +
            `known header fields: ${Object.keys(SO_UPDATE_HEADER_FIELD_KEYS).join(", ")}; ` +
            `line fields: ${Object.keys(SO_UPDATE_LINE_FIELD_KEYS).join(", ")}; ` +
            `or Custom:<exact QB field name>`
        );
      }
      // Every direct "Update this SO in QB" push is a deliberate real change
      // (no unchanged-skip here, unlike the batch preview flow) — always
      // stamp the memo (stampUpdatedMemo, above).
      payload.memo = stampUpdatedMemo(existingSo?.memo ?? po.memo ?? "");
      // Logged so the payload can be compared against the connector's request
      // log directly. If this prints but no PATCH /sales-orders/<n> shows up
      // on the connector, the request never left the browser.
      console.info("[QB] PATCH /sales-orders/" + po.po_number, payload);
      // existingSo was read moments ago (no GET inside), and the shared sender
      // supplies the in-flight guard and the timeout reconcile the batch path
      // uses — a timed-out PATCH is "unknown", never blindly "failed".
      const r = await sendSoUpdateGuarded(po, payload, {
        settings,
        existingSo,
        recheckAddLines: false,
        onVerifying: () => store.updateProcess(procId, { phase: `Verifying ${label}` }),
      });
      // repriced = lines whose rate actually moved, so the caller can say
      // "2 lines repriced" instead of a bare "updated" (and so a surprise
      // add_lines count is visible rather than silently duplicating the SO).
      const repriced = (matchReport || []).filter(
        (m) => m.newRate != null && String(m.oldRate) !== String(m.newRate)
      ).length;
      if (r.outcome === "updated") {
        updated.push({
          po: label,
          matched: matchReport?.length || 0,
          repriced,
          added: addedCount || 0,
          lines: matchReport || [],
          orphans: orphanQbLines || [],
          // What went to QB's header custom fields (data extensions), so a
          // mapping pointed at a field name that doesn't exist in this
          // company file shows up as "sent X" with the SO still unchanged,
          // instead of failing silently.
          customFields: payload.custom_fields || null,
          silverLockDate: payload.silver_lock_date ?? null,
          ...(r.lateConfirmed ? { lateConfirmed: true } : {}),
        });
        await persistSyncResult(supabase, po, {
          action: "update",
          result: "synced",
          soRef: po.po_number,
        });
        // Keep our own memo column in step with what QuickBooks now has,
        // instead of waiting on the next scheduled memo pull.
        await persistLocalMemo(supabase, po, payload.memo);
      } else if (r.outcome === "notFound") {
        notFound.push({ po: label });
        await persistSyncResult(supabase, po, { action: "update", result: "not_found" });
      } else if (r.outcome === "unknown") {
        failed.push({
          po: label,
          error:
            "timed out — QuickBooks may or may not have applied this. " +
            "Left as unknown; re-check before resending.",
          unknown: true,
        });
        await persistSyncResult(supabase, po, {
          action: "update",
          result: "unknown",
          soRef: po.po_number,
          error: r.error,
        });
      } else if (r.blocked) {
        failed.push({ po: label, error: r.error });
      } else {
        failed.push({ po: label, error: r.error || "skipped" });
        await persistSyncResult(supabase, po, {
          action: "update",
          result: "failed",
          error: r.error || "skipped",
        });
      }
    } catch (e) {
      console.warn("[QB] update failed for PO " + label, e);
      failed.push({ po: label, error: e?.message || String(e) });
      await persistSyncResult(supabase, po, {
        action: "update",
        result: "failed",
        error: e?.message || String(e),
      });
    }
    store.updateProcess(procId, { done: i + 1, total: list.length, phase: "Updating in QuickBooks" });
    if (typeof onProgress === "function") onProgress(i + 1, list.length);
  }

  return { enabled: true, updated, notFound, failed, total: list.length, cancelled };
}
