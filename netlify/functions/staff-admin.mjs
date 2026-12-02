// netlify/functions/staff-admin.mjs
//
// Manage the staff allow-list (table public.staff_access) from Settings > Staff access.
// Caller must be staff (requireStaff) AND an admin (isStaffAdmin, fresh read, no cache), else 403.
// Actions: list, users, add {email, role, note, permissions}, setRole {email, role, permissions?},
//          setPermissions {email, permissions}, remove {email},
//          applyChanges {changes: [{email, changed: {access?, permissions?, note?}, base: {access, permissions, note}}]}
// The first admin comes from the STAFF_ADMIN_EMAILS env var; everyone else is managed here.
// Env: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, STAFF_ADMIN_EMAILS, optional STAFF_ALLOWED_EMAILS

import { checkRequest, json, keyHeaders, readJson, supabaseConfig } from "../vendor-lib/shared.mjs";
import { clearStaffCache, envAdminEmails, envStaffEmails, isStaffAdmin, requireStaff } from "../lib/staffAuth.mjs";

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const ROLES = ["staff", "admin"];
const ACCESS = ["none", "staff", "admin"];
// Keep in sync with PERMISSIONS in src/utils/permissions.js (and the SQL in 20261203000300_staff_permissions.sql).
const PERMISSION_KEYS = ["signet_ap"];
const STALE = "Changed by someone else, reload.";

