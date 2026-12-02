// PostgREST caps a response (default 1000 rows) no matter the .limit(), so
// page through with .range() instead of trusting one call.
//
// `build` must return a FRESH query each call (the builder is single-use) and
// should include a stable .order() so pages don't overlap or skip rows:
//   const rows = await fetchAll(() =>
//     supabase.from("samples").select("id, styleNumber").order("id"));
export async function fetchAll(build, pageSize = 1000) {
  const out = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await build().range(from, from + pageSize - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return out;
}
