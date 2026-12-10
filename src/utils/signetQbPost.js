// Signet chargeback -> QuickBooks payloads. PURE: no network, no Supabase, so it is unit-tested and the UI preview
// is exactly what the connector is asked to validate. Nothing here talks to QuickBooks.
//
// A chargeback becomes a QB CREDIT MEMO: CM# = the Signet chargeback number, PO # = the PO, one "Chargebacks" line.
// A repayment (Signet paid the RP line back) becomes an INVOICE with the same shape (what Zales owes goes back up).
import { QB_SALES_ORDER_CUSTOMER } from "./qbClient.js";
import { classifyRef } from "./signetRef.js";

export const QB_REF_MAX = 11; // QuickBooks RefNumber limit
export const QB_PO_MAX = 25; // QuickBooks PO # limit
export const QB_CHARGEBACK_ITEM = "Chargebacks";
export const TOO_LONG_MSG = `Number too long for QuickBooks (max ${QB_REF_MAX}). Enter a short number`;
export const NO_PO_NOTE = "No PO on this chargeback - the PO # on the QuickBooks document will be left empty.";

const clean = (v) => String(v ?? "").trim();
const cents = (n) => Math.round(Number(n) * 100) / 100;
export const qbAmount = (n) => cents(n).toFixed(2);
export const moneyText = (n) => `$${cents(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const upperRef = (v) => clean(v).toUpperCase();
export const SHORT_NUMBER_NOTE = "Short number for QuickBooks (full Signet reference is in the memo)";

/** First free candidate: `cand`, else cand trimmed + "-2", "-3"... (kept within QB_REF_MAX). Only used on a real collision. */
function collide(cand, used) {
  if (!used.has(upperRef(cand))) return cand;
  for (let n = 2; ; n++) {
    const suf = `-${n}`;
    const c = cand.slice(0, QB_REF_MAX - suf.length) + suf;
    if (!used.has(upperRef(c))) return c;
  }
}
/** First free `${head}${n}` (n = 1, 2, ...) that still fits in QB_REF_MAX, or null. */
function counted(head, used) {
  for (let n = 1; `${head}${n}`.length <= QB_REF_MAX; n++) if (!used.has(upperRef(`${head}${n}`))) return `${head}${n}`;
  return null;
}

/**
 * A short, readable QuickBooks number for a Signet reference longer than QB_REF_MAX (11). ALWAYS returns a valid number.
 * used: Set of numbers already taken (saved qb_cm_ref / qb_repayment_ref values plus the rest of the batch); the QuickBooks
 * duplicate check still runs on the result. opts.po: the chargeback's PO (used for LP when the reference has none).
 *   CB<digits>[suffix] (FRT, QCCB, ...)                   -> drop the leading "CB0" (else "CB"), keep the rightmost 11 characters (CB01544141FRT -> 1544141FRT)
 *   LP<PO>SKU...                                           -> LP<PO>-<n>, first free n (the existing counter rule)
 *   QC<PO>/<line>SKU... or <PO>/<line>QCCB                 -> QC<PO>-<line> (PO = last 6 digits), else QC<PO>-<n>
 *   ZALELATE... / PAC... / anything else                   -> ZL / PA / UN + the last 9 characters of the reference
 *   <original>RP (repayment invoice)                   -> the original's short number + "R", trimmed from the LEFT to 11 (CB01520871RP -> CB01520871R, CB01544141FRTRP -> 1544141FRTR)
 * A candidate that is already used gets "-2", "-3"... (only on collision), still within 11 characters.
 */
export function shortNumberFor(reference, { used = new Set(), po = "" } = {}) {
  const ref = clean(reference);
  const taken = new Set([...used].map(upperRef));
  if (!ref || ref.length <= QB_REF_MAX) return ref;
  if (/RP$/i.test(ref) && ref.replace(/RP$/i, "").length > 0) {
    const base = ref.replace(/RP$/i, "");
    const short = base.length <= QB_REF_MAX ? base : shortNumberFor(base, { used: new Set(), po });
    return collide(`${short}R`.slice(-QB_REF_MAX), taken); // trimmed from the LEFT so the R (and any suffix) stay
  }
  const cl = classifyRef(ref);
  // CB...: drop the leading "CB0" (or just "CB"), keep the rightmost 11 characters, so a suffix like FRT/QCCB is never cut.
  if (/^CB\d+[A-Z]*$/i.test(ref)) return collide(ref.replace(/^CB0?/i, "").slice(-QB_REF_MAX), taken);
  if (cl.kind === "late" && /^LP/i.test(ref)) {
    const p = clean(cl.po) || clean(po);
    const n = /^\d+$/.test(p) ? counted(`LP${p}-`, taken) : null;
    if (n) return n;
  }
  if (cl.kind === "qc" && cl.po) {
    const p = cl.po.slice(-6);
    const exact = cl.line ? `QC${p}-${cl.line}` : "";
    if (exact && exact.length <= QB_REF_MAX && !taken.has(upperRef(exact))) return exact;
    const n = counted(`QC${p}-`, taken);
    if (n) return n;
  }
  const prefix = cl.kind === "zales_late" ? "ZL" : cl.kind === "allowance" ? "PA" : "UN";
  return collide(`${prefix}${ref.slice(-(QB_REF_MAX - 2))}`, taken);
}

/**
 * The QuickBooks document number for a Signet reference.
 * Fits in 11 chars -> used exactly as Signet writes it (CB01520871 stays CB01520871, no reformatting).
 * Too long -> shortened automatically (shortNumberFor): `number` / `suggestion` hold the short number, which is
 * accepted by default (nothing to type); `fits` is false and `shortened` true so the UI can say so. opts: { used, po }.
 */
export function qbNumberFor(reference, opts = {}) {
  const ref = clean(reference);
  if (ref.length <= QB_REF_MAX) return { ref, fits: !!ref, shortened: false, number: ref, suggestion: ref, message: ref ? "" : "No reference" };
  const short = shortNumberFor(ref, opts);
  return { ref, fits: false, shortened: true, number: short, suggestion: short, message: "" };
}

/**
 * Resolve the number actually used. overrideNumber === undefined/null -> the automatic one (the reference, or its short number).
 * A typed value wins. An EMPTY string (the user cleared the field) on a reference that doesn't fit is the only blocked case,
 * and so is a typed value longer than 11 characters.
 */
function resolveNumber(reference, overrideNumber, opts = {}) {
  const base = qbNumberFor(reference, opts);
  const typed = overrideNumber == null ? null : clean(overrideNumber);
  const number = typed == null ? base.number : typed !== "" ? typed : base.fits ? base.number : "";
  const errors = [];
  if (!number) errors.push(TOO_LONG_MSG);
  else if (number.length > QB_REF_MAX) errors.push(TOO_LONG_MSG);
  return { number, suggestion: base.suggestion, tooLong: base.shortened, errors };
}

function poFields(po) {
  const p = clean(po);
  if (!p) return { po: "", errors: [], note: NO_PO_NOTE };
  if (p.length > QB_PO_MAX) return { po: p, errors: [`PO number too long for QuickBooks (max ${QB_PO_MAX})`], note: "" };
  return { po: p, errors: [], note: "" };
}

/**
 * Credit memo for one chargeback (never combined with another).
 * overrides: { number, txnDate, customer }
 * -> { ok, errors, number, suggestion, tooLong, payload, preview }
 */
export function buildCreditMemoPayload(deduction, memo, overrides = {}) {
  const d = deduction || {};
  const reference = clean(d.reference);
  const amount = cents(Math.abs(Number(d.amount)));
  const typed = clean(memo);
  const n = resolveNumber(reference, overrides.number, { used: overrides.used, po: d.po_number });
  const po = poFields(d.po_number);
  const customer = overrides.customer || QB_SALES_ORDER_CUSTOMER;
  const errors = [...n.errors, ...po.errors];
  if (!reference) errors.push("This chargeback has no Signet reference");
  if (!(amount > 0)) errors.push("Amount must be more than 0");
  if (overrides.txnDate && !/^\d{4}-\d{2}-\d{2}$/.test(overrides.txnDate)) errors.push("Date must be YYYY-MM-DD");

  // Memo is optional: nothing typed -> just "Signet ref <full reference>"; typed -> "<typed> | Signet ref <full reference>".
  const memoText = typed ? `${typed} | Signet ref ${reference}` : `Signet ref ${reference}`;
  const payload = {
    customer,
    ref_number: n.number,
    ...(po.po ? { po_number: po.po } : {}),
    memo: memoText,
    ...(overrides.txnDate ? { txn_date: overrides.txnDate } : {}),
    lines: twoLines(amount, memoText, reference), // line 1: amount, description == memo. line 2: $0.00, "Signet ref <ref>"
  };
  return {
    ok: errors.length === 0, errors, number: n.number, suggestion: n.suggestion, tooLong: n.tooLong, payload,
    preview: previewOf("Credit memo", { number: n.number, customer, po: po.po, noPo: po.note, item: QB_CHARGEBACK_ITEM, amount, memo: memoText, ref: reference }),
  };
}

/**
 * Invoice that adds a repaid chargeback back. rpLine = the saved RP row ({ vendor_invoice, amount, payment_date, status }).
 * overrides: { number, txnDate, customer }
 */
export function buildRepaymentSoPayload(deduction, rpLine, overrides = {}) {
  const d = deduction || {}, rp = rpLine || {};
  const original = clean(d.reference), rpRef = clean(rp.vendor_invoice);
  const amount = cents(Math.abs(Number(rp.amount)));
  const n = resolveNumber(rpRef, overrides.number, { used: overrides.used, po: d.po_number });
  const po = poFields(d.po_number);
  const customer = overrides.customer || QB_SALES_ORDER_CUSTOMER;
  const errors = [...n.errors, ...po.errors];
  if (!rpRef) errors.push("No repayment line found for this chargeback");
  if (!(amount > 0)) errors.push("Repayment amount must be more than 0");
  if (rpRef && rp.status !== "PAID") errors.push("Signet has not paid this repayment yet (status " + (rp.status || "unknown") + ")");
  if (overrides.txnDate && !/^\d{4}-\d{2}-\d{2}$/.test(overrides.txnDate)) errors.push("Date must be YYYY-MM-DD");

  const memoText = `Repayment of ${original} (${rpRef})`;
  const payload = {
    customer,
    ref_number: n.number,
    ...(po.po ? { po_number: po.po } : {}),
    memo: memoText,
    ...(overrides.txnDate ? { txn_date: overrides.txnDate } : {}),
    lines: invoiceTwoLines(amount, memoText, rpRef), // line 2 carries the repayment reference
  };
  return {
    ok: errors.length === 0, errors, number: n.number, suggestion: n.suggestion, tooLong: n.tooLong, payload,
    preview: previewOf("Invoice", { number: n.number, customer, po: po.po, noPo: po.note, item: QB_CHARGEBACK_ITEM, amount, memo: memoText, ref: rpRef }),
  };
}

/**
 * The two lines on every new credit memo:
 *   1: Chargebacks, the amount, description = the memo text.
 *   2: Chargebacks, 0.00, description = "Signet ref <ref>" (amount only, no quantity/rate), so the reference is always a line.
 */
/** Same two lines for an invoice. Invoice lines take quantity + rate (not an amount-only line): 1 x amount, then 1 x 0.00. */
export function invoiceTwoLines(amount, memoText, ref) {
  return [
    { item: QB_CHARGEBACK_ITEM, quantity: "1", rate: qbAmount(amount), description: memoText },
    { item: QB_CHARGEBACK_ITEM, quantity: "1", rate: "0.00", description: signetRefTag(ref) },
  ];
}

export function twoLines(amount, memoText, ref) {
  return [
    { item: QB_CHARGEBACK_ITEM, amount: qbAmount(amount), description: memoText },
    { item: QB_CHARGEBACK_ITEM, amount: "0.00", description: signetRefTag(ref) },
  ];
}

function previewOf(kind, f) {
  const l2 = signetRefTag(f.ref);
  const lines = [
    `${kind} ${f.number || "(number needed)"}`,
    `Customer: ${f.customer}`,
    `PO #: ${f.po || "(empty)"}`,
    `Memo: ${f.memo}`,
    `Line 1: ${f.item}, ${moneyText(f.amount)}, ${f.memo}`,
    `Line 2: ${f.item}, ${moneyText(0)}, ${l2}`,
  ];
  if (f.noPo) lines.push(f.noPo);
  return { kind, number: f.number, customer: f.customer, po: f.po, item: f.item, amount: f.amount, memo: f.memo, text: lines.join("\n") };
}

