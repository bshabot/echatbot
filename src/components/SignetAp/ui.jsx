// Small shared pieces for the Signet AP page (styled to Brian's mockups: flat grid rows, 44px controls).
import { Search } from "lucide-react";
import { fmtMoney } from "../../utils/signetApView";

export const money = fmtMoney;
export const POST_TIP = "Posting to QuickBooks comes next";

const TONES = {
  gray: "bg-gray-100 text-gray-600 border-gray-300",
  green: "bg-emerald-100 text-emerald-700 border-emerald-300",
  red: "bg-red-100 text-red-700 border-red-300",
  amber: "bg-amber-100 text-amber-700 border-amber-300",
  yellow: "bg-yellow-100 text-yellow-800 border-yellow-300",
  blue: "bg-blue-100 text-blue-700 border-blue-300",
  sky: "bg-sky-100 text-sky-700 border-sky-300",
};

export function Chip({ tone = "gray", title, children }) {
  return <span title={title} className={`whitespace-nowrap rounded-full border px-2 py-0.5 text-xs ${TONES[tone] || TONES.gray}`}>{children}</span>;
}

const BTN = "min-h-[32px] rounded-lg border px-3 text-sm font-medium shadow-sm";
export const btnPrimary = `${BTN} border-chabot-gold bg-chabot-gold text-white hover:bg-[#b39260]`;
export const btnDanger = `${BTN} border-red-600 bg-white text-red-700 hover:bg-red-50`;
export const btnOutline = `${BTN} border-gray-300 bg-white text-gray-900 hover:bg-gray-50 disabled:opacity-40`;
export const cardCls = "rounded-lg border border-gray-200 bg-white px-5 py-4 shadow-sm";
export const rowCls = "border-b border-gray-100";
export const headCls = "pb-2.5 text-xs text-gray-600 border-b border-gray-200";

/** Sub-tab buttons: active = solid dark, others outline. */
export function SubTabs({ value, onChange, items }) {
  return (
    <div className="flex items-center gap-1">
      {items.map((t) => (
        <button key={t.id} onClick={() => onChange(t.id)} className={`rounded-full px-2.5 py-1 text-xs ${value === t.id ? "bg-gray-900 text-white" : "bg-gray-100 text-gray-600 hover:bg-gray-200"}`}>
          {t.label}{t.count != null ? ` · ${t.count}` : ""}
        </button>
      ))}
    </div>
  );
}

/** Search box with a clear button. */
export function SearchBox({ value, onChange, label, placeholder }) {
  return (
    <div className="relative">
      <Search className="absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
      <input value={value} onChange={(e) => onChange(e.target.value)} aria-label={label} placeholder={placeholder} className="min-h-[32px] w-96 rounded-lg border border-gray-300 pl-8 pr-9 text-sm shadow-sm focus:border-chabot-gold focus:outline-none" />
      {value && <button onClick={() => onChange("")} aria-label="Clear search" className="absolute right-2 top-1/2 -translate-y-1/2 px-1.5 text-lg leading-none text-gray-600 hover:text-gray-900">&times;</button>}
    </div>
  );
}

/** Every space-separated word of q must appear in the haystack parts (case-insensitive; "$" ignored). Empty query matches. */
export function textMatches(parts, q) {
  const words = String(q || "").toLowerCase().replace(/\$/g, "").split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = parts.flat().filter((x) => x != null && x !== "").map((x) => (typeof x === "number" ? [String(x), x.toFixed(2), x.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })].join(" ") : String(x))).join(" ").toLowerCase();
  return words.every((w) => hay.includes(w));
}

/** Memo input. Saves on blur; key={value} re-seeds it after a save. */
export function MemoBox({ value, onSave, placeholder = "What is this?" }) {
  return (
    <input
      key={value} type="text" aria-label="Memo" defaultValue={value} placeholder={placeholder}
      onClick={(e) => e.stopPropagation()}
      onBlur={(e) => e.target.value !== value && onSave(e.target.value)}
      className="min-h-[32px] w-full rounded-lg border border-gray-300 px-3 text-sm text-gray-900 focus:border-chabot-gold focus:outline-none"
    />
  );
}

/** A posting button that is intentionally switched off in this build. */
export function PostButton({ children, className = "px-3.5" }) {
  return (
    <span title={POST_TIP} className="inline-block">
      <button disabled className={`min-h-[32px] cursor-not-allowed rounded-lg border border-chabot-gold bg-chabot-gold text-sm font-semibold text-white opacity-40 ${className}`}>{children}</button>
    </span>
  );
}

export const TH = "px-2 py-1";
export const THEAD = "sticky top-0 z-10 bg-gray-50 shadow-[0_1px_0_0_#e5e7eb] text-left text-xs uppercase text-gray-500";
