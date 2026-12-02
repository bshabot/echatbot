import { createClient } from "npm:@supabase/supabase-js@2";

// Prefer the new secret key (SUPABASE_SECRET_KEYS = {"default":"sb_secret_..."}); fall back to the legacy variable.
function serviceKey(): string {
  try {
    const k = JSON.parse(Deno.env.get("SUPABASE_SECRET_KEYS") || "{}")?.default;
    if (k) return k;
  } catch { /* fall through */ }
  return Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
}
import { encodeBase64 } from "jsr:@std/encoding@1/base64";
import { Jar, makeClient, httpLogin, SessionExpired } from "./client.js";
import { parseQuickShip, parseRequestedMethod } from "./parse.js";
import { shipOrder, invoiceOrder, recordedInvoice, updateStock, addInventorySku, addFormInfo, addStock, setStock, gridRow } from "./os.js";

const supa = createClient(Deno.env.get("SUPABASE_URL")!, serviceKey());
const CORS = { "access-control-allow-origin": "*", "access-control-allow-headers": "authorization, x-client-info, apikey, content-type, x-cron-secret" };
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "content-type": "application/json" } });

// Read-merge-write with a compare-and-set on updated_at, retried, so two writers cannot silently overwrite each other.
async function setStatus(patch: Record<string, unknown>) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const { data } = await supa.from("dropship_settings").select("value, updated_at").eq("key", "bridge_status").maybeSingle();
    const next = { value: { ...(data?.value ?? {}), ...patch }, updated_at: new Date().toISOString() };
    if (!data) {
      const { error } = await supa.from("dropship_settings").insert({ key: "bridge_status", ...next });
      if (!error) return;
      continue; // someone else inserted first: merge into theirs
    }
    let q = supa.from("dropship_settings").update(next).eq("key", "bridge_status");
    q = data.updated_at == null ? q.is("updated_at", null) : q.eq("updated_at", data.updated_at);
    const { data: upd } = await q.select("key");
    if (upd?.length) return;
  }
  await supa.from("dropship_settings").upsert({ key: "bridge_status", value: patch, updated_at: new Date().toISOString() }); // last resort: never lose the newest status
}

async function isPaused() {
  const { data } = await supa.from("dropship_settings").select("value").eq("key", "paused").maybeSingle();
  return data ? data.value !== false : true;
}
async function saveJar(jar: Jar, note: string) {
  await supa.from("dropship_session").upsert({ id: 1, cookies: jar.items, updated_at: new Date().toISOString(), note });
}
async function loadJar(): Promise<Jar | null> {
  const { data } = await supa.from("dropship_session").select("cookies").eq("id", 1).maybeSingle();
  const items = data?.cookies;
  if (items && !Array.isArray(items)) return new Jar(Object.entries(items).map(([name, value]) => ({ name, value: String(value), domain: "dsm.commercehub.com", path: "/" })));
  return items?.length ? new Jar(items) : null;
}

async function withClient<T>(fn: (c: ReturnType<typeof makeClient>) => Promise<T>): Promise<T> {
  let jar = await loadJar();
  if (jar) {
    try { const c = makeClient(jar); await c.keepAlive(); const out = await fn(c); await saveJar(jar, "ok"); return out; }
    catch (e) { if (!(e instanceof SessionExpired)) throw e; }
  }
  const email = Deno.env.get("ORDERSTREAM_EMAIL"), pw = Deno.env.get("ORDERSTREAM_PASSWORD");
  if (!email || !pw) throw new Error("NEEDS_LOGIN: session expired and ORDERSTREAM_EMAIL / ORDERSTREAM_PASSWORD secrets are not set");
  let r;
  try {
    r = await httpLogin(email, pw);
  } catch (e) {
    console.error("orderstream login failed:", (e as Error).message, "| steps:", ((e as any).trace ?? []).join("; "));
    throw new Error("NEEDS_LOGIN: automatic login failed");
  }
  // Login worked. Anything that fails from here is a real task error, not a login problem.
  jar = r.jar;
  const c = makeClient(jar);
  const out = await fn(c); await saveJar(jar, "logged in " + new Date().toISOString()); return out;
}