// Returns a clean permission array, or null when the input is not an array of known keys.
const cleanPermissions = (v) => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every((k) => PERMISSION_KEYS.includes(k))) return null;
  return [...new Set(v)];
};
const cleanNote = (v) => (typeof v === "string" ? v.trim().slice(0, 200) : "");
const sameList = (a, b) => JSON.stringify([...(a || [])].sort()) === JSON.stringify([...(b || [])].sort());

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
  const q = (email) => `?email=eq.${encodeURIComponent(email)}`;

  // PATCH / DELETE that must hit exactly one existing row; returns false when nothing matched.
  async function changeRow(method, email, body) {
    const out = await db(method, q(email), body || null, "return=representation");
    return Array.isArray(out) && out.length > 0;
  }

  // Put a row back to how it was (before = the row, or null when it did not exist).
  async function restore(email, before) {
    if (before) {
      await db("POST", "?on_conflict=email", before, "resolution=merge-duplicates,return=minimal");
    } else {
      await db("DELETE", q(email), null, "return=minimal");
    }
  }

  const hasEnvAdmins = () => envAdminEmails(env).length > 0;
  const hasAdmin = (rows) => hasEnvAdmins() || rows.some((r) => r.role === "admin");

  async function fullList() {
    const rows = await listRows();
    const admins = envAdminEmails(env);
    const envRows = [
      ...admins.map((e) => ({ email: e, role: "admin", source: "env" })),
      ...envStaffEmails(env)
        .filter((e) => !admins.includes(e))
        .map((e) => ({ email: e, role: "staff", source: "env" })),
    ];
    return [...rows.map((r) => ({ ...r, source: "db" })), ...envRows];
  }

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
        if (u?.email) out.push({ id: u.id, email: String(u.email).trim().toLowerCase(), last_sign_in_at: u.last_sign_in_at || null });
      }
      if (batch.length < 200) break;
    }
    return out;
  }

  const lastAdminResponse = () =>
    json({ error: "last_admin", message: "That would leave no admins. Make someone else an admin first." }, 409);

  // Batch save from the Settings card. Each row carries only the fields that changed plus the baseline
  // the edit was based on; a row whose current value differs from its baseline is rejected (stale edit).
  // The whole batch is validated (including the resulting set of admins) before anything is written;
  // after that each row is applied and reported on its own, and the admin set is re-checked afterwards.
  async function applyChanges(changes, callerEmail) {
    if (!Array.isArray(changes) || changes.length === 0 || changes.length > 200) return json({ error: "bad_request" }, 400);
    const seen = new Set();
    const items = [];
    for (const c of changes) {
      const email = typeof c?.email === "string" ? c.email.trim().toLowerCase() : "";
      const ch = c?.changed && typeof c.changed === "object" ? c.changed : null;
      const base = c?.base && typeof c.base === "object" ? c.base : null;
      const permsNew = ch && "permissions" in ch ? cleanPermissions(ch.permissions) : undefined;
      const permsBase = base ? cleanPermissions(base.permissions) : null;
      if (
        !EMAIL.test(email) || seen.has(email) || !ch || !base || permsNew === null || !permsBase ||
        (ch.access !== undefined && !ACCESS.includes(ch.access)) || !ACCESS.includes(base.access) ||
        Object.keys(ch).length === 0
      ) {
        return json({ error: "invalid", message: "One of the changes is not valid." }, 400);
      }
      seen.add(email);
      items.push({
        email,
        access: ch.access,
        permissions: permsNew,
        note: "note" in ch ? cleanNote(ch.note) || null : undefined,
        base: { access: base.access, permissions: permsBase, note: cleanNote(base.note) },
      });
    }

    const current = await listRows();
    const byEmail = new Map(current.map((r) => [r.email, r]));
    const results = new Map();
    const fail = (email, error) => results.set(email, { email, ok: false, error });

    // Stale-edit check: every changed field must still hold the baseline value the edit was based on.
    for (const i of items) {
      const row = byEmail.get(i.email);
      const curAccess = row ? row.role : "none";
      const stale =
        curAccess !== i.base.access ||
        (row &&
          ((i.permissions !== undefined && !sameList(row.permissions, i.base.permissions)) ||
            (i.note !== undefined && (row.note || "") !== i.base.note)));
      if (stale) fail(i.email, STALE);
    }

    // Resulting row for each remaining item (null = row removed).
    const plan = [];
    for (const i of items) {
      if (results.has(i.email)) continue;
      const row = byEmail.get(i.email);
      const access = i.access ?? (row ? row.role : "none");
      if (access === "none") {
        if (row) plan.push({ email: i.email, before: row, after: null });
        else results.set(i.email, { email: i.email, ok: true });
        continue;
      }
      plan.push({
        email: i.email,
        before: row || null,
        after: {
          email: i.email,
          role: access,
          permissions: i.permissions ?? (row ? row.permissions || [] : []),
          note: i.note !== undefined ? i.note : row ? row.note : null,
          ...(row ? {} : { added_by: callerEmail || null }),
        },
      });
    }

    // New rows need an existing Supabase login (nobody is typo'd in).
    if (plan.some((p) => p.after && !p.before)) {
      const known = new Set((await authUsers()).map((u) => u.email));
      for (const p of [...plan]) {
        if (p.after && !p.before && !known.has(p.email)) {
          fail(p.email, "That person has no login yet.");
          plan.splice(plan.indexOf(p), 1);
        }
      }
    }

    // Never leave zero admins (env admins count). Only refuse when an admin is being removed or demoted.
    if (!hasEnvAdmins() && hasAdmin(current)) {
      const finalRole = new Map(current.map((r) => [r.email, r.role]));
      for (const p of plan) {
        if (p.after) finalRole.set(p.email, p.after.role);
        else finalRole.delete(p.email);
      }
      if (![...finalRole.values()].includes("admin")) {
        return json({ error: "last_admin", message: "That would leave no admins. Keep at least one admin." }, 409);
      }
    }

    const done = [];
    for (const p of plan) {
      try {
        let hit = true;
        if (!p.after) hit = await changeRow("DELETE", p.email);
        else if (p.before) hit = await changeRow("PATCH", p.email, { role: p.after.role, permissions: p.after.permissions, note: p.after.note });
        else await db("POST", "", p.after, "return=minimal");
        if (hit) {
          done.push(p);
          results.set(p.email, { email: p.email, ok: true });
        } else {
          fail(p.email, STALE);
        }
      } catch {
        fail(p.email, "Could not save this change.");
      }
      clearStaffCache(p.email);
    }

    // Re-check after writing (two admins saving at once): if the admin set is now empty, undo this batch.
    if (done.length && !hasEnvAdmins() && hasAdmin(current)) {
      let nowEmpty = false;
      try {
        nowEmpty = !hasAdmin(await listRows());
      } catch {
        nowEmpty = false;
      }
      if (nowEmpty) {
        for (const p of done) {
          try {
            await restore(p.email, p.before);
          } catch {
            /* best effort; the caller is told the batch was refused */
          }
          clearStaffCache(p.email);
        }
        return json({ error: "last_admin", message: "That would leave no admins, so nothing was kept. Reload and try again." }, 409);
      }
    }

    const out = { ok: true, results: items.map((i) => results.get(i.email)) };
    try {
      out.rows = await fullList();
    } catch {
      out.listError = true; // the writes above did happen; the UI reloads the list itself
    }
    return json(out);
  }

  return async function handler(req) {
    const bad = checkRequest(req, env);
    if (bad) return bad;
    try {
      const caller = await requireStaff(req, env, fetchImpl);
      if (!caller) return json({ error: "denied" }, 401);
      // Fresh read (no cache) so removals and demotions take effect immediately here.
      if (!(await isStaffAdmin(caller, env, fetchImpl, true))) {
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

      if (action === "list") return json({ ok: true, rows: await fullList() });

      if (action === "applyChanges") return await applyChanges(parsed.body.changes, callerEmail);

      if (!EMAIL.test(email)) return json({ error: "invalid", message: "Enter a valid email address." }, 400);

      // Single-row changes: write, then re-check there is still an admin; if not, put the row back.
      const guarded = async (write) => {
        const rows = await listRows();
        const before = rows.find((r) => r.email === email) || null;
        if (!before) return json({ error: "not_found", message: "That person is not on the list." }, 404);
        // Only refuse when the target is the last admin (stale non-admin rows can always be cleaned up).
        if (before.role === "admin" && !hasEnvAdmins() && !rows.some((r) => r.role === "admin" && r.email !== email)) {
          if (write.leavesAdmin !== true) return lastAdminResponse();
        }
        if (!(await write.run())) return json({ error: "not_found", message: "That person is not on the list." }, 404);
        clearStaffCache(email);
        if (before.role === "admin" && !hasEnvAdmins() && !hasAdmin(await listRows())) {
          await restore(email, before);
          clearStaffCache(email);
          return lastAdminResponse();
        }
        return json({ ok: true });
      };

      switch (action) {
        case "add": {
          if (!ROLES.includes(role)) return json({ error: "invalid", message: "Pick a role." }, 400);
          if (!perms) return json({ error: "invalid", message: "Unknown permission." }, 400);
          if (!(await authUsers()).some((u) => u.email === email)) {
            return json({ error: "no_user", message: "That person has no login yet. Create their Supabase user first." }, 400);
          }
          try {
            await db("POST", "", { email, role, permissions: perms, note: cleanNote(note) || null, added_by: callerEmail || null }, "return=minimal");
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
          const patch = parsed.body.permissions === undefined ? { role } : { role, permissions: perms };
          return await guarded({ leavesAdmin: role === "admin", run: () => changeRow("PATCH", email, patch) });
        }
        case "setPermissions": {
          if (!perms || parsed.body.permissions === undefined) return json({ error: "invalid", message: "Unknown permission." }, 400);
          return await guarded({ leavesAdmin: true, run: () => changeRow("PATCH", email, { permissions: perms }) });
        }
        case "remove":
          return await guarded({ leavesAdmin: false, run: () => changeRow("DELETE", email) });
        default:
          return json({ error: "bad_request" }, 400);
      }
    } catch {
      return json({ error: "server_error" }, 500);
    }
  };
}

export default createHandler();
