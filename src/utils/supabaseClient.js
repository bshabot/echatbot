// One shared, lazily created Supabase client for the staff app.
// Nothing is read or thrown at import time: a missing env var only errors the
// first time the client is actually used.
import { createClient } from '@supabase/supabase-js';

let _client = null;

export function getSupabase() {
  if (_client) return _client;
  const url = import.meta.env.VITE_SUPABASE_URL;
  const key = import.meta.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !key) {
    throw new Error(
      'Supabase URL or anon key is missing. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.'
    );
  }
  _client = createClient(url, key);
  return _client;
}

// Convenience proxy so modules can write `supabase.from(...)`; the real client
// is created on first property access.
export const supabase = new Proxy(
  {},
  {
    get(_t, prop) {
      const c = getSupabase();
      const v = c[prop];
      return typeof v === 'function' ? v.bind(c) : v;
    },
  }
);
