import { useEffect, useCallback } from "react";
import { create } from "zustand";
import { useSupabase } from "../components/SupaBaseProvider";

// Per-user access, from supabase.rpc('my_access') ->
//   { role: 'admin' | 'staff' | null, permissions: ['signet_ap', ...] }
// Admin implies every permission.
//
// UX ONLY. This hides nav entries and swaps a page for a friendly message; it
// is NOT enforcement. The database RLS (public.has_permission) is the real
// gate, so a user who bypasses the UI still can't read or write the data.
//
// One rpc per signed-in user, cached in this module-level store and shared by
// every component that calls the hook. Fails closed: can() is false while
// loading, on error, and after sign-out.

const EMPTY = { userId: null, isReady: false, role: null, permissions: [] };
let requestedFor = null; // user id an rpc is already in flight / done for

const useAccessStore = create(() => ({ ...EMPTY }));

async function loadAccess(supabase, userId) {
  try {
    const { data, error } = await supabase.rpc("my_access");
    if (requestedFor !== userId) return; // user changed meanwhile
    if (error) throw error;
    useAccessStore.setState({
      userId,
      isReady: true,
      role: data?.role ?? null,
      permissions: Array.isArray(data?.permissions) ? data.permissions : [],
    });
  } catch (e) {
    console.warn("[permissions] my_access failed (failing closed):", e?.message || e);
    if (requestedFor === userId)
      useAccessStore.setState({ userId, isReady: true, role: null, permissions: [] });
  }
}

export default function usePermissions() {
  const { supabase, session } = useSupabase();
  const userId = session?.user?.id ?? null;
  const store = useAccessStore();

  useEffect(() => {
    if (!supabase) return;
    if (!userId) {
      // signed out: drop the cache so the next user starts clean
      if (requestedFor !== null) {
        requestedFor = null;
        useAccessStore.setState({ ...EMPTY });
      }
      return;
    }
    if (requestedFor === userId) return; // already loaded / loading
    requestedFor = userId;
    useAccessStore.setState({ ...EMPTY });
    loadAccess(supabase, userId);
  }, [supabase, userId]);

  // Ignore a cache that belongs to a different user (render before the effect runs).
  const current = store.userId === userId && userId != null;
  const isReady = current && store.isReady;
  const role = current ? store.role : null;
  const permissions = current ? store.permissions : EMPTY.permissions;

  const can = useCallback(
    (key) => isReady && (role === "admin" || permissions.includes(key)),
    [isReady, role, permissions]
  );

  return { isReady, role, permissions, can };
}
