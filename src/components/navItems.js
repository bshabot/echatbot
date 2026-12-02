import {
  Settings,
  Calculator,
  Lightbulb,
  Hammer,
  ReceiptText,
  Pen,
  TrendingUp,
  ClipboardList,
  Coins,
  Truck,
  Tag,
  Link2,
  Images,
  PackageSearch,
  Inbox,
  Scale,
  Package,
} from "lucide-react";

// Single source of truth for navigation: the sidebar and the Ctrl+K palette
// both read this, so a new page is added in one place.
// `requires` (optional): a permission key from utils/permissions.js; entries
// are hidden when the user lacks it (use visibleNavSections).
export const NAV_SECTIONS = [
  {
    name: "Develop",
    items: [
      { icon: Lightbulb, label: "Ideas", to: "/ideas", keywords: ["trend", "board"] },
      { icon: Pen, label: "Design", to: "/designs", keywords: ["cad", "designs"] },
      { icon: Hammer, label: "Samples", to: "/samples", keywords: ["styles", "items", "sku"] },
      { icon: Images, label: "Images", to: "/images", keywords: ["photos", "pictures", "tags", "search", "archive"] },
    ],
  },
  {
    name: "Sell",
    items: [
      { icon: ReceiptText, label: "Quotes", to: "/quotes", keywords: ["quote", "buyer"] },
      { icon: TrendingUp, label: "Running Lines", to: "/running-lines", keywords: ["banter", "catalog", "ssp"] },
      { icon: ClipboardList, label: "Sales Orders", to: "/purchase-orders", keywords: ["po", "purchase orders", "signet", "rebill"] },
    ],
  },
  {
    name: "Operations",
    items: [
      { icon: Calculator, label: "Factory Costs", to: "/factory-costs", keywords: ["cost", "pricing", "vendor"] },
      { icon: Coins, label: "Metals", to: "/prices", keywords: ["gold", "silver", "lock", "price"] },
      { icon: Tag, label: "Labels", to: "/labels", keywords: ["tags", "print"] },
      { icon: Link2, label: "Backs & Chains", to: "/components", keywords: ["components", "findings", "backs", "chains"] },
      { icon: PackageSearch, label: "OrderStream", to: "/orderstream", keywords: ["signet", "dropship", "commercehub", "orders", "ship confirm", "invoice"] },
      { icon: Inbox, label: "Vendor Submissions", to: "/vendor-submissions", keywords: ["vendor", "portal", "approve", "review", "submissions"] },
      { icon: Scale, label: "Signet AP", to: "/invoice-match", requires: "signet_ap", keywords: ["invoice match", "signet", "payments", "chargebacks", "quickbooks", "qb", "chargeback", "invoice", "reconcile", "payment"] },
      { icon: Package, label: "Pad Stock", to: "/pad-stock", keywords: ["pads", "packaging", "inventory", "reorder", "a&h"] },
      { icon: Truck, label: "Shipments", to: "/shipments", keywords: ["ship", "tracking", "ups", "freight"] },
    ],
  },
  {
    name: "System",
    items: [{ icon: Settings, label: "Settings", to: "/settings", keywords: ["config", "quickbooks", "ssp", "options", "printer"] }],
  },
];

// NAV_SECTIONS minus entries the user's permissions don't allow (and sections
// left empty). UX only — the database RLS is the real gate.
export function visibleNavSections(can) {
  return NAV_SECTIONS.map((s) => ({
    ...s,
    items: s.items.filter((i) => !i.requires || can(i.requires)),
  })).filter((s) => s.items.length > 0);
}
