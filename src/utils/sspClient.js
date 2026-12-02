// src/utils/sspClient.js
//
// Browser client for Signet's SSP / SKU Manager API, used by the Samples
// page's "Create in SSP" actions. Endpoints and payload shapes were mapped
// from a recorded HAR of a real item setup (see tools/ssp-item-creator/
// docs/API-NOTES.md — this module is the in-app twin of that CLI connector).
//
// ── SAFETY ──────────────────────────────────────────────────────────────
// INERT until the SSP integration is turned ON in Settings AND a token is
// pasted (settings.options.sspIntegration.{enabled,token}). Every caller
// checks isSspEnabled() first. Creating a product in SSP always mints a NEW
// SSP number — there is no overwrite — so new items simply appear in the
// hold queue as "Pending Vendor Submission" for review in SKU Manager.
//
// ── CORS / PROXY ────────────────────────────────────────────────────────
// The browser can't call api.skumanager.cloud.jewels.com cross-origin, so
// requests go through the same-origin Netlify function at /api/ssp/* (see
// netlify/functions/ssp-proxy.mjs), which forwards them verbatim — the
// Entra bearer token included — to the SSP API. The token itself lives only
// in the settings row and this request path; the proxy stores nothing.

import { useGenericStore } from "../store/VendorStore";
import { staffAuthHeaders } from "./staffAuth";

const PROXY_BASE = "/api/ssp";

// ── Image staging cache ─────────────────────────────────────────────────
// Staging one image is 5 real network round-trips (QA presigned-url, S3
// PUT, quality-analysis, SSP presigned-url, S3 PUT) — expensive to redo
// on every retry of a LATER step (header/save, item create...) that has
// nothing to do with the photos, e.g. while iterating on a payload bug.
// Cache the finished result per (sspCode, sourceUrl, filename) in
// localStorage so a retry in the same browser reuses it instead of
// re-staging. Bump IMAGE_CACHE_VERSION any time the images[] entry shape
// changes (see the 2026-08-26 qaStatus/QADetailedResponse/imageUrl fix;
// the 2026-08-31 real-key-from-signed-URL fix; the 2026-09-14 sspCode-in-
// key fix below) so a stale, wrong-shaped or pointing-at-nothing cached
// entry from before either fix can never come back.
//
// sspCode joined the key 2026-09-14: staged images live under SSP's own
// per-product bucket path, but the cache used to be keyed on just
// (sourceUrl, filename) -- if a sample's sspCode ever changed (a failed
// create cleaned up and redone, a duplicate resolved by hand in SKU
// Manager, etc) while its source photos stayed the same, a stale image
// reference staged under the OLD sspCode would get reused for the NEW
// one, which SSP's header/save can plausibly choke on (the "Exception
// occured during product header Save" 500 seen on N3065R-test5).
const IMAGE_CACHE_VERSION = 5;
const IMAGE_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12h — about one workday

function imageCacheKey(sspCode, sourceUrl, filename) {
  return `ssp-image-cache:v${IMAGE_CACHE_VERSION}:${sspCode || "NEW"}:${filename}:${sourceUrl}`;
}

function readImageCache(sspCode, sourceUrl, filename) {
  try {
    const raw = localStorage.getItem(imageCacheKey(sspCode, sourceUrl, filename));
    if (!raw) return null;
    const entry = JSON.parse(raw);
    if (!entry || typeof entry !== "object") return null;
    if (Date.now() - (entry.stagedAt || 0) > IMAGE_CACHE_TTL_MS) {
      localStorage.removeItem(imageCacheKey(sspCode, sourceUrl, filename)); // expired: drop it
      return null;
    }
    return entry.data || null;
  } catch {
    return null; // corrupt/unavailable — just re-stage
  }
}

// Remove every cached image entry that is past its 12h TTL (or unreadable). Entries are
// otherwise only dropped when the same key is read again, so old ones would pile up.
export function purgeExpiredSspImageCache() {
  try {
    const now = Date.now();
    Object.keys(localStorage)
      .filter((k) => k.startsWith("ssp-image-cache:"))
      .forEach((k) => {
        let stale = true;
        try {
          const entry = JSON.parse(localStorage.getItem(k));
          stale = !entry || now - (entry.stagedAt || 0) > IMAGE_CACHE_TTL_MS;
        } catch { /* unreadable: treat as stale */ }
        if (stale) localStorage.removeItem(k);
      });
  } catch { /* best-effort */ }
}

