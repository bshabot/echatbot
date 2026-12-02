import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import ConfirmationModal from "../ConfirmationModal";
import { useMessage } from "../Messages/MessageContext";
import { useUnsavedChanges } from "../../Hooks/useUnsavedChanges";
import { staffAdmin } from "../../utils/staffAdminApi";
import { PERMISSIONS } from "../../utils/permissions";

// Settings > Staff access. Every Supabase user in one table: pick their access level and, for
// staff, which areas they may use. Edits are only STAGED here; one Save button writes them all
// (staff-admin "applyChanges"). Rows from the STAFF_ADMIN_EMAILS / STAFF_ALLOWED_EMAILS environment
// variables are read-only (change those in Netlify); env-allowed people have no permissions, so
// they get no Signet AP. Admin-only: the server answers 403 otherwise.
const fmtTime = (ts) => {
  if (!ts) return "never";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
};

const norm = (d) =>
  d.access === "none"
    ? { access: "none", permissions: [], note: "" }
    : { access: d.access, permissions: [...(d.permissions || [])].sort(), note: (d.note || "").trim() };
const same = (a, b) => JSON.stringify(norm(a)) === JSON.stringify(norm(b));
const baselineOf = (p) =>
  p.db
    ? { access: p.db.role, permissions: p.db.permissions || [], note: p.db.note || "" }
    : { access: "none", permissions: [], note: "" };

