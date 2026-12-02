import { useCallback, useEffect, useMemo, useState } from "react";
import ConfirmationModal from "../ConfirmationModal";
import { useMessage } from "../Messages/MessageContext";
import { staffAdmin } from "../../utils/staffAdminApi";
import { PERMISSIONS } from "../../utils/permissions";

// Settings > Staff access. Every Supabase user in one table: pick their access level and, for
// staff, which areas they may use. Changes save immediately. Rows from the STAFF_ADMIN_EMAILS /
// STAFF_ALLOWED_EMAILS environment variables are read-only (change those in Netlify); env-allowed
// people have no permissions, so they get no Signet AP. Admin-only: the server answers 403 otherwise.
const fmtTime = (ts) => {
  if (!ts) return "never";
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return String(ts);
  }
};

export default function StaffAccessCard() {
  const { showMessage } = useMessage();
  const [users, setUsers] = useState([]);
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [forbidden, setForbidden] = useState(false);
  const [saving, setSaving] = useState(null); // email being saved
  const [search, setSearch] = useState("");
  const [removing, setRemoving] = useState(null);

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
    const q = search.trim().toLowerCase();
    return [...map.values()]
      .filter((p) => !q || p.email.includes(q))
      .sort((a, b) => a.email.localeCompare(b.email));
  }, [users, rows, search]);

  const run = async (email, action, payload, okText) => {
    setSaving(email);
    const res = await staffAdmin(action, { email, ...payload });
    if (res.status === 403) {
      setSaving(null);
      return setForbidden(true);
    }
    if (!res.ok) showMessage(res.message || "That did not save.", { type: "error" });
    else showMessage(okText);
    await load();
    setSaving(null);
  };

  const changeAccess = (p, value) => {
    if (value === "none") return setRemoving(p.email);
    if (!p.db) return run(p.email, "add", { role: value, permissions: [] }, "Saved");
    return run(p.email, "setRole", { role: value }, "Saved");
  };

  const togglePermission = (p, key, on) => {
    const cur = p.db?.permissions || [];
    const next = on ? [...new Set([...cur, key])] : cur.filter((k) => k !== key);
    return run(p.email, "setPermissions", { permissions: next }, "Saved");
  };

  const confirmRemove = async () => {
    const email = removing;
    setRemoving(null);
    if (email) await run(email, "remove", {}, "Access removed");
  };

  if (forbidden) {
    return (
      <div className="bg-white border border-gray-200 rounded-xl p-4 text-sm text-gray-700">
        Only admins can manage staff access.
      </div>
    );
  }

  return (
    <div>
      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-200 flex flex-wrap items-center gap-3 justify-between">
          <div>
            <h3 className="text-sm font-semibold text-gray-900">Staff access</h3>
            <p className="text-xs text-gray-500 mt-0.5">
              Everyone with a login. Staff can use the app except the areas left unticked; admins can use everything and
              manage this list. Changes save as soon as you make them.
            </p>
          </div>
          <input
            className="input !p-1.5"
            placeholder="Search email"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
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
                  </tr>
                </thead>
                <tbody>
                  {people.map((p) => {
                    const busy = saving === p.email;
                    const level = p.db ? p.db.role : p.env ? p.env.role : "none";
                    const readOnly = !p.db && !!p.env;
                    return (
                      <tr key={p.email} className="border-b border-gray-100 last:border-0">
                        <td className="px-4 py-2">{p.email}</td>
                        <td className="px-4 py-2">
                          {readOnly ? (
                            <span className="text-gray-500">{p.env.role} (Netlify setting, read-only)</span>
                          ) : (
                            <span className="inline-flex items-center gap-2">
                              <select
                                className="input !p-1"
                                value={level}
                                disabled={saving !== null}
                                onChange={(e) => changeAccess(p, e.target.value)}
                              >
                                <option value="none">No access</option>
                                <option value="staff">Staff</option>
                                <option value="admin">Admin</option>
                              </select>
                              {busy && <span className="text-xs text-gray-500">Saving...</span>}
                              {p.env && <span className="text-xs text-gray-500">also in Netlify setting</span>}
                            </span>
                          )}
                        </td>
                        {PERMISSIONS.map((perm) => {
                          const checked = level === "admin" || !!p.db?.permissions?.includes(perm.key);
                          const enabled = level === "staff" && !!p.db && saving === null;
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
                        <td className="px-4 py-2 text-gray-600">{p.db?.note || ""}</td>
                      </tr>
                    );
                  })}
                  {people.length === 0 && (
                    <tr>
                      <td colSpan={4 + PERMISSIONS.length} className="px-4 py-4 text-gray-500">
                        Nobody found.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>

      <ConfirmationModal
        isOpen={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={confirmRemove}
        title="Remove staff access"
        message={`Remove all access for ${removing || ""}? They will lose access to the staff tools within about 30 seconds.`}
      />
    </div>
  );
}
