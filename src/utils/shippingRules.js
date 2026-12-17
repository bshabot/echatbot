// Turns a pasted Signet holiday shipping email into dated service rules.
// Matches lines like "Thursday, December 17th – Monday, December 21st: Ship all packages via UPS 2nd Day Air."
// under the "...Schedule for US" heading. US only; other countries are skipped. Always reviewed before saving.

export const SERVICES = {
  US: { "02": "2nd Day Air", "13": "Next Day Air Saver", "01": "Next Day Air" },
};
const NAME_TO_CODE = [
  [/next day air saver/i, "13"], [/next day air/i, "01"], [/2nd day air/i, "02"],
];
const MONTHS = ["january","february","march","april","may","june","july","august","september","october","november","december"];
const DATE_RE = /(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:st|nd|rd|th)?/gi;

function code(text) {
  for (const [re, c] of NAME_TO_CODE) if (re.test(text)) return c;
  return null;
}
function iso(year, monthName, day) {
  const m = MONTHS.indexOf(monthName.toLowerCase()) + 1;
  return `${year}-${String(m).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function parseShippingEmail(text, year = new Date().getFullYear()) {
  const rules = [];
  const cutoffs = {};
  let country = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/schedule for (the )?(us|usa|united states)\b/i.test(line)) { country = "US"; continue; }
    if (/schedule for /i.test(line)) { country = null; continue; } // any other country (Canada etc.) is ignored
    // "Last day to ship" section: "US: Wednesday, December 23rd"
    const cm = line.match(/^\W*(US|Canada)\s*:\s*.*?(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})/i);
    if (cm && !/ship (all )?packages/i.test(line)) { if (cm[1].toUpperCase() === "US") cutoffs.US = iso(year, cm[2], cm[3]); continue; }
    if (!country || !/ship (all )?packages/i.test(line)) continue;
    const dates = [...line.matchAll(DATE_RE)];
    if (!dates.length) continue;
    const start = iso(year, dates[0][1], dates[0][2]);
    const end = dates[1] ? iso(year, dates[1][1], dates[1][2]) : start;
    const [main, ...rest] = line.split(/if .*? (?:is )?not available/i);
    const service = code(main.slice(main.search(/via|ship/i)));
    const fb = rest.length ? code(rest.join(" ")) : null;
    if (service) rules.push({ country, start_date: start, end_date: end, service, fallback_service: fb && fb !== service ? fb : null });
  }
  return { rules, cutoffs };
}
