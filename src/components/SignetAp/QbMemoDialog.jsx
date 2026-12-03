// Edit the memo of a credit memo that is already in QuickBooks. Memo and description are the same text.
// Opening and typing only runs the connector's DRY RUN; nothing changes until "Update in QuickBooks".
import { useEffect, useRef, useState } from "react";
import { memoEditError, memoEditPlan, memoPrefillForEdit } from "../../utils/signetQbPost";
import { btnOutline, btnPrimary } from "./ui";

export default function QbMemoDialog({ d, enabled, onClose, onLoad, onPreview, onUpdate }) {
  const [cur, setCur] = useState(null); // { txnId, memo } from QuickBooks
  const [text, setText] = useState(() => memoPrefillForEdit(d.note, d.reference)); // the row's memo box text, with "Signet ref <ref>" added if missing
  const [loadErr, setLoadErr] = useState("");
  const [check, setCheck] = useState(null); // { key, state: checking|ok|error, message, xml, seq }
  const [result, setResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const alive = useRef(true), timer = useRef(null), asked = useRef("");
  useEffect(() => () => { alive.current = false; clearTimeout(timer.current); }, []);

  useEffect(() => {
    if (!enabled) return;
    (async () => {
      try {
        const c = await onLoad(d);
        if (!alive.current) return;
        if (!c || !c.txnId) { setLoadErr(`Couldn't find credit memo ${d.qb_cm_ref} in QuickBooks.`); return; }
        setCur(c);
      } catch (e) {
        if (alive.current) setLoadErr(`Couldn't read the credit memo from QuickBooks: ${e.message}`);
      }
    })();
  }, [d, enabled, onLoad]);

  const plan = memoEditPlan(cur?.memo, text, d.reference);
  const key = `${cur?.txnId}|${plan.memo}`;
  useEffect(() => {
    if (!cur || !plan.ok || !plan.changed || result?.ok) { setCheck(null); asked.current = ""; return; }
    if (asked.current === key) return;
    asked.current = key;
    setCheck({ key, state: "checking" });
    clearTimeout(timer.current);
    timer.current = setTimeout(async () => {
      let next;
      try {
        const res = await onPreview(cur.txnId, plan.memo);
        next = res?.skipped ? { key, state: "error", message: "QuickBooks integration is off in Settings." }
          : res?.valid ? { key, state: "ok", xml: res.request_xml, seq: res.current?.edit_sequence, currentMemo: res.current?.memo, lines: res.current?.lines || [] }
            : { key, state: "error", message: (res?.errors || []).join("; ") || "QuickBooks rejected the preview." };
      } catch (e) {
        next = { key, state: "error", message: memoEditError(e).message };
      }
      if (alive.current && asked.current === key) setCheck(next);
    }, 450);
  }, [cur, plan.ok, plan.changed, plan.memo, key, onPreview, result]);

  const ready = enabled && plan.ok && plan.changed && check?.state === "ok" && check.key === key && !busy && !result?.ok && !result?.unknown;
  const confirm = async () => {
    setBusy(true);
    const r = await onUpdate(d, cur.txnId, plan.memo, check.seq);
    if (!alive.current) return;
    setResult(r.ok || r.unknown ? r : { ok: false, message: memoEditError(r.error).message });
    setBusy(false);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label="Edit memo in QuickBooks">
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col rounded-xl bg-white shadow-xl">
        <div className="border-b border-gray-200 px-6 py-4">
          <div className="text-lg font-semibold">Edit memo in QuickBooks: {d.qb_cm_ref}</div>
          <div className="text-sm text-gray-600">Memo and description will both be set to this text. Amounts and items are not touched. Nothing changes until you click Update in QuickBooks.</div>
          {!enabled && <div className="mt-2 rounded bg-amber-50 px-3 py-2 text-sm text-amber-800">The QuickBooks integration is off in Settings.</div>}
        </div>
        <div className="flex flex-col gap-3 overflow-y-auto px-6 py-4 text-sm">
          {loadErr && <div className="rounded bg-red-50 px-3 py-2 text-red-700">{loadErr}</div>}
          {!cur && !loadErr && enabled && <div className="text-gray-600">Reading the credit memo from QuickBooks...</div>}
          {cur && (
            <>
              <div className="text-xs text-gray-600">Currently in QuickBooks: {cur.memo || "(empty)"}</div>
              <label><span className="mb-1 block text-xs text-gray-600">Text for the memo and description</span>
                <textarea value={text} onChange={(e) => setText(e.target.value)} disabled={busy || !!result?.ok} rows={3} aria-label="New memo" className="w-full rounded border border-gray-300 px-3 py-2 text-sm" />
              </label>
              <div className="text-xs text-gray-600">The Signet ref is added automatically so we always have a reference.</div>
              {plan.errors.length > 0 && <ul className="list-disc pl-5 text-red-700">{plan.errors.map((m) => <li key={m}>{m}</li>)}</ul>}
              {plan.ok && plan.changed && (
                <pre className="whitespace-pre-wrap rounded bg-gray-50 p-3">{`Credit memo ${d.qb_cm_ref}\nMemo: ${plan.memo}\nDescription: ${plan.description}`}</pre>
              )}
              {plan.ok && !plan.changed && <div className="text-gray-600">QuickBooks already has exactly this text.</div>}
              {check?.state === "checking" && !result && <div className="text-gray-600">Checking with QuickBooks (dry run)...</div>}
              {check?.state === "ok" && !result && <div className="text-emerald-700">Dry run OK. Ready to update.</div>}
              {check?.state === "error" && !result && <div className="rounded bg-red-50 px-3 py-2 text-red-700">{check.message}</div>}
              {check?.state === "ok" && !result && <details className="text-xs text-gray-600"><summary className="cursor-pointer">Exact qbXML request (dry run)</summary><pre className="mt-1 whitespace-pre-wrap break-all">{check.xml}</pre></details>}
              {result?.ok && <div className="rounded bg-emerald-50 px-3 py-2 font-medium text-emerald-800">Memo updated in QuickBooks.{result.saveError ? <span className="mt-1 block font-normal text-red-700">{`QuickBooks has the new memo, but saving it here failed: ${result.saveError}.`}</span> : null}</div>}
              {result?.unknown && <div className="rounded bg-amber-50 px-3 py-2 text-amber-800">{result.message}</div>}
              {result && !result.ok && !result.unknown && <div className="rounded bg-red-50 px-3 py-2 text-red-700">{result.message}</div>}
            </>
          )}
        </div>
        <div className="flex justify-end gap-3 border-t border-gray-200 px-6 py-4">
          <button onClick={onClose} disabled={busy} className={btnOutline}>{result?.ok ? "Close" : "Cancel"}</button>
          {!result?.ok && <button onClick={confirm} disabled={!ready} className={`${btnPrimary} disabled:cursor-not-allowed disabled:opacity-40`}>{busy ? "Updating..." : "Update in QuickBooks"}</button>}
        </div>
      </div>
    </div>
  );
}