// ── idempotency / duplicate guards ─────────────────────────────────────────

/** Local guard: a deduction already saved as posted can never be posted again. kind: "cm" | "so". */
export function alreadyPostedMessage(deduction, kind = "cm") {
  const d = deduction || {};
  if (kind === "cm" && (d.qb_txn_id || d.qb_cm_ref)) return `Already added to QuickBooks${d.qb_cm_ref ? ` as ${d.qb_cm_ref}` : ""}.`;
  if (kind === "so" && (d.qb_repayment_txn_id || d.qb_repayment_ref)) return `Repayment already added to QuickBooks${d.qb_repayment_ref ? ` as ${d.qb_repayment_ref}` : ""}.`;
  return "";
}

/**
 * Read the connector's duplicate answer. Accepts a dry-run result ({ duplicate_check:{checked,found,error?} })
 * or a plain "found it" record. -> { state: "clear"|"duplicate"|"unchecked", message }
 * "unchecked" (the lookup failed) is NOT clear: the UI must not offer the confirm button on it.
 */
export function duplicateState(check, label = "credit memo", number = "") {
  if (!check) return { state: "unchecked", message: "Duplicate check has not run." };
  if (check.error) return { state: "unchecked", message: `Couldn't check QuickBooks for an existing ${label}: ${check.error}` };
  const found = Array.isArray(check.found) ? check.found.length > 0 : Boolean(check.found);
  if (found) return { state: "duplicate", message: `QuickBooks already has ${label} ${number}. Not creating a second one.` };
  if (check.checked === false) return { state: "unchecked", message: "QuickBooks was not checked for duplicates." };
  return { state: "clear", message: `No ${label} ${number} in QuickBooks yet.` };
}

