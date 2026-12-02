import { staffAuthHeaders } from "./staffAuth";

// Client for netlify/functions/staff-admin.mjs (Settings > Staff access). Admin-only on the server.
const ENDPOINT = "/.netlify/functions/staff-admin";

export async function staffAdmin(action, payload = {}) {
  const auth = await staffAuthHeaders();
  if (!auth.authorization) return { ok: false, status: 401, message: "You are signed out." };
  try {
    const res = await fetch(ENDPOINT, {
      method: "POST",
      cache: "no-store",
      headers: { "content-type": "application/json", "x-vendor-portal": "1", ...auth },
      body: JSON.stringify({ action, ...payload }),
    });
    const data = await res.json().catch(() => ({}));
    return { ...data, status: res.status, ok: res.ok && data.ok !== false };
  } catch {
    return { ok: false, status: 0, message: "Could not reach the server." };
  }
}