export default function StaffAccessCard() {
  const { showMessage } = useMessage();
  const [users, setUsers] = useState([]);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [forbidden, setForbidden] = useState(false);
  const [saving, setSaving] = useState(false);
  const [search, setSearch] = useState("");
  const [drafts, setDrafts] = useState({}); // email -> staged {access, permissions, note}
  const [rowErrors, setRowErrors] = useState({}); // email -> message from the last save
  const [barError, setBarError] = useState("");
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [stale, setStale] = useState(false); // the server list changed while there are unsaved edits
  const rootRef = useRef(null);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  const load = useCallback(async () => {
    const [u, l] = await Promise.all([staffAdmin("users"), staffAdmin("list")]);
    if (u.status === 403 || l.status === 403) return setForbidden(true);
    if (!l.ok || !u.ok) setError(l.message || u.message || "Could not load staff access.");
    else setError("");
    setUsers(Array.isArray(u.users) ? u.users : []);
    setRows(Array.isArray(l.rows) ? l.rows : []);
  }, []);

  useEffect(() => {
    load().finally(() => setLoading(false));
  }, [load]);

  // When the tab becomes visible again or the window regains focus: reload the list if there are no
  // unsaved edits, otherwise just tell the user the server list changed.
  const refreshIfChanged = useCallback(async () => {
    if (Object.keys(draftsRef.current).length === 0) return load();
    const l = await staffAdmin("list");
    if (!l.ok || !Array.isArray(l.rows)) return undefined;
    const db = (rows) => JSON.stringify(rows.filter((x) => x.source === "db"));
    if (db(l.rows) !== db(rowsRef.current)) setStale(true);
    return undefined;
  }, [load]);

  useEffect(() => {
    const onFocus = () => {
      if (rootRef.current && rootRef.current.offsetParent !== null) refreshIfChanged();
    };
    window.addEventListener("focus", onFocus);
    let io;
    if (typeof IntersectionObserver !== "undefined" && rootRef.current) {
      let shown = false;
      io = new IntersectionObserver((entries) => {
        const vis = entries.some((e) => e.isIntersecting);
        if (vis && !shown) refreshIfChanged();
        shown = vis;
      });
      io.observe(rootRef.current);
    }
    return () => {
      window.removeEventListener("focus", onFocus);
      io?.disconnect();
    };
  }, [refreshIfChanged]);

  const people = useMemo(() => {
    const map = new Map();
    const get = (email) => {
      if (!map.has(email)) map.set(email, { email, last: null, db: null, env: null });
      return map.get(email);
    };
    users.forEach((u) => (get(u.email).last = u.last_sign_in_at));
    rows.forEach((r) => {
      if (r.source === "db") get(r.email).db = r;
      else get(r.email).env = r;
    });
    return [...map.values()]
      .map((p) => {
        const base = baselineOf(p);
        const draft = drafts[p.email];
        const cur = draft || base;
        return { ...p, base, cur, changed: !!draft && !same(draft, base) };
      })
      .sort((a, b) => a.email.localeCompare(b.email));
  }, [users, rows, drafts]);

  const visible = useMemo(() => {
    const q = search.trim().toLowerCase();
    return people.filter((p) => !q || p.email.includes(q));
  }, [people, search]);

  const changed = people.filter((p) => p.changed);
  const removals = changed.filter((p) => p.cur.access === "none" && p.db);
  const demotions = changed.filter((p) => p.base.access === "admin" && p.cur.access === "staff");
  useUnsavedChanges(changed.length > 0);

  const edit = (p, patch) =>
    setDrafts((d) => {
      const next = { ...p.cur, ...patch };
      const out = { ...d };
      if (same(next, p.base)) delete out[p.email];
      else out[p.email] = next;
      return out;
    });

  const changeAccess = (p, value) => edit(p, { access: value, permissions: value === "none" ? [] : p.cur.permissions });
  const togglePermission = (p, key, on) =>
    edit(p, { permissions: on ? [...new Set([...p.cur.permissions, key])] : p.cur.permissions.filter((k) => k !== key) });
  const undo = (email) => {
    setDrafts((d) => {
      const out = { ...d };
      delete out[email];
      return out;
    });
    setRowErrors((e) => {
      const out = { ...e };
      delete out[email];
      return out;
    });
  };
  const discard = () => {
    setDrafts({});
    setRowErrors({});
    setBarError("");
    setStale(false);
  };
  const reloadDiscarding = async () => {
    discard();
    await load();
  };
  // Stage adding an env-listed person to the database list (role from the env var they are in).
  const addEnvPerson = (p) => edit(p, { access: p.env.role, permissions: [] });

  const apply = async () => {
    setConfirmOpen(false);
    setSaving(true);
    setBarError("");
    // Send only the fields that changed, plus the baseline they were edited from (the server rejects a
    // row whose current value differs from it, so a stale card cannot overwrite someone else's edit).
    const changes = changed.map((p) => {
      const cur = norm(p.cur);
      const base = norm(p.base);
      const ch = {};
      if (cur.access !== base.access) ch.access = cur.access;
      if (JSON.stringify(cur.permissions) !== JSON.stringify(base.permissions)) ch.permissions = cur.permissions;
      if (cur.note !== base.note) ch.note = cur.note;
      return { email: p.email, changed: ch, base };
    });
    const res = await staffAdmin("applyChanges", { changes });
    setSaving(false);
    if (res.status === 403) return setForbidden(true);
    if (!Array.isArray(res.results)) {
      // The batch was refused or the answer was lost. Reload so the list shows what really is saved.
      setBarError(
        (res.status === 400 || res.status === 409 ? res.message : "") ||
          "Could not confirm the save. The list was reloaded: check which changes were kept."
      );
      return load();
    }
    const failed = {};
    res.results.forEach((r) => {
      if (!r.ok) failed[r.email] = r.error || "Could not save.";
    });
    setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([email]) => failed[email])));
    setRowErrors(failed);
    setStale(false);
    if (Array.isArray(res.rows) && !res.listError) setRows(res.rows);
    else await load(); // the writes happened but the fresh list did not come back
    const bad = Object.keys(failed).length;
    const ok = res.results.length - bad;
    if (bad) {
      setBarError(`${ok} saved, ${bad} could not be saved. The unsaved ones are highlighted below.`);
    } else showMessage("Staff access saved");
  };

  const save = () => {
    if (removals.length || demotions.length) setConfirmOpen(true);
    else apply();
  };

  if (forbidden) {
    return (
      <div className="bg-white border border-gray-200 rounded-xl p-4 text-sm text-gray-700">
        Only admins can manage staff access.
      </div>
    );
  }

  return (
    <div ref={rootRef}>
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-200 flex flex-wrap items-center gap-3 justify-between">
          <div>
            <h3 className="text-sm font-semibold text-gray-900">Staff access</h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Everyone with a login. Staff can use the app except the areas left unticked; admins can use everything and
              manage this list. Your edits are only saved when you click Save changes.
            </p>
          </div>
          <input
            className="input !p-1.5"
            placeholder="Search email"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        {stale && (
          <p className="px-4 py-2 text-xs bg-amber-50 text-amber-800 border-b border-amber-200">
            The list changed on the server. Save or discard your edits, or{" "}
            <button type="button" className="underline" onClick={reloadDiscarding}>
              reload (discarding your edits)
            </button>{" "}
            to see it.
          </p>
        )}
        {loading ? (
          <p className="p-4 text-sm text-gray-500">Loading...</p>
        ) : (
          <>
            {error && <p className="p-4 text-sm text-red-600">{error}</p>}
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead className="text-left text-xs text-gray-500 border-b border-gray-200">
                  <tr>
                    <th className="px-4 py-2">Email</th>
                    <th className="px-4 py-2">Access</th>
                    {PERMISSIONS.map((perm) => (
                      <th key={perm.key} className="px-4 py-2" title={perm.description}>
                        {perm.label}
                      </th>
                    ))}
                    <th className="px-4 py-2">Last sign-in</th>
                    <th className="px-4 py-2">Note</th>
                    <th className="px-4 py-2" />
                  </tr>
                </thead>
                <tbody>
                  {visible.map((p) => {
                    const readOnly = !p.db && !!p.env && !p.changed;
                    const level = readOnly ? p.env.role : p.cur.access;
                    const removed = p.changed && p.cur.access === "none" && !!p.db;
                    const err = rowErrors[p.email];
                    return (
                      <tr
                        key={p.email}
                        className={`border-b border-gray-100 last:border-0 ${
                          err ? "bg-red-50" : p.changed ? "bg-amber-50" : ""
                        }`}
                      >
                        <td className={`px-4 py-2 ${removed ? "line-through text-gray-400" : ""}`}>{p.email}</td>
                        <td className="px-4 py-2">
                          {readOnly ? (
                            <span className="inline-flex items-center gap-2 text-gray-500">
                              {p.env.role} (Netlify setting, read-only)
                              <button
                                type="button"
                                disabled={saving}
                                onClick={() => addEnvPerson(p)}
                                className="text-xs underline text-gray-700 hover:text-gray-900 disabled:opacity-50"
                              >
                                Add to list
                              </button>
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-2">
                              <select
                                className="input !p-1"
                                value={level}
                                disabled={saving}
                                onChange={(e) => changeAccess(p, e.target.value)}
                              >
                                <option value="none">No access</option>
                                <option value="staff">Staff</option>
                                <option value="admin">Admin</option>
                              </select>
                              {removed && <span className="text-xs text-red-600">will be removed</span>}
                              {p.env && <span className="text-xs text-gray-500">also in Netlify setting</span>}
                            </span>
                          )}
                          {err && <div className="text-xs text-red-600 mt-1">{err}</div>}
                        </td>
                        {PERMISSIONS.map((perm) => {
                          const checked = level === "admin" || p.cur.permissions.includes(perm.key);
                          const enabled = !readOnly && level === "staff" && !saving;
                          return (
                            <td key={perm.key} className="px-4 py-2">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={!enabled}
                                onChange={(e) => togglePermission(p, perm.key, e.target.checked)}
                                aria-label={`${perm.label} for ${p.email}`}
                              />
                            </td>
                          );
                        })}
                        <td className="px-4 py-2 text-gray-500">{fmtTime(p.last)}</td>
                        <td className="px-4 py-2 text-gray-600">
                          {readOnly || level === "none" ? (
                            p.cur.note
                          ) : (
                            <input
                              className="input !p-1"
                              value={p.cur.note}
                              maxLength={200}
                              disabled={saving}
                              onChange={(e) => edit(p, { note: e.target.value })}
                              aria-label={`Note for ${p.email}`}
                            />
                          )}
                        </td>
                        <td className="px-4 py-2 text-right">
                          {p.changed && (
                            <button
                              type="button"
                              disabled={saving}
                              onClick={() => undo(p.email)}
                              className="text-xs text-gray-600 underline hover:text-gray-900 disabled:opacity-50"
                            >
                              undo
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                  {visible.length === 0 && (
                    <tr>
                      <td colSpan={5 + PERMISSIONS.length} className="px-4 py-4 text-gray-500">
                        Nobody found.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
        <div className="sticky bottom-0 bg-white border-t border-gray-200 px-4 py-3 flex flex-wrap items-center justify-between gap-2">
          <span className={`text-[13px] ${barError ? "text-red-600" : "text-gray-600"}`}>
            {barError || (changed.length ? `${changed.length} unsaved change${changed.length === 1 ? "" : "s"}` : "No unsaved changes")}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={discard}
              disabled={saving || changed.length === 0}
              className="px-4 py-2 rounded-lg border border-gray-200 text-[13px] text-gray-700 hover:bg-gray-50 disabled:opacity-50"
            >
              Discard
            </button>
            <button
              type="button"
              onClick={save}
              disabled={saving || changed.length === 0}
              className="px-4 py-2 rounded-lg text-[13px] text-white bg-chabot-gold disabled:opacity-50"
            >
              {saving ? "Saving..." : "Save changes"}
            </button>
          </div>
        </div>
      </div>

      <ConfirmationModal
        isOpen={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        onConfirm={apply}
        title="Save staff access changes"
        message={[
          removals.length ? `Remove all access for: ${removals.map((p) => p.email).join(", ")}.` : "",
          demotions.length ? `Change from Admin to Staff: ${demotions.map((p) => p.email).join(", ")}.` : "",
          "Removed people lose access to the staff tools within a few seconds.",
        ]
          .filter(Boolean)
          .join(" ")}
      />
    </div>
  );
}