/** The key the connector dedupes on (matches its default `cm:{ref}` / `inv:{ref}`), so retries can never double-post. */
export const idempotencyKeyFor = (kind, number) => `${kind === "so" ? "inv" : "cm"}:${clean(number)}`;

/** Fields saved on the signet_deductions row after a real create. */
export function savedFieldsAfterCreate(kind, { number, txnId, who, at, memo }) {
  if (kind === "so") return { qb_repayment_ref: number, qb_repayment_txn_id: txnId };
  // `memo` = the FULL memo that went to QuickBooks (typed + " | Signet ref <ref>"): the page memo box gets the same text.
  return { qb_cm_ref: number, qb_txn_id: txnId, qb_posted_by: who || null, qb_posted_at: at, ...(clean(memo) ? { note: clean(memo) } : {}) }; // status is NOT touched: the row stays in its list, marked "In QuickBooks"
}

/** Pull the QuickBooks txn id out of a create response (connector returns txn_id). */
export function txnIdOf(created) {
  return clean(created?.txn_id || created?.TxnID || created?.id) || "";
}

/** Repayment can be added once: Signet PAID the RP line, the chargeback is in QB as a credit memo, no repayment posted yet. */
export function repaymentEligibility(deduction, rpLine) {
  const d = deduction || {};
  if (alreadyPostedMessage(d, "so")) return { ok: false, reason: alreadyPostedMessage(d, "so") };
  if (!d.qb_txn_id && !d.qb_cm_ref) return { ok: false, reason: "Add the chargeback to QuickBooks first." };
  if (!rpLine) return { ok: false, reason: "No repayment line saved for this chargeback." };
  if (rpLine.status !== "PAID") return { ok: false, reason: "Signet has not paid the repayment yet." };
  return { ok: true, reason: "" };
}