function writeImageCache(sspCode, sourceUrl, filename, data) {
  try {
    purgeExpiredSspImageCache();
    localStorage.setItem(
      imageCacheKey(sspCode, sourceUrl, filename),
      JSON.stringify({ stagedAt: Date.now(), data })
    );
  } catch {
    /* localStorage full/unavailable — caching is best-effort, not required */
  }
}

/**
 * Clear every cached staged image — call this (e.g. from the browser
 * console: `import("/src/utils/sspClient.js").then(m => m.clearSspImageCache())`)
 * if a sample's actual photo changed and a stale staged copy needs to be
 * forced to re-upload instead of reusing the cache.
 */
export function clearSspImageCache() {
  try {
    const keys = Object.keys(localStorage).filter((k) => k.startsWith("ssp-image-cache:"));
    keys.forEach((k) => localStorage.removeItem(k));
    return keys.length;
  } catch {
    return 0;
  }
}

export function isSspEnabled(settings) {
  const ssp = settings?.options?.sspIntegration;
  return Boolean(ssp?.enabled && String(ssp?.token || "").trim());
}

export function getSspConfig(settings) {
  const ssp = settings?.options?.sspIntegration || {};
  return {
    token: String(ssp.token || "").trim(),
    refreshToken: String(ssp.refreshToken || "").trim(),
    tokenExpiresAt: Number(ssp.tokenExpiresAt) || 0,
    userName: String(ssp.userName || "Brian@echabot.com").trim(),
    defaults: ssp.defaults || {},
  };
}

// Refresh proactively once a token has less than this long left — cuts it
// close enough that we're not refreshing tokens that still have most of
// their ~70min life, but safe enough that a several-minute SSP create run
// won't have the token expire out from under it partway through.
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/**
 * Exchange the stored refresh token for a new access token, via the
 * ssp-refresh-token Netlify function (Entra ID OAuth2 v2.0 refresh grant,
 * public client — see that function's header comment for the tenant/
 * client/scope values). Does not persist anything itself — see
 * ensureFreshSspToken, which is what callers should actually use.
 */
export async function sspRefreshToken(settings) {
  const { refreshToken } = getSspConfig(settings);
  if (!refreshToken) {
    throw new Error(
      "No SSP refresh token saved in Settings yet — paste one to turn on auto-refresh."
    );
  }
  const res = await fetch("/api/ssp-refresh-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refreshToken }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON */
  }
  if (!res.ok || !json?.success) {
    throw new Error(json?.errorMessage || `SSP token refresh failed: HTTP ${res.status}`);
  }
  return json.data; // { accessToken, refreshToken, expiresAt }
}

/**
 * Call this before an SSP create run. If a refresh token is on file and the
 * current access token is missing an expiry or expiring soon, refreshes it
 * and persists the new token pair to the settings row (Supabase, when a
 * client is passed) and to the in-app store/localStorage cache, so Brian
 * never has to paste a fresh token by hand. Always returns a settings
 * object — callers should use the RETURNED value from here on, since it
 * may be a new object with the refreshed token.
 */
let refreshInFlight = null;
// Newest token set we've obtained this page session. A caller holding an older
// settings object (whose refresh token is already spent) is upgraded to this
// instead of burning the same single-use refresh token twice.
let latestSspTokens = null;

export function ensureFreshSspToken(settings, supabase) {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = doEnsureFreshSspToken(settings, supabase).finally(() => {
    refreshInFlight = null;
  });
  return refreshInFlight;
}

