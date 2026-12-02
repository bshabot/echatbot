// Shared guard for staff-only Netlify functions: the caller must send a valid
// staff Supabase session token as "Authorization: Bearer <token>". Vendor portal
// sessions are a different system and never pass this check.
//
// A valid Supabase session alone is NOT enough (anyone who can sign up would pass).
// FAILS CLOSED: the signed-in user must match ANY of
//   - STAFF_ALLOWED_EMAILS  (env, comma separated; static extra allow-list)
//   - STAFF_ADMIN_EMAILS    (env, comma separated; the one-time bootstrap of the first admin(s))
//   - JWT app_metadata.role of "staff" or "admin" (app_metadata is server-controlled only)
//   - a row in public.staff_access for their lowercased email (managed in Settings > Staff access)
// The user must also have a CONFIRMED email (email_confirmed_at), whichever way they qualify.
// If the staff_access lookup errors, the user is denied.

const CACHE_MS = 5000;
const cache = new Map(); // email -> { at, row } (row is null when the email has no staff_access row)

const lowerEmail = (u) => String(u?.email || "").trim().toLowerCase();
const envList = (v) =>
  String(v || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

export const envStaffEmails = (env = process.env) => envList(env.STAFF_ALLOWED_EMAILS);
export const envAdminEmails = (env = process.env) => envList(env.STAFF_ADMIN_EMAILS);

// Forget a cached lookup (the staff-admin function calls this after a change; other
// server instances pick the change up when their 30 second cache entry expires).
export function clearStaffCache(email) {
  if (email) cache.delete(String(email).trim().toLowerCase());
  else cache.clear();
}

// The staff_access row for an email, or null. THROWS when the lookup fails (callers deny).
async function staffRow(email, env, fetchImpl, fresh = false) {
  const hit = fresh ? null : cache.get(email);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.row;
  const url = (env.SUPABASE_URL || env.VITE_SUPABASE_URL || "").replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY || "";
  if (!url || !key) throw new Error("staff_lookup_not_configured");
  const r = await fetchImpl(`${url}/rest/v1/staff_access?select=email,role&email=eq.${encodeURIComponent(email)}&limit=1`, {
    headers: key.startsWith("eyJ") ? { apikey: key, authorization: `Bearer ${key}` } : { apikey: key },
  });
  if (!r.ok) throw new Error("staff_lookup_failed");
  const rows = await r.json();
  const row = Array.isArray(rows) && rows[0] ? { email: rows[0].email, role: rows[0].role } : null;
  cache.set(email, { at: Date.now(), row });
  return row;
}

// Sync checks only (env lists and JWT metadata); no database.
export function isStaffUser(u, env = process.env) {
  if (!u?.id) return false;
  const role = u.app_metadata?.role;
  if (role === "staff" || role === "admin") return true;
  const email = lowerEmail(u);
  if (!email) return false;
  return envStaffEmails(env).includes(email) || envAdminEmails(env).includes(email);
}

// Admin of the staff list: STAFF_ADMIN_EMAILS or staff_access.role = 'admin'. Fails closed.
// `fresh` skips the lookup cache (the staff-admin function re-reads the table on every call).
export async function isStaffAdmin(u, env = process.env, fetchImpl = fetch, fresh = false) {
  if (!u?.id) return false;
  const email = lowerEmail(u);
  if (!email) return false;
  if (envAdminEmails(env).includes(email)) return true;
  try {
    return (await staffRow(email, env, fetchImpl, fresh))?.role === "admin";
  } catch {
    return false;
  }
}

export async function requireStaff(req, env = process.env, fetchImpl = fetch) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();
  const SUPABASE_URL = env.VITE_SUPABASE_URL || env.SUPABASE_URL;
  const SUPABASE_ANON = env.VITE_SUPABASE_ANON_KEY || env.SUPABASE_ANON_KEY;
  if (!token || token.length > 4000 || !SUPABASE_URL || !SUPABASE_ANON) return null;
  try {
    const r = await fetchImpl(`${SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: SUPABASE_ANON, authorization: `Bearer ${token}` },
    });
    if (!r.ok) return null;
    const u = await r.json();
    if (!u?.id || !(u.email_confirmed_at || u.confirmed_at)) return null; // unconfirmed email: deny
    if (isStaffUser(u, env)) return u;
    const email = lowerEmail(u);
    if (!email) return null;
    return (await staffRow(email, env, fetchImpl)) ? u : null;
  } catch {
    return null; // lookup or network error: deny
  }
}

export const notSignedIn = () =>
  Response.json({ success: false, errorMessage: "Not signed in" }, { status: 401, headers: { "cache-control": "no-store" } });
