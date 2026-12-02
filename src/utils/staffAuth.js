import { getSupabase } from "./supabaseClient";

// Same project and storage key as the app's other clients, so this reads the
// signed-in staff session. Sent to the staff-only Netlify functions.
export async function staffAuthHeaders() {
  const { data } = await getSupabase().auth.getSession();
  const t = data?.session?.access_token;
  return t ? { authorization: `Bearer ${t}` } : {};
}