// ── automatic posting after an upload ──────────────────────────────────────
// Only two kinds are ever auto-posted; everything else stays in the list for a person to review.
//   (a) CB price variance whose number fits QuickBooks as Signet writes it (CB01520871) -> CM# = that number.
//   (b) LP late charge (LP<6-digit PO>SKU...) -> CM# = "LP" + PO + "-" + n (n = next free counter for that PO).
export const AUTO_CAP = 50;
const CB_RE = /^CB\d+$/i;
const upper = (v) => clean(v).toUpperCase();

/** Why this chargeback is NOT auto-posted, or "" if it is eligible. `opts.postedOn(d)` (optional) gives its Signet posting date. */
export function autoSkipReason(d, opts = {}) {
  const x = d || {};
  if (x.qb_cm_ref || x.qb_txn_id) return "Already in QuickBooks";
  if (x.status !== "new") return x.status === "disputed" ? "Disputed, not auto-posted" : "Already closed";
  if (opts.postedOn) {
    const on = opts.postedOn(x);
    if (!on || on < (opts.dataStart || "2026-01-01")) return "Before the data start date";
  }
  if (!(Number(x.amount) > 0)) return "Amount is not more than 0";
  const ref = clean(x.reference);
  if (!ref) return "No reference";
  const cl = classifyRef(ref);
  if (cl.isRepayment) return "Repayment line, not a chargeback";
  if (x.type === "price_variance" && CB_RE.test(ref)) return ref.length <= QB_REF_MAX ? "" : "Number too long for QuickBooks, needs a short number";
  if (x.type === "late" && /^LP/i.test(ref)) {
    if (!/^\d{6}$/.test(clean(x.po_number) || cl.po || "")) return "Late charge without a 6-digit PO, needs review";
    return "";
  }
  if (x.type === "price_variance") return "Price variance with a suffix (FRT/other), needs review";
  const why = { qc: "QC chargeback, reviewed by hand", zales_late: "Zales late fee, reviewed by hand", allowance: "Allowance (PAC), reviewed by hand", late: "Late charge in an unexpected format, needs review" };
  return why[x.type] || "Unknown chargeback type, needs review";
}
export const autoEligible = (d, opts) => autoSkipReason(d, opts) === "";

