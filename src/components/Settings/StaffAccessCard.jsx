import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import ConfirmationModal from "../ConfirmationModal";
import { useMessage } from "../Messages/MessageContext";
import { staffAdmin } from "../../utils/staffAdminApi";

// Settings > Staff access. Who may use the staff-only server functions. Rows from the
// database are editable here; rows from the STAFF_ADMIN_EMAILS / STAFF_ALLOWED_EMAILS
// environment variables are shown read-only (change those in Netlify). Admin-only: the
// server answers 403 to anyone else.
export default function StaffAccessCard() {
  const { showMessage } = useMessage();
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ email: "", role: "staff", note: "" });
  const [removing, setRemoving] = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    const res = await staffAdmin("list");
    if (res.status === 403) setForbidden(true);
    else if (!res.ok) setError(res.message || "Could not load staff access.");
    else setRows(Array.isArray(res.rows) ? res.rows : []);
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const run = async (action, payload, okText) => {
    setBusy(true);
    const res = await staffAdmin(action, payload);
    setBusy(false);
    if (res.status === 403) {
      setForbidden(true);
      return false;
    }
    if (!res.ok) {
      showMessage(res.message || "That did not work.", { type: "error" });
      return false;
    }
    showMessage(okText);
    await load();
    return true;
  };

  const add = async (e) => {
    e.preventDefault();
    if (busy) return;
    if (await run("add", form, "Added")) setForm({ email: "", role: "staff", note: "" });
  };

  const confirmRemove = async () => {
    const email = removing;
    setRemoving(null);
    if (email) await run("remove", { email }, "Removed");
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
      <div className="bg-white border border-gray-200 rounded-xl mb-4 overflow-hidden">
        <div className="px-4 py-3 border-b border-gray-200">
          <h3 className="text-sm font-semibold text-gray-900">Add a person</h3>
          <p className="text-xs text-gray-500 mt-0.5">
            They must also have a Supabase login. Staff can use the staff tools; admins can also change this list.
          </p>
        </div>
        <form onSubmit={add} className="p-4 flex flex-wrap gap-3 items-end">
          <label className="text-sm">
            <span className="block text-xs text-gray-600 mb-1">Email</span>
            <input
              className="input !p-1.5"
              type="email"
              value={form.email}
              onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
              required
              maxLength={254}
            />
          </label>
          <label className="text-sm">
            <span className="block text-xs text-gray-600 mb-1">Role</span>
            <select className="input !p-1.5" value={form.role} onChange={(e) => setForm((f) => ({ ...f, role: e.target.value }))}>
              <option value="staff">staff</option>
              <option value="admin">admin</option>
            </select>
          </label>
          <label className="text-sm">
            <span className="block text-xs text-gray-600 mb-1">Note (optional)</span>
            <input
              className="input !p-1.5"
              value={form.note}
              onChange={(e) => setForm((f) => ({ ...f, note: e.target.value }))}
              maxLength={200}
            />
          </label>
          <button disabled={busy} className="flex items-center px-3 py-2 text-sm text-white rounded-lg bg-chabot-gold disabled:opacity-50">
            <Plus className="w-4 h-4 mr-1" />
            Add
          </button>
        </form>
      </div>

      <div className="bg-white border border-gray-200 rounded-xl overflow-hidden">
        {loading ? (
          <p className="p-4 text-sm text-gray-500">Loading...</p>
        ) : error ? (
          <p className="p-4 text-sm text-red-600">{error}</p>
        ) : (
          <table className="w-full text-sm">
            <thead className="text-left text-xs text-gray-500 border-b border-gray-200">
              <tr>
                <th className="px-4 py-2">Email</th>
                <th className="px-4 py-2">Role</th>
                <th className="px-4 py-2">Note</th>
                <th className="px-4 py-2">Source</th>
                <th className="px-4 py-2" />
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={`${r.source}:${r.email}`} className="border-b border-gray-100 last:border-0">
                  <td className="px-4 py-2">{r.email}</td>
                  <td className="px-4 py-2">
                    {r.source === "db" ? (
                      <select
                        className="input !p-1"
                        value={r.role}
                        disabled={busy}
                        onChange={(e) => run("setRole", { email: r.email, role: e.target.value }, "Role changed")}
                      >
                        <option value="staff">staff</option>
                        <option value="admin">admin</option>
                      </select>
                    ) : (
                      r.role
                    )}
                  </td>
                  <td className="px-4 py-2 text-gray-600">{r.note || ""}</td>
                  <td className="px-4 py-2 text-gray-500">{r.source === "env" ? "Netlify setting (read-only)" : "Settings"}</td>
                  <td className="px-4 py-2 text-right">
                    {r.source === "db" && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setRemoving(r.email)}
                        className="p-1 text-gray-400 hover:text-red-600 disabled:opacity-50"
                        aria-label={`Remove ${r.email}`}
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={5} className="px-4 py-4 text-gray-500">
                    Nobody yet.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      <ConfirmationModal
        isOpen={!!removing}
        onClose={() => setRemoving(null)}
        onConfirm={confirmRemove}
        title="Remove staff access"
        message={`Remove ${removing || ""}? They will lose access to the staff tools within about 30 seconds.`}
      />
    </div>
  );
}
