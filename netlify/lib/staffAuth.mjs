// Shared guard for staff-only Netlify functions: the caller must send a valid
// staff Supabase session token as "Authorization: Bearer <token>". Vendor portal
// sessions are a different system and never pass this check.
//
// A valid Supabase session alone is NOT enough (anyone who can sign up would pass).
// FAILS CLOSED: the user must be in STAFF_ALLOWED_EMAILS (comma separated) or have
// app_metadata.role of "staff" or "admin" (app_metadata is server-controlled only).

export function isStaffUser(u, env = process.env) {
  if (!u?.id) return false;
  const role = u.app_metadata?.role;
  if (role === "staff" || role === "admin") return true;
  const email = String(u.email || "").trim().toLowerCase();
  if (!email) return false;
  return String(env.STAFF_ALLOWED_EMAILS || "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .includes(email);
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
    return isStaffUser(u, env) ? u : null;
  } catch {
    return null;
  }
}

export const notSignedIn = () =>
  Response.json({ success: false, errorMessage: "Not signed in" }, { status: 401, headers: { "cache-control": "no-store" } });