async function doEnsureFreshSspToken(settings, supabase) {
  if (
    latestSspTokens &&
    latestSspTokens.tokenExpiresAt > (Number(settings?.options?.sspIntegration?.tokenExpiresAt) || 0)
  ) {
    settings = {
      ...settings,
      options: {
        ...(settings?.options || {}),
        sspIntegration: { ...(settings?.options?.sspIntegration || {}), ...latestSspTokens },
      },
    };
  }
  const { refreshToken, tokenExpiresAt } = getSspConfig(settings);
  if (!refreshToken) return settings; // nothing to refresh with — use the pasted token as-is

  const stillFresh = tokenExpiresAt && tokenExpiresAt - Date.now() > TOKEN_REFRESH_MARGIN_MS;
  if (stillFresh) return settings;

  const refreshed = await sspRefreshToken(settings);
  const tokenFields = {
    token: refreshed.accessToken,
    refreshToken: refreshed.refreshToken,
    tokenExpiresAt: refreshed.expiresAt,
  };
  latestSspTokens = tokenFields;
  const updatedSsp = { ...(settings?.options?.sspIntegration || {}), ...tokenFields };
  let updatedOptions = { ...(settings?.options || {}), sspIntegration: updatedSsp };
  let persistError = null;

  if (supabase) {
    // The old refresh token is single-use and now spent, so losing the new one
    // locks the integration out. Retry, and re-read the row right before every
    // write so only options.sspIntegration is changed and concurrent edits to
    // other settings are kept.
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        if (attempt > 0) await sleep(300 * attempt);
        const { data: row, error: readErr } = await supabase
          .from("settings")
          .select("options")
          .eq("id", 1)
          .single();
        if (readErr) throw readErr;
        const merged = {
          ...(row?.options || {}),
          sspIntegration: { ...(row?.options?.sspIntegration || {}), ...tokenFields },
        };
        const { error } = await supabase.from("settings").update({ options: merged }).eq("id", 1);
        if (error) throw error;
        updatedOptions = { ...(settings?.options || {}), ...merged };
        persistError = null;
        break;
      } catch (e) {
        persistError = e;
      }
    }
  }

  const updatedSettings = { ...settings, options: updatedOptions };
  try {
    useGenericStore.getState().updateEntity("settings", updatedSettings);
  } catch {
    /* store unavailable in this call context — not fatal */
  }
  if (persistError) {
    console.error("Failed to persist refreshed SSP token to Settings:", persistError, tokenFields);
    const err = new Error(
      "SSP token was refreshed but could NOT be saved to Settings (" +
        (persistError?.message || persistError) +
        "). The old refresh token is now used up. Paste this new refresh token into Settings > SSP before doing anything else: " +
        tokenFields.refreshToken
    );
    err.sspTokenNotSaved = true;
    throw err;
  }
  return updatedSettings;
}

// SSP's own API is AWS-Lambda-fronted and occasionally answers a plain
// GET with a malformed/empty body under load -- e.g. HTTP 502
// "error decoding lambda response ... unexpected end of JSON input".
// That's a transient hiccup on their end, not something wrong with the
// request, so idempotent GETs get a couple of quick retries before this
// throws. Writes are NOT retried here -- POST/PUT already follow the
// GET-first / verify-after-write pattern elsewhere in this file, and
// blindly retrying a write risks the exact phantom-success/duplicate-item
// problems that pattern exists to avoid.
const SSP_RETRYABLE_STATUSES = new Set([502, 503, 504]);
const SSP_REQUEST_TIMEOUT_MS = 45000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function sspRequest(settings, method, path, body) {
  const { token, userName } = getSspConfig(settings);
  const retryable = method === "GET";
  // Kept at 3 attempts / ~1.3s -- 2026-09-10: this exact error ("error
  // decoding lambda response" x2, unexpected end of JSON input) has now
  // hit the SAME endpoint (item/{id}/materials GET) on two different
  // products (S192244, S191762). That repetition points at a real bug in
  // SSP's own materials-GET handler, not a network blip our timing can
  // ride out -- more attempts just make a real outage take longer to fail.
  // See API-NOTES.md for the standing note to raise this with Signet/SSP.
  const maxAttempts = retryable ? 3 : 1;
  const backoffMs = [0, 400, 900];

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await sleep(backoffMs[attempt] ?? 900);

    let res;
    let text;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), SSP_REQUEST_TIMEOUT_MS);
    try {
      res = await fetch(`${PROXY_BASE}${path}`, {
        method,
        signal: ac.signal,
        headers: {
          "content-type": "application/json",
          // Forwarded by the proxy as the Authorization bearer token.
          "x-ssp-token": token,
          ...(await staffAuthHeaders()),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      text = await res.text();
    } catch (networkErr) {
      const timedOut = networkErr?.name === "AbortError";
      if (retryable && attempt < maxAttempts - 1) continue;
      if (timedOut) {
        throw new Error(
          `SSP ${method} ${path} timed out after ${SSP_REQUEST_TIMEOUT_MS / 1000}s` +
            (method === "GET" ? "" : " — the change may or may not have been applied; check SKU Manager before retrying")
        );
      }
      throw new Error(`SSP ${method} ${path} -> network error: ${networkErr?.message || networkErr}`);
    } finally {
      clearTimeout(timer);
    }

    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON */
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        "SSP rejected the token (" + res.status + ") — paste a fresh one in Settings (they expire after about an hour)."
      );
    }

    if (!res.ok) {
      if (retryable && SSP_RETRYABLE_STATUSES.has(res.status) && attempt < maxAttempts - 1) continue;
      throw new Error(`SSP ${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`);
    }

    if (json && json.success === false) {
      throw new Error(`SSP ${method} ${path}: ${json.errorMessage || "success=false"}`);
    }

    return { json, userName };
  }
}

