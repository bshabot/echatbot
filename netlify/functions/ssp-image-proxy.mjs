// netlify/functions/ssp-image-proxy.mjs
//
// Server-side twin of tools/ssp-item-creator/src/images.js — the PLM's
// "Create in SSP" image step (see src/utils/sspClient.js's
// sspStageImage/sspStageImagesForSample). Runs the full pipeline captured
// in a real HAR (2026-08-25, S180933, two images — see
// tools/ssp-item-creator/docs/API-NOTES.md) server-side because it talks
// to hosts the browser can't reach cross-origin:
//
//   1. fetch the source image (e.g. an R2 URL)
//   2. POST the AI quality-tool's own presigned-url endpoint
//   3. PUT the bytes there
//   4. POST quality-analysis on that s3Key (scores the image)
//   5. POST SSP's presigned-url/generateUrl (needs the caller's SSP token)
//   6. PUT the bytes to SSP's own bucket -> that key is the imageUrl
//
// Nothing is stored here: the SSP token comes from the caller on every
// request (x-ssp-token, same convention as ssp-proxy.mjs), same as the
// main proxy.
//
// Step 1.5 (upscale) — added 2026-09-01 after a real quality-analysis
// response on G111ESQ3-14W flagged "Image width 560px is below minimum
// 1000px; Image height 560px is below minimum 1000px": SSP's own QA tool
// told us its real minimum, so bake that fix in before the image ever
// reaches the QA step, rather than uploading something we already know
// will fail and hoping someone notices.

import sharp from "sharp";

const QA_TOOL_BASE = "https://w0ilpcdyd6.execute-api.us-east-2.amazonaws.com/prod";
const SSP_API_BASE = "https://api.skumanager.cloud.jewels.com";
const MIN_IMAGE_DIMENSION_PX = 1000;
const SOURCE_FETCH_TIMEOUT_MS = 20000;
const MAX_SOURCE_BYTES = 25 * 1024 * 1024;

// The QA tool (an AWS API Gateway) rejected a plain server-to-server POST
// with {"message":"Unauthorized"} even though the captured HAR shows no
// authorization header on that call — it's gating on Origin/Referer/UA
// instead (or DevTools stripped the auth header on export; either way,
// matching the real browser call fixed it). Sent on every request in this
// pipeline, including the SSP API and both S3 PUTs, since the captured HAR
// shows the browser sending the identical set everywhere.
const BROWSER_LIKE_HEADERS = SSP_BROWSER_HEADERS;

function contentTypeFor(filename) {
  const ext = (filename.split(".").pop() || "").toLowerCase();
  if (ext === "png") return "image/png";
  if (ext === "webp") return "image/webp";
  return "image/jpeg";
}

import { requireStaff, notSignedIn } from "../lib/staffAuth.mjs";
import { SSP_BROWSER_HEADERS } from "../lib/browserHeaders.mjs";

