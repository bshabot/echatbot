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
// loading, on error, and after sign-out. A failed load is retried with backoff,
// and access is refetched when the tab regains focus (at most once a minute) so
// an admin's change shows up without a reload.

const EMPTY = { userId: null, isReady: false, role: null, permissions: [], failed: false, attempt: 0 };
const REFRESH_MS = 60000;
const RETRY_BASE_MS = 3000;
const RETRY_MAX_MS = 60000;

let requestedFor = null; // user id the cache belongs to
let inFlight = false;
let lastFetchAt = 0;
let failures = 0;

const useAccessStore = create(() => ({ ...EMPTY }));

async function loadAccess(supabase, userId) {
  if (inFlight) return;
  inFlight = true;
  lastFetchAt = Date.now();
  try {
    const { data, error } = await supabase.rpc("my_access");
    if (requestedFor !== userId) return; // user changed meanwhile
    if (error) throw error;
    failures = 0;
    useAccessStore.setState({
      userId,
      isReady: true,
      failed: false,
      role: data?.role ?? null,
      permissions: Array.isArray(data?.permissions) ? data.permissions : [],
    });
  } catch (e) {
    console.warn("[permissions] my_access failed:", e?.message || e);
    failures += 1;
    if (requestedFor === userId) {
      const prev = useAccessStore.getState();
      // First load: closed (no access). A later refresh failing keeps the last good answer.
      if (prev.userId === userId && prev.isReady && !prev.failed) return;
      useAccessStore.setState({ userId, isReady: true, failed: true, attempt: failures, role: null, permissions: [] });
    }
  } finally {
    inFlight = false;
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
        failures = 0;
        useAccessStore.setState({ ...EMPTY });
      }
      return;
    }
    if (requestedFor === userId) return; // already loaded / loading
    requestedFor = userId;
    failures = 0;
    useAccessStore.setState({ ...EMPTY });
    loadAccess(supabase, userId);
  }, [supabase, userId]);

  // A failed load retries with exponential backoff (3s, 6s, ... capped at 60s).
  const failed = store.userId === userId && store.failed;
  useEffect(() => {
    if (!supabase || !userId || !failed) return;
    const delay = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
    const t = setTimeout(() => {
      if (requestedFor === userId) loadAccess(supabase, userId);
    }, delay);
    return () => clearTimeout(t);
  }, [supabase, userId, failed, store.attempt]);

  // Refetch on return to the tab, at most once per REFRESH_MS (shared by all hook users).
  useEffect(() => {
    if (!supabase || !userId) return;
    const refresh = () => {
      if (document.visibilityState === "hidden") return;
      if (requestedFor !== userId || Date.now() - lastFetchAt < REFRESH_MS) return;
      loadAccess(supabase, userId);
    };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("focus", refresh);
    };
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