/**
 * The CM# to use for an auto-posted chargeback. usedRefs: Set of numbers already taken (saved qb_cm_ref values
 * plus any found in QuickBooks). CB numbers are never touched; LP gets the first free LP<PO>-<n>.
 * -> { number } or { skip: reason }
 */
export function autoCmNumber(d, usedRefs = new Set()) {
  const used = new Set([...usedRefs].map(upper));
  const ref = clean(d?.reference);
  if (CB_RE.test(ref)) {
    if (ref.length > QB_REF_MAX) return { skip: "Number too long for QuickBooks, needs a short number" };
    return used.has(upper(ref)) ? { skip: `CM# ${ref} is already used in QuickBooks` } : { number: ref };
  }
  const po = clean(d?.po_number) || classifyRef(ref).po || "";
  if (!/^\d{6}$/.test(po)) return { skip: "Late charge without a 6-digit PO, needs review" };
  for (let n = 1; ; n++) {
    const number = `LP${po}-${n}`;
    if (number.length > QB_REF_MAX) return { skip: `No free short number left for PO ${po} (${number} is over ${QB_REF_MAX} characters)` };
    if (!used.has(number)) return { number };
  }
}

/**
 * Plan one auto-post batch. usedRefs = all saved qb_cm_ref values (a Set or array).
 * -> { toPost: [{ item, number }], skipped: [{ item, reason }], waiting, total, totalAll }
 * total = dollars in toPost (what the confirm shows); waiting = eligible ones past the cap ("run again").
 * Numbers handed out within the batch are reserved, so two LP charges on one PO get -1 and -2.
 */
export function planAutoPost(deductions, usedRefs = [], { cap = AUTO_CAP, ...opts } = {}) {
  const used = new Set([...usedRefs].map(upper));
  const toPost = [], skipped = [];
  let waiting = 0;
  for (const item of deductions || []) {
    if (item.status !== "new" || item.qb_cm_ref || item.qb_txn_id) continue; // done / disputed / already posted: not a candidate
    const why = autoSkipReason(item, opts);
    if (why) { skipped.push({ item, reason: why }); continue; }
    const n = autoCmNumber(item, used);
    if (n.skip) { skipped.push({ item, reason: n.skip }); continue; }
    if (toPost.length >= cap) { waiting++; continue; }
    used.add(upper(n.number));
    toPost.push({ item, number: n.number });
  }
  const total = Math.round(toPost.reduce((a, x) => a + Number(x.item.amount), 0) * 100) / 100;
  return { toPost, skipped, waiting, total };
}

/**
 * Run a plan one item at a time. post(entry) -> { ok } | { skip, message } (not posted, batch continues) | { unknown, message } | { message } (both stop the batch).
 * The FIRST failure or unknown outcome stops the batch; nothing after it is attempted.
 * -> { posted: [{ entry, result }], stoppedAt: { entry, result } | null, notAttempted: [entry] }
 */
export async function runAutoPost(toPost, post) {
  const posted = [], skippedLater = [];
  for (let i = 0; i < toPost.length; i++) {
    const entry = toPost[i];
    const result = await post(entry);
    if (result?.skip) { skippedLater.push({ entry, reason: result.message || "Skipped" }); continue; } // e.g. the CM# is already in QB: not a write failure
    if (!result?.ok) return { posted, skippedLater, stoppedAt: { entry, result: result || { message: "No answer" } }, notAttempted: toPost.slice(i + 1) };
    posted.push({ entry, result });
  }
  return { posted, skippedLater, stoppedAt: null, notAttempted: [] };
}

