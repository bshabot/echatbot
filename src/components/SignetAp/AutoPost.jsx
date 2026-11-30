// Auto-post controls for the Signet page: the on/off bar, the "Post / Skip this time" question, and the result summary.
// The switches are saved per browser (usePersistedState). Nothing here talks to QuickBooks; useSignetAp does.
import { AUTO_CAP, moneyText } from "../../utils/signetQbPost";
import { btnOutline, btnPrimary } from "./ui";

const box = "rounded-[10px] border px-4 py-3 text-sm";

export function AutoPostBar({ ap, qbEnabled }) {
  const off = !qbEnabled;
  return (
    <div className={`flex flex-wrap items-center gap-x-5 gap-y-1 ${box} border-[#e5e7eb] bg-[#f9fafb]`}>
      <span className={`rounded border px-1.5 py-0.5 text-xs font-semibold ${ap.on && !off ? "border-emerald-300 bg-emerald-100 text-emerald-700" : "border-gray-300 bg-gray-100 text-gray-600"}`}>
        Auto-post: {ap.on && !off ? "ON" : "OFF"}
      </span>
      <label className="flex min-h-[44px] items-center gap-2" title={off ? "Turn on the QuickBooks integration in Settings first" : ""}>
        <input type="checkbox" checked={ap.on} disabled={off} onChange={(e) => ap.setOn(e.target.checked)} />
        Auto-post chargebacks to QB after upload
      </label>
      {ap.on && (
        <label className="flex min-h-[44px] items-center gap-2">
          <input type="checkbox" checked={ap.askFirst} onChange={(e) => ap.setAskFirst(e.target.checked)} />
          Ask me before posting
        </label>
      )}
      {ap.on && !off && <button onClick={ap.runNow} disabled={ap.busy} className="min-h-[44px] text-[13px] text-[#1d4ed8] underline disabled:opacity-50">{ap.busy ? "Posting…" : "Post eligible now"}</button>}
      <span className="text-xs text-[#4b5563]">CB numbers that fit and LP late charges only (max {AUTO_CAP} per run). Everything else stays here for review.</span>
    </div>
  );
}

export function AutoPostConfirm({ ap }) {
  const p = ap.prompt?.plan;
  if (!p) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Post chargebacks to QuickBooks">
      <div className="w-full max-w-lg rounded-xl bg-white p-6 shadow-xl">
        <div className="text-lg font-semibold">Will post {p.toPost.length} credit memo{p.toPost.length === 1 ? "" : "s"} totalling {moneyText(p.total)} to QuickBooks</div>
        <div className="mt-2 text-sm text-[#4b5563]">
          {p.toPost.slice(0, 8).map((x) => x.number).join(", ")}{p.toPost.length > 8 ? `, and ${p.toPost.length - 8} more` : ""}.
          {p.waiting > 0 ? ` ${p.waiting} more are waiting (limit ${AUTO_CAP} per run); run again afterwards.` : ""}
          {p.skipped.length > 0 ? ` ${p.skipped.length} will not be posted and stay for review.` : ""}
        </div>
        <div className="mt-5 flex justify-end gap-3">
          <button onClick={ap.skip} className={btnOutline}>Skip this time</button>
          <button onClick={ap.confirm} className={btnPrimary}>Post</button>
        </div>
      </div>
    </div>
  );
}

export function AutoPostSummary({ ap }) {
  const r = ap.result;
  if (!r) return null;
  const need = r.skipped.reduce((a, g) => a + g.count, 0) + r.skippedLater.length + (r.stopped ? 1 : 0) + r.notAttempted;
  const tone = r.stopped ? "border-red-300 bg-red-50" : need ? "border-amber-300 bg-amber-50" : "border-emerald-300 bg-emerald-50";
  return (
    <div className={`${box} ${tone}`}>
      <div className="flex items-start justify-between gap-4">
        <div className="font-semibold">{r.empty ? "Nothing to auto-post right now." : `Posted ${r.posted.length} to QuickBooks, ${need} need a look.`}</div>
        <button onClick={ap.dismiss} className="text-xs underline">Dismiss</button>
      </div>
      {r.posted.length > 0 && <div className="mt-1">Added to QB: {r.posted.slice(0, 12).map((x) => x.number).join(", ")}{r.posted.length > 12 ? `, and ${r.posted.length - 12} more` : ""}.</div>}
      {r.posted.filter((x) => x.saveError).map((x) => <div key={x.number} className="mt-1 text-red-700">{x.number} is in QuickBooks but saving it here failed ({x.saveError}). Do not create it again.</div>)}
      {r.stopped && (
        <div className="mt-1 font-medium text-red-700">
          Stopped at {r.stopped.reference} ({r.stopped.number}): {r.stopped.message}
          {r.stopped.unknown ? " Check QuickBooks for that number before running again." : ""} {r.notAttempted} more not attempted.
        </div>
      )}
      {r.skippedLater.map((x) => <div key={x.reference} className="mt-1">{x.reference}: {x.reason}</div>)}
      {r.skipped.length > 0 && (
        <ul className="mt-1 list-disc pl-5">
          {r.skipped.map((g) => <li key={g.reason}>{g.count} not auto-posted: {g.reason} ({g.examples.join(", ")}{g.count > g.examples.length ? ", …" : ""})</li>)}
        </ul>
      )}
      {r.waiting > 0 && <div className="mt-1">{r.waiting} more waiting (limit {AUTO_CAP} per run). Run again to post them.</div>}
    </div>
  );
}