// Only our own image hosts may be fetched (stops the function being used as an open
// proxy / internal-network scanner). Extra hosts: SSP_IMAGE_HOSTS env, comma separated.
const ALLOWED_IMAGE_HOSTS = new Set(
  [
    "pub-b66efeb5a8d3476795fc891ac563ff83.r2.dev",
    "ujwdpieleyuaiammaopj.supabase.co",
    ...String(process.env.SSP_IMAGE_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()),
  ].filter(Boolean)
);
function allowedSource(raw) {
  try {
    const u = new URL(String(raw));
    return u.protocol === "https:" && !u.username && !u.password && !u.port && ALLOWED_IMAGE_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export default async (req) => {
  if (req.method !== "POST") {
    return Response.json({ success: false, errorMessage: "POST only" }, { status: 405 });
  }
  if (!(await requireStaff(req))) return notSignedIn();
  const token = req.headers.get("x-ssp-token") || "";
  if (!token) {
    return Response.json(
      { success: false, errorMessage: "Missing SSP token (x-ssp-token header)" },
      { status: 401 }
    );
  }

  let body;
  try {
    body = await req.json();
  } catch {
    return Response.json({ success: false, errorMessage: "Invalid JSON body" }, { status: 400 });
  }
  const { sspCode, sourceUrl, filename, isPrimary } = body || {};
  if (!sourceUrl || !filename) {
    return Response.json(
      { success: false, errorMessage: "sourceUrl and filename are required" },
      { status: 400 }
    );
  }

  if (!allowedSource(sourceUrl)) {
    return Response.json({ success: false, errorMessage: "That image address is not allowed" }, { status: 400 });
  }

  try {
    const contentType = contentTypeFor(filename);

    // 1) fetch the source bytes (e.g. from R2)
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), SOURCE_FETCH_TIMEOUT_MS);
    let bytes;
    try {
      const srcRes = await fetch(sourceUrl, { redirect: "manual", signal: ac.signal });
      if (!srcRes.ok) throw new Error(`Could not fetch source image (${srcRes.status})`);
      const srcType = (srcRes.headers.get("content-type") || "").toLowerCase();
      if (!srcType.startsWith("image/")) throw new Error(`Source is not an image (${srcType || "no content-type"})`);
      const declared = Number(srcRes.headers.get("content-length") || 0);
      if (declared > MAX_SOURCE_BYTES) throw new Error("Source image is too large");
      // Stream with a running cap so a missing/lying content-length can't exhaust memory.
      const chunks = [];
      let total = 0;
      for await (const chunk of srcRes.body) {
        total += chunk.byteLength;
        if (total > MAX_SOURCE_BYTES) throw new Error("Source image is too large");
        chunks.push(chunk);
      }
      const buf = Buffer.concat(chunks);
      bytes = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    } catch (e) {
      if (e?.name === "AbortError") throw new Error("Timed out fetching source image");
      throw e;
    } finally {
      clearTimeout(timer);
    }

    // 1.5) upscale if either dimension is under SSP's real minimum. Scale
    // uniformly by whichever axis needs it more, so BOTH end up >=1000px
    // (a source that's already big enough on both axes is left untouched
    // — this only ever enlarges, never crops or distorts the aspect ratio).
    try {
      const meta = await sharp(Buffer.from(bytes)).metadata();
      const { width, height } = meta;
      if (width && height && (width < MIN_IMAGE_DIMENSION_PX || height < MIN_IMAGE_DIMENSION_PX)) {
        const scale = Math.max(MIN_IMAGE_DIMENSION_PX / width, MIN_IMAGE_DIMENSION_PX / height);
        const targetWidth = Math.ceil(width * scale);
        const targetHeight = Math.ceil(height * scale);
        const outFormat = meta.format === "png" ? "png" : meta.format === "webp" ? "webp" : "jpeg";
        const resized = await sharp(Buffer.from(bytes))
          .resize(targetWidth, targetHeight, { kernel: sharp.kernel.lanczos3 })
          .toFormat(outFormat, outFormat === "jpeg" ? { quality: 92 } : {})
          .toBuffer();
        bytes = resized.buffer.slice(resized.byteOffset, resized.byteOffset + resized.byteLength);
      }
    } catch (e) {
      // Don't fail the whole upload over a resize hiccup — worst case SSP's
      // own QA flags it the same way it did before this fix existed.
      console.error("Image upscale check failed, continuing with original bytes:", e?.message || e);
    }

    // 2) QA tool's own presigned slot
    const presignRes = await fetch(`${QA_TOOL_BASE}/presigned-url`, {
      method: "POST",
      headers: {
        ...BROWSER_LIKE_HEADERS,
        "content-type": "application/json",
        // The QA tool returned AWS API Gateway's canned {"message":
        // "Unauthorized"} (a Lambda-authorizer denial, not a plain CORS
        // rejection) until this was added. Neither HAR ever shows an
        // authorization header on ANY call -- including ones (like
        // add-stone) that definitely need the SSP bearer token -- so
        // Chrome's HAR export was scrubbing it, not proving it absent;
        // the real SSP frontend most likely stamps this same token onto
        // every outgoing call via one shared interceptor, this "external"
        // AWS host included.
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ filename, contentType }),
    });
    const presignJson = await presignRes.json();
    if (!presignRes.ok || !presignJson?.success) {
      throw new Error(`QA presigned-url failed: ${JSON.stringify(presignJson).slice(0, 300)}`);
    }
    const { uploadUrl, key: s3Key } = presignJson.data;

    // 3) PUT bytes to the QA bucket
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { ...BROWSER_LIKE_HEADERS, "Content-Type": contentType },
      body: bytes,
    });
    if (!putRes.ok) throw new Error(`QA bucket PUT failed -> HTTP ${putRes.status}`);

    // 4) quality-analysis
    const qaRes = await fetch(`${QA_TOOL_BASE}/quality-analysis`, {
      method: "POST",
      headers: {
        ...BROWSER_LIKE_HEADERS,
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ images: [{ s3Key, filename }] }),
    });
    const qaJson = await qaRes.json();
    if (!qaRes.ok || !qaJson?.success) {
      throw new Error(`quality-analysis failed: ${JSON.stringify(qaJson).slice(0, 300)}`);
    }
    const result = qaJson.data?.validatedImages?.[0]?.resultData || {};

    // 5) SSP's own presigned url — body is a bare string, not an object.
    // NOTE: earlier this used a "tempSspImages/" key on the theory that
    // SSP renames it to "sspImages/" server-side on save — that was
    // wrong (confirmed by a broken/empty image at the guessed sspImages/
    // path, 2026-08-26, product S188254: header/save doesn't verify the
    // referenced key actually has content, it just stores the string).
    // Request the real, final "sspImages/" key directly and upload there
    // instead, so the path we reference is the path that actually has
    // the bytes.
    const ext = (filename.match(/\.[^.]+$/) || [".jpg"])[0];
    const imageKey = `sspImages/${String(sspCode || "NEW").replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 40) || "NEW"}_${Date.now()}${ext}`;
    const genRes = await fetch(`${SSP_API_BASE}/v1/ssp/presigned-url/generateUrl`, {
      method: "POST",
      headers: {
        ...BROWSER_LIKE_HEADERS,
        "sec-fetch-site": "same-site",
        "x-data-source": "SSP",
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(imageKey),
    });
    const genJson = await genRes.json();
    if (!genRes.ok || !genJson?.success || !genJson?.data) {
      throw new Error(`SSP generateUrl failed: ${JSON.stringify(genJson).slice(0, 300)}`);
    }

    // 6) PUT bytes to SSP's own bucket
    const sspPutRes = await fetch(genJson.data, {
      method: "PUT",
      headers: { ...BROWSER_LIKE_HEADERS, "Content-Type": contentType },
      body: bytes,
    });
    if (!sspPutRes.ok) throw new Error(`SSP bucket PUT failed -> HTTP ${sspPutRes.status}`);

    // The actual object key is whatever SSP signed the PUT URL for, not
    // necessarily the `imageKey` string we asked generateUrl for -- confirmed
    // 2026-08-31 (product S188529): both uploaded images came back from
    // header/save with a valid-looking presigned GET, but S3 returned
    // NoSuchKey for both -- the PUT genuinely succeeded (the QA step's
    // content-specific description proves real bytes made it to AWS), so
    // the object exists somewhere, just not at the key we guessed and then
    // told header/save to reference. Parse the REAL key out of the signed
    // PUT URL itself so imageUrl always points at bytes that actually exist.
    let realImageKey = imageKey;
    try {
      realImageKey = decodeURIComponent(new URL(genJson.data).pathname.replace(/^\/+/, ""));
    } catch {
      /* malformed URL somehow — fall back to our guessed key rather than fail the whole upload */
    }

    // qaStatus/QADetailedResponse corrected against a real header/save
    // payload (2026-08-26, product S180933): qaStatus is the plain string
    // "pass" (not the QA tool's own "success"/"score" vocabulary) and
    // QADetailedResponse is a bare string — just the QA tool's
    // validationDescription text — not an object.
    return Response.json({
      success: true,
      data: {
        imageUrl: realImageKey,
        isPrimary: !!isPrimary,
        qaStatus: result.validationStatus === "success" ? "pass" : "fail",
        QADetailedResponse: result.validationDescription || "",
      },
    });
  } catch (e) {
    return Response.json(
      { success: false, errorMessage: e?.message || String(e) },
      { status: 502 }
    );
  }
};

export const config = { path: "/api/ssp-image" };