async function doIntake(c: ReturnType<typeof makeClient>) {
  // New packing slips and reprint requests live on two different OrderStream pages.
  const ids: string[] = [];
  const reprint = new Set<string>();
  for (const [pg, isRe] of [["gotoViewPackslips.do", false], ["gotoViewPackslipReprint.do", true]] as const) {
    try {
      const page = await c.get(pg);
      for (const m of page.matchAll(/(\d{8,14})\.pdf/g)) { if (!ids.includes(m[1])) ids.push(m[1]); if (isRe) reprint.add(m[1]); }
    } catch (e) { if (e instanceof SessionExpired) throw e; }
  }
  if (!ids.length) return { waiting: 0, downloaded: [] as string[] };
  const downloaded: string[] = [];
  for (const id of ids) {
    const { data: seen } = await supa.from("dropship_files").select("file_id").eq("file_id", id).maybeSingle();
    if (seen) continue;
    const type = (await c.get(`getFileType.do?fileId=${id}`)).match(/"type"\s*:\s*"([^"]+)"/)?.[1] ?? "";
    if (type !== "PL_FILE" && !reprint.has(id)) { await supa.from("dropship_files").insert({ file_id: id, file_name: `${id}.pdf`, file_type: type, note: "skipped: not a packing slip file" }); continue; }
    const r = await c.getBinary(`downloadFile.do?fileId=${id}&isLive=true`);
    const isPdf = r.bytes.length > 4 && String.fromCharCode(...r.bytes.slice(0, 4)) === "%PDF";
    await supa.from("dropship_files").insert({
      file_id: id, file_name: `${id}.pdf`, file_type: type, bytes: r.bytes.length, content_type: r.contentType,
      pdf_b64: isPdf ? encodeBase64(r.bytes) : null, note: isPdf ? "downloaded" : `unexpected download (HTTP ${r.status}, ${r.contentType})`,
    });
    downloaded.push(id);
  }
  return { waiting: ids.length, downloaded };
}

// All Quick Ship open orders: the list is paged (10 per page), so read every page and merge.
async function readAllOpenOrders(c: ReturnType<typeof makeClient>) {
  const { pages, total } = await c.quickShipPages();
  const byId = new Map<string, any>();
  for (const html of pages) for (const o of parseQuickShip(html)) byId.set(o.order_id, o);
  if (total != null && byId.size !== total) throw new Error(`Quick Ship list says ${total} orders but only ${byId.size} were read; not syncing a partial list`);
  return [...byId.values()];
}

async function doSync() {
  let intake: { waiting: number; downloaded: string[] } = { waiting: 0, downloaded: [] };
  const orders = await withClient(async (c) => { intake = await doIntake(c); return readAllOpenOrders(c); });
  const rows = orders.map((o: any) => ({
    order_id: o.order_id, po_number: o.po_number, merchant: o.merchant,
    order_date: o.order_date ? o.order_date.replace(/^(\d{2})\/(\d{2})\/(\d{4})$/, "$3-$1-$2") : null,
    ship_to: o.ship_to, items: o.items, problems: o.problems,
  }));
  let inserted = 0;
  if (rows.length) {
    const { data, error } = await supa.from("dropship_jobs").upsert(rows, { onConflict: "order_id", ignoreDuplicates: true }).select("order_id");
    if (error) throw new Error("insert: " + error.message);
    inserted = data?.length ?? 0;
  }
  // Record what ship method each new order asked for (signature / faster service); labels read it from here.
  const { data: need } = await supa.from("dropship_jobs").select("order_id, detail").eq("status", "new").is("detail->requested_method", null).limit(60);
  if (need?.length) {
    try {
      await withClient(async (c) => {
        for (const j of need) {
          const m = parseRequestedMethod(await c.get(`gotoOrderRealmDisplay.do?orderid=${j.order_id}&action=web_view`));
          if (m) await supa.from("dropship_jobs").update({ detail: { ...(j.detail ?? {}), requested_method: m } }).eq("order_id", j.order_id);
        }
      });
    } catch (e) { /* never let this break a sync; labels refuse until the method is recorded */ }
  }
  await setStatus({ last_sync: new Date().toISOString(), session_ok: true, message: `${orders.length} open on OrderStream, ${inserted} new${intake.downloaded.length ? `, downloaded ${intake.downloaded.length} packing slip(s)` : ""}`, needs_login: false });
  return { seen: orders.length, inserted, packingSlips: intake.downloaded.length };
}