const q = (userName) => `?userName=${encodeURIComponent(userName)}`;

/**
 * Step 1 — create the product header. `headerFields` must already be the
 * full payload minus user/vendor boilerplate (see sspCreate.js). Returns
 * the new SSP number from data.sspCode. Pass `images` (from
 * sspStageImagesForSample) or omit for an empty image list.
 */
export async function sspSaveHeader(settings, headerFields, images = [], existingSspCode = "") {
  const { userName } = getSspConfig(settings);
  const body = {
    userName,
    userType: "EXTERNAL",
    sspCode: existingSspCode || "",
    ...headerFields,
    images,
    pendingDeletionImages: [],
    logTimestamp: new Date().toISOString(),
  };
  const { json } = await sspRequest(settings, "POST", "/v1/ssp/product/header/save", body);
  const sspCode = json?.data?.sspCode;
  if (!sspCode) throw new Error("SSP header/save returned no sspCode");
  return { sspCode, data: json.data };
}

/** Step 2 — set the product costing method (e.g. "fixed with metal lock"). */
export async function sspSetCostingMethod(settings, sspCode, costingMethod) {
  const enc = encodeURIComponent(costingMethod);
  return sspRequest(
    settings,
    "POST",
    `/v1/ssp/product/costing-method/update-costing-method/${sspCode}/${enc}`,
    {}
  );
}

/** Step 3 — tether toggles. All off by default for our fixed-with-lock items. */
export async function sspSetTethers(settings, sspCode, tethers = {}) {
  const { userName } = getSspConfig(settings);
  const body = {
    sspNumber: sspCode,
    isTetheredToMetalLossMatrix: !!tethers.isTetheredToMetalLossMatrix,
    isTetheredToDiamondPricingMatrix: !!tethers.isTetheredToDiamondPricingMatrix,
    isTetheredToOvercostMatrix: !!tethers.isTetheredToOvercostMatrix,
    userName,
    userType: "EXTERNAL",
  };
  return sspRequest(settings, "PUT", `/v1/ssp/product/${sspCode}/items/tether${q(userName)}`, body);
}

/**
 * Step 4 — create the item on the product. Returns data.itemId. Always
 * mints a NEW item — confirmed 2026-08-31 that passing an existing itemId
 * in the body here does NOT update it, it just creates item #2 alongside
 * it. Use sspUpdateItem (below) to edit an existing item.
 */
export async function sspCreateItem(settings, sspCode, itemFields) {
  const { userName } = getSspConfig(settings);
  const body = {
    userName,
    userType: "INTERNAL", // matches the recorded UI traffic
    sspNumber: sspCode,
    skuNumber: null,
    itemId: 0,
    ...itemFields,
  };
  const { json } = await sspRequest(
    settings,
    "POST",
    `/v1/ssp/product/${sspCode}/item${q(userName)}`,
    body
  );
  const itemId = json?.data?.itemId;
  if (itemId == null) throw new Error("SSP item create returned no itemId");
  return { itemId, data: json.data };
}

/**
 * List the items already on a product (id/type/description). Empty array on
 * 204. Used before creating an item so a lost create response or a failed
 * link save doesn't mint a duplicate on the next run.
 */