/** Group skip reasons for the summary: [{ reason, count, examples: [reference,...] }]. */
export function groupSkipped(skipped) {
  const m = new Map();
  for (const { item, reason } of skipped) {
    if (!m.has(reason)) m.set(reason, { reason, count: 0, examples: [] });
    const g = m.get(reason); g.count++; if (g.examples.length < 3) g.examples.push(item.reference);
  }
  return [...m.values()].sort((a, b) => b.count - a.count);
}

/**
 * The question shown after an upload. Pure so the exact wording is tested.
 * -> { title, willPost, review: [line], waiting }
 */
export function autoPromptText(plan, { examples = 5 } = {}) {
  const n = plan.toPost.length;
  const nums = plan.toPost.slice(0, examples).map((x) => x.number).join(", ");
  const more = n > examples ? `, and ${n - examples} more` : "";
  const review = groupSkipped(plan.skipped).map((g) => `${g.count} for review, not posted: ${g.reason} (${g.examples.join(", ")}${g.count > g.examples.length ? ", ..." : ""})`);
  return {
    title: `Post ${n} chargeback${n === 1 ? "" : "s"} to QuickBooks? (${moneyText(plan.total)})`,
    willPost: `Will post as credit memos: ${nums}${more}.`,
    review,
    waiting: plan.waiting > 0 ? `${plan.waiting} more are waiting (limit ${AUTO_CAP} per run). Use "Post eligible now" afterwards.` : "",
  };
}

// ── editing the memo of a credit memo that is already in QuickBooks ─────────
// Memo and description are the same text: one new text becomes the header Memo AND the Chargebacks line Desc.
export const QB_MEMO_MAX = 4095;

export const signetRefTag = (ref) => `Signet ref ${clean(ref)}`;

/** Text + " | Signet ref <ref>", unless the text already contains the tag. Empty text stays empty (never invents a memo). */
export function withSignetRef(text, ref) {
  const t = clean(text), r = clean(ref);
  if (!t || !r) return t;
  return t.toLowerCase().includes(signetRefTag(r).toLowerCase()) ? t : `${t} | ${signetRefTag(r)}`;
}

/** What the pencil dialog starts with for a row in QuickBooks: the page memo with the Signet ref added (or just the tag if the memo is empty). */
export function memoPrefillForEdit(note, ref) {
  return clean(note) ? withSignetRef(note, ref) : clean(ref) ? signetRefTag(ref) : "";
}

/**
 * { ok, errors, memo, description, changed } for the text in the edit dialog. `current` = the memo QuickBooks has now.
 * Memo and description are the same text. If `ref` is given and the typed text does not already contain
 * "Signet ref <ref>", " | Signet ref <ref>" is appended so the reference is always there. An empty field is refused
 * (nothing is invented from it, and the QuickBooks memo is never blanked).
 */
export function memoEditPlan(current, text, ref = "") {
  const typed = clean(text), errors = [];
  if (!typed) errors.push("The memo box is empty. Type the text to put in QuickBooks; an empty memo is never sent.");
  const memo = withSignetRef(typed, ref);
  if (memo.length > QB_MEMO_MAX) errors.push(`Memo too long for QuickBooks (max ${QB_MEMO_MAX})`);
  return { ok: errors.length === 0, errors, memo, description: memo, changed: memo !== clean(current) };
}

/** Turn a connector error ({ status, detail, message }) into { kind, message } for the dialog. */
export function memoEditError(e) {
  const detail = e?.detail, text = typeof detail === "string" ? detail : detail?.message || "";
  if (e?.status === 404 && (detail === "Not Found" || !text)) return { kind: "old", message: "The QuickBooks connector is too old for this (it needs 0.13.0). Ask for it to be redeployed. Nothing was changed." };
  if (e?.status === 404) return { kind: "missing", message: "QuickBooks can't find that credit memo any more. Nothing was changed." };
  if (e?.status === 409) return { kind: "conflict", message: `${text || "The credit memo changed in QuickBooks."} Close this and open it again. Nothing was changed.` };
  return { kind: "other", message: e?.message || "QuickBooks refused the update." };
}

/** What we save locally after a successful update: the page memo = the text, plus the log line. */
export function memoEditSaved(d, newText, { who, at }) {
  const text = clean(newText), old = clean(d?.note);
  return {
    patch: { note: text, updated_at: at },
    log: { vim_invoice: d.vim_invoice, who: who || null, at, from_value: `memo: ${old.slice(0, 300)}`, to_value: `qb memo updated: ${text.slice(0, 300)}` },
  };
}