const CLAIM_TTL_MS = 10 * 60 * 1000; // a claim older than this is treated as abandoned (crashed run)

async function doRun(limit = 5) {
  if (await isPaused()) return { skipped: "automation is off" };
  const { data: cand } = await supa.from("dropship_jobs").select("order_id, problems").in("status", ["labeled", "shipped", "invoiced"]).order("first_seen_at").limit(20);
  const candIds = (cand ?? []).filter((j: any) => !j.problems || (Array.isArray(j.problems) ? j.problems.length === 0 : Object.keys(j.problems).length === 0)).slice(0, limit).map((j: any) => j.order_id);
  if (!candIds.length) return { processed: 0 };
  // Atomically claim the rows before acting on them: only rows this call actually claimed are processed,
  // so an overlapping cron run / staff click cannot ship or invoice the same order twice.
  const token = crypto.randomUUID();
  const stale = new Date(Date.now() - CLAIM_TTL_MS).toISOString();
  const { data: claimed, error: claimErr } = await supa.from("dropship_jobs")
    .update({ claim_token: token, claimed_at: new Date().toISOString() })
    .in("order_id", candIds).in("status", ["labeled", "shipped", "invoiced"])
    .or(`claim_token.is.null,claimed_at.lt.${stale}`)
    .select("*");
  if (claimErr) throw new Error("claim: " + claimErr.message);
  const jobs = (claimed ?? []).sort((a: any, b: any) => candIds.indexOf(a.order_id) - candIds.indexOf(b.order_id));
  if (!jobs.length) return { processed: 0 };
  const { data: run } = await supa.from("dropship_runs").insert({ live: true }).select().single();
  let processed = 0;
  const finish = (s: string) => supa.from("dropship_runs").update({ finished_at: new Date().toISOString(), summary: s }).eq("run_id", run.run_id);
  const patch = (id: string, b: Record<string, unknown>) => supa.from("dropship_jobs").update({ ...b, updated_at: new Date().toISOString() }).eq("order_id", id).eq("claim_token", token);
  try {
    await withClient(async (c) => {
      for (const job of jobs) {
        const step = job.status === "labeled" ? "ship" : job.status === "shipped" ? "invoice" : "stock";
        const log = (outcome: string, extra: Record<string, unknown> = {}) => supa.from("dropship_events").insert({
          run_id: run.run_id, order_id: job.order_id, po_number: job.po_number, step, outcome,
          page_url: c.audit.pageUrl, request: c.audit.post?.fields ?? null, response_status: c.audit.post?.status,
          response_location: c.audit.post?.location, response_excerpt: c.audit.post?.excerpt, ...extra });
        c.audit.post = null;
        try {
          let upsPkg: any = null;
          if (step === "ship" && job.tracking) {
            const { data: u } = await supa.from("ups_tracking_status").select("raw").eq("tracking", job.tracking).maybeSingle();
            upsPkg = u?.raw ?? null;
          }
          const r: any = await (step === "ship" ? shipOrder : step === "invoice" ? invoiceOrder : updateStock)(c, job, { dry: false, ups: upsPkg, onPlan: (p: unknown) => supa.from("dropship_jobs").update({ stock_plan: p }).eq("order_id", job.order_id) });
          await log(r.skipped ? "skipped" : "ok", { invoice_number: r.invoice_number });
          if (r.skipped && step === "invoice") {
            // Maybe it was already invoiced by hand: read the invoice off the order page and record it.
            const rec = await recordedInvoice(c, job).catch((e: unknown) => { if (e instanceof SessionExpired) throw e; return null; });
            if (rec) {
              await log("ok", { invoice_number: rec.invoice_number });
              await patch(job.order_id, { status: "invoiced", invoice_number: rec.invoice_number, last_step: "invoice", last_step_at: new Date().toISOString(), error: null });
              processed++;
              continue;
            }
            // Not on Needs Invoicing: do not pretend it was invoiced. Leave at shipped, retry, flag after 3 tries.
            const { count } = await supa.from("dropship_events").select("id", { count: "exact", head: true }).eq("order_id", job.order_id).eq("step", "invoice").eq("outcome", "skipped");
            if ((count ?? 0) >= 3) await patch(job.order_id, { prev_status: job.status, status: "error", last_step: "invoice", error: "invoice: order is not on Needs Invoicing after 3 tries. Check OrderStream and enter the invoice number by hand." });
            continue;
          }
          const now = new Date().toISOString();
          await patch(job.order_id, step === "ship"
            ? { status: "shipped", last_step: "ship", last_step_at: now, error: null }
            : step === "stock" ? { status: "done", last_step: "stock", last_step_at: now, stock_plan: r.plan ?? job.stock_plan, error: null }
            : { status: "invoiced", invoice_number: r.invoice_number ?? job.invoice_number, last_step: "invoice", last_step_at: now, error: null });
          processed++;
        } catch (e) {
          if (e instanceof SessionExpired) throw e;
          if ((e as any).wait) continue; // UPS has not reported this label yet; try again next run, no error
          await log("error", { response_excerpt: (e as Error).message.slice(0, 600) });
          await patch(job.order_id, { prev_status: job.status, status: "error", last_step: step, error: `${step}: ${(e as Error).message}` });
          throw new Error(`stopped at order ${job.order_id} ${step}: ${(e as Error).message}`);
        }
      }
    });
    await finish(`${processed} step(s) done`);
    return { processed };
  } catch (e) { await finish("stopped: " + (e as Error).message.slice(0, 200)); throw e; }
  finally {
    // Every claimed row goes back to the pool (rows that failed were already moved to status error; skipped/waiting ones stay in place to retry).
    await supa.from("dropship_jobs").update({ claim_token: null, claimed_at: null }).eq("claim_token", token);
  }
}