export async function sspGetItems(settings, sspCode) {
  const { userName } = getSspConfig(settings);
  const { json } = await sspRequest(settings, "GET", `/v1/ssp/product/${sspCode}/items${q(userName)}`);
  const data = json?.data ?? json;
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") return [data];
  return [];
}

/**
 * Update an existing item in place. CONFIRMED 2026-08-31 via a real HAR
 * (product S189443, item 1, itemDescription edited + saved in the live
 * SKU Manager UI): unlike create, this targets the item by id IN THE URL
 * (`PUT /item/{itemId}`, not POST with itemId in the body — that just
 * creates a second item, see sspCreateItem's git history) and the request
 * body is otherwise the exact same shape as create's (full item payload,
 * itemId included in the body too, matching what SKU Manager itself sends).
 */
export async function sspUpdateItem(settings, sspCode, itemId, itemFields) {
  const { userName } = getSspConfig(settings);
  const body = {
    userName,
    userType: "INTERNAL",
    sspNumber: sspCode,
    skuNumber: null,
    itemId,
    ...itemFields,
  };
  const { json } = await sspRequest(
    settings,
    "PUT",
    `/v1/ssp/product/${sspCode}/item/${itemId}${q(userName)}`,
    body
  );
  return { itemId: json?.data?.itemId ?? itemId, data: json?.data };
}

/**
 * Step 5 — add a material row (metal + optional nested plating block).
 * Always creates a NEW row, same as sspCreateItem — use sspUpdateMaterial
 * (below) to edit an existing one.
 */
export async function sspAddMaterial(settings, sspCode, itemId, materialFields) {
  const { userName } = getSspConfig(settings);
  const body = {
    sspNumber: sspCode,
    skuNumber: 0,
    itemId,
    userName,
    userType: "INTERNAL",
    ...materialFields,
  };
  const { json } = await sspRequest(
    settings,
    "POST",
    `/v1/ssp/product/${sspCode}/item/${itemId}/material${q(userName)}`,
    body
  );
  const materialId = json?.data?.materialId ?? null;
  return { materialId, data: json?.data };
}

/**
 * Update an existing material row in place. CONFIRMED 2026-09-01 via a
 * real HAR (S189443/item 1/material 1, edited + saved in the live SKU
 * Manager UI): same shape as item's update — `PUT
 * .../item/{itemId}/material/{materialId}` (id in the URL), body is the
 * same fields as create plus `materialId` included at the end.
 */
export async function sspUpdateMaterial(settings, sspCode, itemId, materialId, materialFields) {
  const { userName } = getSspConfig(settings);
  const body = {
    sspNumber: sspCode,
    skuNumber: 0,
    itemId,
    userName,
    userType: "INTERNAL",
    ...materialFields,
    materialId,
  };
  const { json } = await sspRequest(
    settings,
    "PUT",
    `/v1/ssp/product/${sspCode}/item/${itemId}/material/${materialId}${q(userName)}`,
    body
  );
  return { materialId: json?.data?.materialId ?? materialId, data: json?.data };
}

// `existingStoneId`: same update-by-id convention as sspAddMaterial above,
// applied to the one endpoint that literally has "add" in its own name —
// so this is the least-confirmed of the three. Watch the returned stoneId
// closely; if it always differs from what was sent, this endpoint may be
// create-only and stones will need a different fix (e.g. a captured HAR of
// SKU Manager's own "edit stone" action).
export async function sspAddStone(settings, sspCode, itemId, stoneFields, existingStoneId = 0) {
  const { userName } = getSspConfig(settings);
  const body = {
    sspNumber: sspCode,
    skuNumber: null,
    itemId,
    stoneId: existingStoneId || 0,
    userName,
    userType: "EXTERNAL", // matches the recorded add-stone traffic
    ...stoneFields,
  };
  const { json } = await sspRequest(
    settings,
    "POST",
    `/v1/ssp/product/${sspCode}/item/${itemId}/stone/add-stone`,
    body
  );
  const stoneId = json?.data?.stoneId ?? null;
  return { stoneId, data: json?.data };
}

