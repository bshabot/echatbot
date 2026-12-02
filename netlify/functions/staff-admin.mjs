// netlify/functions/staff-admin.mjs
//
// Manage the staff allow-list (table public.staff_access) from Settings > Staff access.
// Caller must be staff (requireStaff) AND an admin (isStaffAdmin), else 403.
// Actions: list, users, add {email, role, note, permissions}, setRole {email, role, permissions?},
//          setPermissions {email, permissions}, remove {email}
// The first admin comes from the STAFF_ADMIN_EMAILS env var; everyone else is managed here.
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, STAFF_ADMIN_EMAILS, optional STAFF_ALLOWED_EMAILS

import { checkRequest, json, keyHeaders, readJson, supabaseConfig } from "../vendor-lib/shared.mjs";
import { clearStaffCache, envAdminEmails, envStaffEmails, isStaffAdmin, requireStaff } from "../lib/staffAuth.mjs";

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const ROLES = ["staff", "admin"];
// Keep in sync with PERMISSIONS in src/utils/permissions.js (and the SQL in 20261203000300_staff_permissions.sql).
const PERMISSION_KEYS = ["signet_ap"];

// Returns a clean permission array, or null when the input is not an array of known keys.
const cleanPermissions = (v) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((k) => PERMISSION_KEYS.includes(k))) return null;
  return [...new Set(v)];
};

export function createHandler({ env = process.env, fetchImpl = fetch } = {}) {
  async function db(method, query, body, prefer) {
    const { url, key } = supabaseConfig(env);
    if (!url || !key) throw new Error("server_not_configured");
    const res = await fetchImpl(`${url}/rest/v1/staff_access${query}`, {
      method,
      headers: {
        ...keyHeaders(key),
        ...(body ? { "content-type": "application/json" } : {}),
        ...(prefer ? { prefer } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(res.status === 409 ? "exists" : "db_failed");
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  const listRows = () => db("GET", "?select=email,role,note,added_by,created_at,permissions&order=created_at.asc");

  // Supabase Auth users (id, email, last_sign_in_at only), via the admin REST API.
  async function authUsers() {
    const { url, key } = supabaseConfig(env);
    if (!url || !key) throw new Error("server_not_configured");
    const out = [];
    for (let page = 1; page <= 50; page++) {
      const res = await fetchImpl(`${url}/auth/v1/admin/users?page=${page}&per_page=200`, { headers: keyHeaders(key) });
      if (!res.ok) throw new Error("users_failed");
      const body = await res.json();
      const batch = Array.isArray(body?.users) ? body.users : [];
      for (const u of batch) {
        if (u?.email) out.push({ id: u.id, email: String(u.email).toLowerCase(), last_sign_in_at: u.last_sign_in_at || null });
      }
      if (batch.length < 200) break;
    }
    return out;
  }

  return async function handler(req) {
    const bad = checkRequest(req, env);
    if (bad) return bad;
    try {
      const caller = await requireStaff(req, env, fetchImpl);
      if (!caller) return json({ error: "denied" }, 401);
      if (!(await isStaffAdmin(caller, env, fetchImpl))) {
        return json({ error: "forbidden", message: "Only admins can manage staff access." }, 403);
      }

      const parsed = await readJson(req);
      if (parsed.tooLarge) return json({ error: "too_large" }, 413);
      if (parsed.bad) return json({ error: "bad_request" }, 400);
      const { action, role, note } = parsed.body;
      const perms = cleanPermissions(parsed.body.permissions);
      const email = typeof parsed.body.email === "string" ? parsed.body.email.trim().toLowerCase() : "";
      const callerEmail = String(caller.email || "").trim().toLowerCase();

      if (action === "users") return json({ ok: true, users: await authUsers() });

      if (action === "list") {
        const rows = await listRows();
        const admins = envAdminEmails(env);
        const envRows = [
          ...admins.map((e) => ({ email: e, role: "admin", source: "env" })),
          ...envStaffEmails(env)
            .filter((e) => !admins.includes(e))
            .map((e) => ({ email: e, role: "staff", source: "env" })),
        ];
        return json({ ok: true, rows: [...rows.map((r) => ({ ...r, source: "db" })), ...envRows] });
      }

      if (!EMAIL.test(email)) return json({ error: "invalid", message: "Enter a valid email address." }, 400);

      // Removing or demoting an admin must leave at least one admin (env bootstrap admins count).
      const wouldStrand = async () => {
        if (envAdminEmails(env).length > 0) return false;
        const rows = await listRows();
        return !rows.some((r) => r.role === "admin" && r.email !== email);
      };
      const lastAdmin = () => json({ error: "last_admin", message: "That would leave no admins. Make someone else an admin first." }, 409);

      switch (action) {
        case "add": {
          if (!ROLES.includes(role)) return json({ error: "invalid", message: "Pick a role." }, 400);
          if (!perms) return json({ error: "invalid", message: "Unknown permission." }, 400);
          if (!(await authUsers()).some((u) => u.email === email)) {
            return json({ error: "no_user", message: "That person has no login yet. Create their Supabase user first." }, 400);
          }
          const cleanNote = typeof note === "string" ? note.trim().slice(0, 200) : "";
          try {
            await db("POST", "", { email, role, permissions: perms, note: cleanNote || null, added_by: callerEmail || null }, "return=minimal");
          } catch (e) {
            if (e.message === "exists") return json({ error: "exists", message: "That email is already on the list." }, 409);
            throw e;
          }
          clearStaffCache(email);
          return json({ ok: true });
        }
        case "setRole": {
          if (!ROLES.includes(role)) return json({ error: "invalid", message: "Pick a role." }, 400);
          if (!perms) return json({ error: "invalid", message: "Unknown permission." }, 400);
          if (role !== "admin" && (await wouldStrand())) return lastAdmin();
          const patch = parsed.body.permissions === undefined ? { role } : { role, permissions: perms };
          await db("PATCH", `?email=eq.${encodeURIComponent(email)}`, patch, "return=minimal");
          clearStaffCache(email);
          return json({ ok: true });
        }
        case "setPermissions": {
          if (!perms || parsed.body.permissions === undefined) return json({ error: "invalid", message: "Unknown permission." }, 400);
          await db("PATCH", `?email=eq.${encodeURIComponent(email)}`, { permissions: perms }, "return=minimal");
          clearStaffCache(email);
          return json({ ok: true });
        }
        case "remove": {
          if (await wouldStrand()) return lastAdmin();
          await db("DELETE", `?email=eq.${encodeURIComponent(email)}`, null, "return=minimal");
          clearStaffCache(email);
          return json({ ok: true });
        }
        default:
          return json({ error: "bad_request" }, 400);
      }
    } catch {
      return json({ error: "server_error" }, 500);
    }
  };
}

export default createHandler();