// Staff check: env allow-list (+ STAFF_ADMIN_EMAILS), JWT app_metadata.role, or a row in public.staff_access.
// Fail closed: a lookup error denies and is logged. Result cached per email for 5s.
const staffCache = new Map<string, { ok: boolean; at: number }>();
async function isStaff(user: any, envName: string): Promise<boolean> {
  const email = String(user?.email || "").trim().toLowerCase();
  if (!email) return false;
  const role = String(user?.app_metadata?.role || "").toLowerCase();
  if (role === "staff" || role === "admin") return true;
  if (!(user?.email_confirmed_at || user?.confirmed_at)) return false; // email/table/env paths need a confirmed email
  const list = (name: string) => (Deno.env.get(name) || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  if ([...list(envName), ...list("STAFF_ADMIN_EMAILS")].includes(email)) return true;
  const hit = staffCache.get(email);
  if (hit && Date.now() - hit.at < 5_000) return hit.ok;
  const { data, error } = await supa.from("staff_access").select("email").eq("email", email).maybeSingle();
  if (error) { console.error("staff_access lookup failed:", error.message); return false; }
  const ok = !!data;
  staffCache.set(email, { ok, at: Date.now() });
  return ok;
}

// Constant-time string compare (hash both sides so length does not leak either).
async function safeEqual(a: string, b: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x[i] ^ y[i];
  return d === 0;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const sent = req.headers.get("x-cron-secret");
    let isCron = false;
    if (sent) {
      const { data: row } = await supa.from("dropship_session").select("cookies").eq("id", 2).maybeSingle();
      isCron = typeof row?.cookies === "string" && row.cookies.length > 0 && await safeEqual(row.cookies, sent);
    }
    if (!isCron) {
      const tok = (req.headers.get("authorization") ?? "").replace(/^Bearer /i, "");
      const { data, error } = await supa.auth.getUser(tok);
      if (error || !data?.user) return json({ error: "sign in required" }, 401);
      if (!(await isStaff(data.user, "STAFF_ALLOWED_EMAILS"))) return json({ error: "not allowed" }, 403);
    }
    const body = await req.json().catch(() => ({}));
    const { action = "status" } = body;
    // limit: omitted = 5; otherwise a whole number 1-50.
    const limit = body.limit === undefined || body.limit === null ? 5 : Number(body.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) return json({ error: "limit must be a whole number from 1 to 50" }, 400);
    if (action === "status") {
      const { data } = await supa.from("dropship_settings").select("*").in("key", ["paused", "bridge_status"]);
      return json({ settings: data });
    }
    try {
      if (action === "qsinfo") {
        return json(await withClient(async (c) => {
          const { pages, total } = await c.quickShipPages();
          const ids = new Set<string>();
          for (const h of pages) for (const o of parseQuickShip(h)) ids.add(o.order_id);
          return { reported_total: total, pages: pages.length, orders_read: ids.size };
        }));
      }
      if (action === "probe") {
        return json(await withClient(async (c) => {
          const html = await c.quickInvoiceOpen();
          const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
          return { url: c.audit.pageUrl, title: (html.match(/<title>([^<]*)/i) || [])[1] ?? null,
            orders: [...new Set([...html.matchAll(/order\((\d+)\)\.id/g)].map((m) => m[1]))],
            noOrders: /No order\(s\) found/i.test(html), hasAutoFill: /autofill/i.test(html), excerpt: text.slice(0, 400) };
        }));
      }
      if (action === "dry") {
        const { data: jobs } = await supa.from("dropship_jobs").select("*").in("status", ["labeled", "shipped", "invoiced"]).limit(limit);
        return json(await withClient(async (c) => {
          const out: unknown[] = [];
          for (const job of jobs ?? []) {
            const step = job.status === "labeled" ? "ship" : job.status === "shipped" ? "invoice" : "stock";
            try { out.push({ order: job.order_id, step, result: await (step === "ship" ? shipOrder : step === "invoice" ? invoiceOrder : updateStock)(c, job, { dry: true }) }); }
            catch (e) { console.error("dry run failed for", job.order_id, (e as Error).message); out.push({ order: job.order_id, step, error: "dry run failed (see server logs)" }); }
          }
          return out;
        }));
      }
      if (action === "stockdry") {
        if (!Array.isArray(body.skus) || body.skus.length > 100 || body.skus.some((s: unknown) => typeof s !== "string")) return json({ error: "skus must be an array of up to 100 strings" }, 400);
        return json(await withClient(async (c) => updateStock(c, { items: body.skus.map((s: string) => ({ vendor_sku: s, qty: 1 })) }, { dry: true })));
      }
      if (action === "gridrow") return json(await withClient((c) => gridRow(c, String(body.sku ?? ""))));
      if (action === "addform") return json(await withClient((c) => addFormInfo(c)));
      if (action === "receive") {
        const items: any[] = body.items ?? [];
        if (!items.length || items.length > 60) return json({ error: "send 1-60 items" }, 400);
        return json(await withClient((c) => addStock(c, items, { dry: body.dry !== false, avail_date: body.avail_date })));
      }
      if (action === "setstock") {
        const items: any[] = body.items ?? [];
        if (!items.length || items.length > 80) return json({ error: "send 1-80 items" }, 400);
        return json(await withClient((c) => setStock(c, items, { dry: body.dry !== false })));
      }
      if (action === "addsku") {
        const items: any[] = body.items ?? [];
        if (!items.length || items.length > 30) return json({ error: "send 1-30 items" }, 400);
        return json(await withClient(async (c) => {
          const out: unknown[] = [];
          for (const it of items) {
            try { out.push({ vendor_sku: it.vendor_sku, result: await addInventorySku(c, it, { dry: body.dry !== false }) }); }
            catch (e) { out.push({ vendor_sku: it.vendor_sku, error: (e as Error).message }); if (!body.continueOnError) break; }
          }
          return out;
        }));
      }
      if (action === "sync") return json(await doSync());
      if (action === "run") return json(await doRun(limit));
      if (action === "check") { const s = await doSync(); const r = await doRun(limit); return json({ ...s, run: r }); }
      return json({ error: "unknown action" }, 400);
    } catch (e) {
      const m = (e as Error).message;
      console.error("orderstream-bridge action failed:", action, m);
      await setStatus({ at: new Date().toISOString(), message: m.slice(0, 900), needs_login: m.startsWith("NEEDS_LOGIN"), session_ok: !m.startsWith("NEEDS_LOGIN") });
      return json({ error: m.startsWith("NEEDS_LOGIN") ? "OrderStream login needed" : "Action failed. See the bridge status or server logs." }, 500);
    }
  } catch (e) { console.error("orderstream-bridge error:", (e as Error).message); return json({ error: "Request failed" }, 500); }
});