/**
 * Stage one image (fetch from its R2/http(s) URL, run it through the AI
 * QA scorer, land it in SSP's own bucket) via the ssp-image-proxy
 * Netlify function — this whole pipeline touches hosts the browser can't
 * reach cross-origin, so it runs server-side. Returns the header-ready
 * `images[]` entry: {imageUrl, isPrimary, qaStatus, QADetailedResponse}.
 */
export async function sspStageImage(settings, { sspCode, sourceUrl, filename, isPrimary = false }) {
  const cached = readImageCache(sspCode, sourceUrl, filename);
  if (cached) return cached;

  const { token } = getSspConfig(settings);
  const res = await fetch("/api/ssp-image", {
    method: "POST",
    headers: { "content-type": "application/json", "x-ssp-token": token, ...(await staffAuthHeaders()) },
    body: JSON.stringify({ sspCode, sourceUrl, filename, isPrimary }),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* non-JSON */
  }
  if (!res.ok || json?.success === false) {
    throw new Error(`Image staging failed for ${filename}: ${json?.errorMessage || text.slice(0, 300)}`);
  }
  writeImageCache(sspCode, sourceUrl, filename, json.data);
  return json.data;
}

// The R2 source is whatever format the catalog image actually is (PNG is
// common) — CONFIRMED 2026-09-01 (a real qaStatus:"fail" response): always
// naming the staged file "<name>.jpg" regardless of the source's real
// format made SSP's own QA tool flag "File extension jpg doesn't match
// detected format png". Read the real extension off the source URL so the
// filename we tell SSP (and the content-type ssp-image-proxy.mjs derives
// from it) actually match the bytes.
function extForSourceUrl(url) {
  const ext = (String(url || "").split(/[?#]/)[0].match(/\.([a-z0-9]+)$/i) || [])[1];
  const lower = (ext || "").toLowerCase();
  return ["jpg", "jpeg", "png", "webp"].includes(lower) ? (lower === "jpeg" ? "jpg" : lower) : "jpg";
}

/**
 * Stage every image for one sample. `sourceUrls` are full https URLs
 * (e.g. `${VITE_DB_HOST_URL}${sample.images[i]}`). Fewer than 2 sources
 * sends the same one twice under a different filename — SSP wants >=2.
 */
export async function sspStageImagesForSample(settings, { sspCode, sourceUrls, baseFilename }) {
  // SSP's header wants 2 to 4 photos with exactly one primary.
  const urls = [...new Set((sourceUrls || []).filter(Boolean))].slice(0, 4);
  if (!urls.length) return [];
  const effective = urls.length >= 2 ? urls : [urls[0], urls[0]];
  const out = new Array(effective.length);
  let next = 0;
  // Small pool (2 at a time): faster than one-by-one without hammering SSP/QA.
  const worker = async () => {
    while (next < effective.length) {
      const i = next++;
      const ext = extForSourceUrl(effective[i]);
      const filename = i === 0 ? `${baseFilename}.${ext}` : `${baseFilename}-${i + 1}.${ext}`;
      out[i] = await sspStageImage(settings, {
        sspCode,
        sourceUrl: effective[i],
        filename,
        isPrimary: i === 0,
      });
    }
  };
  await Promise.all(Array.from({ length: Math.min(2, effective.length) }, worker));
  return out;
}

/**
 * Signet's own metal prices for an SSP number (the "Global Sourcing Metal
 * Lock" panel in SKU Manager). SSP saves whatever material/finding prices we
 * send and does not re-price on submit, so items must carry THIS lock, not
 * the market (LBMA) price -- e.g. silver lock 65 vs market 60.20.
 * Needs an existing SSP number. Returns { gold, silver, platinum } as USD
 * { lock, live } numbers, or throws if the response has no lock.
 */
export async function sspGetGlobalMetalLock(settings, sspCode) {
  const { json } = await sspRequest(settings, "POST", "/v1/ssp/product/get-product-details", {
    sspCode,
    skuNumber: "",
  });
  const rows = json?.data?.globalSourcingMetalLock?.metalCostPricesUSA;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error(`SSP returned no Global Metal Lock for ${sspCode}`);
  }
  const out = {};
  for (const r of rows) {
    const key = String(r?.metalType || "").toLowerCase();
    const lock = Number(r?.globalMetalCost);
    const live = Number(r?.liveMetalCost);
    if (key && Number.isFinite(lock) && lock > 0) out[key] = { lock, live: Number.isFinite(live) ? live : null };
  }
  return out;
}

/** Read a product header back (verification / linking). */
export async function sspGetHeader(settings, sspCode) {
  return sspRequest(settings, "GET", `/v1/ssp/product/${sspCode}/header`);
}

/** Item-level dropdown vocabularies — handy when refining the mapping. */
export async function sspGetItemFilters(settings, sspCode) {
  return sspRequest(settings, "GET", `/v1/ssp/product/${sspCode}/item/get-filters`);
}

/**
 * Live material rows for an item. Returns an array — empty when SSP
 * answers 204 No Content, which is what it does when the item genuinely
 * has no material attached.
 *
 * This is the source of truth for create-vs-update. Do NOT trust a stored
 * materialId: SSP's `PUT .../material/{id}` against an id that does not
 * exist returns HTTP 200 with `success: true` and echoes the payload back,
 * but silently persists nothing (CONFIRMED 2026-09-01, S189748/item 1 —
 * the PUT "succeeded" while SSP's own validator kept reporting "Item
 * indicates it should have 1 or more Material components, but none were
 * found"). Always GET first and branch on what is actually there.
 */
/**
 * Live finding rows for an item. Same contract as sspGetItemMaterials: empty
 * array when SSP answers 204, and the source of truth for create-vs-update.
 * Assume the same phantom-success behaviour the material PUT has until
 * proven otherwise -- never branch on a stored findingId alone.
 */
export async function sspGetItemFindings(settings, sspCode, itemId) {
  const { userName } = getSspConfig(settings);
  const { json } = await sspRequest(
    settings,
    "GET",
    `/v1/ssp/product/${sspCode}/item/${itemId}/findings${q(userName)}`
  );
  const data = json?.data ?? json;
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") return [data];
  return [];
}

/** Create a finding row. POST to the collection path, id minted by SSP. */
export async function sspAddFinding(settings, sspCode, itemId, findingFields) {
  const { userName } = getSspConfig(settings);
  const body = {
    sspNumber: sspCode,
    skuNumber: 0,
    itemId,
    userName,
    userType: "INTERNAL",
    ...findingFields,
  };
  const { json } = await sspRequest(
    settings,
    "POST",
    `/v1/ssp/product/${sspCode}/item/${itemId}/finding${q(userName)}`,
    body
  );
  return { findingId: json?.data?.findingId ?? null, data: json?.data };
}

/** Update a finding in place -- id in the URL and echoed in the body. */
export async function sspUpdateFinding(settings, sspCode, itemId, findingId, findingFields) {
  const { userName } = getSspConfig(settings);
  const body = {
    sspNumber: sspCode,
    skuNumber: 0,
    itemId,
    userName,
    userType: "INTERNAL",
    ...findingFields,
    findingId,
  };
  const { json } = await sspRequest(
    settings,
    "PUT",
    `/v1/ssp/product/${sspCode}/item/${itemId}/finding/${findingId}${q(userName)}`,
    body
  );
  return { findingId: json?.data?.findingId ?? findingId, data: json?.data };
}

/**
 * Labor cost. One record per item, so this is an upsert -- no create/update
 * split and no id. CONFIRMED via a real HAR (S189443): the payload nests
 * everything under `model`, uses lowercase `userType: "internal"`, and sends
 * itemId as a STRING. SSP computes every ttl* total, so send the inputs and
 * leave the totals null.
 */
export async function sspUpdateLaborCost(settings, sspCode, itemId, model) {
  const { userName } = getSspConfig(settings);
  // sspCreate.js builds the finish row before sspCode/itemId are known for
  // a brand-new item (they're placeholders at prepare-time), so force the
  // REAL, resolved values onto every finish entry here rather than trust
  // whatever the caller passed -- a stale/empty sspCode or itemId on the
  // finish row (confirmed cause of an HTTP 400 on S192244/item 1) doesn't
  // match the product/item in the URL and SSP rejects the whole payload.
  const finish = Array.isArray(model?.finish)
    ? model.finish.map((f) => ({ ...f, sspCode, itemId: String(itemId) }))
    : model?.finish;
  const body = {
    userName,
    userType: "internal",
    model: {
      sspCode,
      itemId: String(itemId),
      sku: 0,
      ...model,
      finish,
    },
  };
  const { json } = await sspRequest(
    settings,
    "PUT",
    `/v1/ssp/product/${sspCode}/item/${itemId}/update-laborcost`,
    body
  );
  return { data: json?.data };
}

/** Read the labor record back, to confirm a write landed. */
export async function sspGetLaborCost(settings, sspCode, itemId) {
  const { json } = await sspRequest(
    settings,
    "GET",
    `/v1/ssp/product/${sspCode}/item/${itemId}/get-laborcost`
  );
  return json?.data ?? null;
}

/**
 * Vendor cost. One record per item, upsert -- no create/update split and no
 * id, same shape as labor cost. CONFIRMED via a real HAR (S192244, 2026-09-10,
 * PUT -> 200 OK): the payload nests everything under `model`, but unlike
 * labor cost it uses UPPERCASE `userType: "INTERNAL"`, and `itemId` inside
 * the model is a NUMBER (labor cost sends it as a string) -- do not
 * normalize these two endpoints to match each other, they are genuinely
 * different. Unlike labor cost, the confirmed capture shows the caller
 * DOES send current rollup totals (ttlAllLaborCosts, ttlAllMaterialCost)
 * rather than leaving them null -- this endpoint appears to consume
 * already-known totals from the other tabs rather than compute them from
 * scratch, so pass through whatever the material/labor steps most
 * recently produced for this item.
 *
 * NOT YET WIRED into sendPreparedSspCreates: building the full payload
 * requires deciding how PLM fields map to vendorDutyRate, tagCost/tagQty,
 * vdrPackagingDesc/Cost, dropshipFee, and the overcost/tether fields --
 * several of those (isFirstSequentialItem, tetherOvercostGrid,
 * isOvercostTetherToggleOn/Disabled, canEditOvercostPercent) are unconfirmed
 * business rules, not just missing plumbing. See the handoff doc.
 */
export async function sspUpdateVendorCost(settings, sspCode, itemId, model) {
  const { userName } = getSspConfig(settings);
  const body = {
    userName,
    userType: "INTERNAL",
    model: {
      sspCode,
      itemId: Number(itemId),
      ...model,
    },
  };
  const { json } = await sspRequest(
    settings,
    "PUT",
    `/v1/ssp/product/${sspCode}/item/${itemId}/update-vendorcost`,
    body
  );
  return { data: json?.data };
}

/** Read the vendor cost record back, to confirm a write landed. */
export async function sspGetVendorCost(settings, sspCode, itemId) {
  const { json } = await sspRequest(
    settings,
    "GET",
    `/v1/ssp/product/${sspCode}/item/${itemId}/get-vendorcost`
  );
  return json?.data ?? null;
}

export async function sspGetItemMaterials(settings, sspCode, itemId) {
  const { userName } = getSspConfig(settings);
  const { json } = await sspRequest(
    settings,
    "GET",
    `/v1/ssp/product/${sspCode}/item/${itemId}/materials${q(userName)}`
  );
  const data = json?.data ?? json;
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") return [data];
  return [];
}

// UNCONFIRMED endpoint -- no real capture of SKU Manager loading an
// item's Stone tab yet, only guessed by symmetry with materials/findings
// (".../item/{itemId}/materials", ".../item/{itemId}/findings" are both
// real, captured shapes). Added 2026-09-15 after Kevin found stones
// recorded as created (a stoneId saved to samples.ssp_stone_ids) that
// were NOT actually on the item in SKU Manager -- sspAddStone has never
// had a verify-after-write, unlike material/finding, so a phantom
// success there was never caught. If this 404s or comes back empty even
// right after a real add-stone, the endpoint guess is wrong -- capture
// the real one from SKU Manager's Network tab and fix the path here.
export async function sspGetItemStones(settings, sspCode, itemId) {
  const { userName } = getSspConfig(settings);
  const { json } = await sspRequest(
    settings,
    "GET",
    `/v1/ssp/product/${sspCode}/item/${itemId}/stones${q(userName)}`
  );
  const data = json?.data ?? json;
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") return [data];
  return [];
}
