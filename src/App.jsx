import React, { useEffect, lazy, Suspense } from "react";
import { BrowserRouter as Router, Routes, Route } from "react-router-dom";
import Sidebar from "./components/SideBar";
import { useSidebarStore } from "./store/SidebarStore";
import Header from "./components/Header";
import { useMetalPriceStore } from "./store/MetalPrices";
import ViewQuote from "./Pages/ViewQuote";
import Login from "./Pages/Login";
import VendorPreloader from "./components/VendorPreloader";
import Loading from "./components/Loading";
import usePermissions from "./Hooks/usePermissions";
import { PERMISSIONS } from "./utils/permissions";
import "./App.css";
import SupaBaseProvider, { useSupabase } from "./components/SupaBaseProvider";
import { MessageProvider } from "./components/Messages/MessageContext";
import MessageBox from "./components/Messages/MessageBox";
import CommandPalette from "./components/CommandPalette";
import NavigationGuard from "./components/NavigationGuard";
import { AlertProvider } from "./components/Alerts/AlertContext";
import { Navigate } from "react-router-dom";
import { useGenericStore } from "./store/VendorStore";
import { applyQbSettings } from "./utils/qbClient";
import QbSyncJobWidget from "./components/QbSyncJobWidget";
const Ideas = lazy(() => import("./Pages/Ideas"));
const Vendors = lazy(() => import("./Pages/Vendor"));
const Products = lazy(() => import("./Pages/Products"));
const Designs = lazy(() => import("./Pages/Designs"));
const Samples = lazy(() => import("./Pages/Samples"));
const Quote = lazy(() => import("./Pages/Quote"));
const NewQuote = lazy(() => import("./Pages/NewQuote"));
const MetalPrices = lazy(() => import("./Pages/MetalPrices"));
const DesignQuote = lazy(() => import("./Pages/DesignQuotes"));
const Settings = lazy(() => import("./Pages/Settings"));
const ImageManager = lazy(() => import("./components/ImageManager"));
const RunningLines = lazy(() => import("./Pages/RunningLines"));
const ImportHistory = lazy(() => import("./Pages/ImportHistory"));
const PurchaseOrders = lazy(() => import("./Pages/PurchaseOrders"));
const InvoiceMatch = lazy(() => import("./Pages/InvoiceMatch"));
const PadStock = lazy(() => import("./Pages/PadStock"));
const LabelOrders = lazy(() => import("./Pages/LabelOrders"));
const ComponentOrders = lazy(() => import("./Pages/ComponentOrders"));
const FactoryCosts = lazy(() => import("./Pages/FactoryCosts"));
const MetalLocks = lazy(() => import("./Pages/MetalLocks"));
const Shipments = lazy(() => import("./Pages/Shipments"));
const OrderStream = lazy(() => import("./Pages/OrderStream"));
const VendorSubmissions = lazy(() => import("./Pages/VendorSubmissions"));

// Route guard — UX only. The database RLS is the real gate; this just shows a
// friendly page instead of one that would load empty/erroring for this user.
function RequirePermission({ permission, children }) {
  const { isReady, can } = usePermissions();
  if (!isReady) return <Loading fill />;
  if (can(permission)) return children;
  const label = PERMISSIONS.find((p) => p.key === permission)?.label || permission;
  return (
    <div className="max-w-md mx-auto mt-24 text-center text-gray-600">
      <p className="text-lg font-semibold text-gray-800">You don&apos;t have access to {label}.</p>
      <p className="mt-2 text-sm">Ask an admin to enable it in Settings &gt; Staff access.</p>
    </div>
  );
}

// Settings: admin edits, staff read-only, no staff_access row = no access.
function RequireStaff({ children }) {
  const { isReady, role } = usePermissions();
  if (!isReady) return <Loading fill />;
  if (role === "admin" || role === "staff") return children;
  return (
    <div className="max-w-md mx-auto mt-24 text-center text-gray-600">
      <p className="text-lg font-semibold text-gray-800">You don&apos;t have access to Settings.</p>
      <p className="mt-2 text-sm">Ask an admin to add you in Settings &gt; Staff access.</p>
    </div>
  );
}

function AppContent() {
  // Pinned collapse state (see SidebarStore) — drives this page's left margin.
  const sidebarCollapsed = useSidebarStore((st) => st.collapsed);

  useEffect(() => {
    // The `storage` event fires in every OTHER tab when one tab writes
    // localStorage. The shared store caches these entities there, so a change
    // saved in one tab (Settings page, vendor edit) lands in the others
    // without a refresh. Everything reads them through the store, so
    // re-syncing the store is enough to update the open pages.
    const SYNCED_ENTITIES = ["vendors", "settings"];
    const handleStorageChange = (event) => {
      if (SYNCED_ENTITIES.includes(event.key)) {
        useGenericStore.getState().syncEntityFromLocalStorage(event.key);
      }
    };

    window.addEventListener("storage", handleStorageChange);

    return () => {
      window.removeEventListener("storage", handleStorageChange);
    };
  }, []);
  // Point the QuickBooks client at whatever the settings row says. Without
  // this every user of a Netlify build talks to the URL baked in at build
  // time — i.e. their own localhost, where no connector is running.
  const qbSettings = useGenericStore((state) => state.getEntity("settings"));
  useEffect(() => {
    applyQbSettings(qbSettings);
  }, [qbSettings]);

  const { session, supabase } = useSupabase(); // Get the current session from Supabase
  // Settings are global: fetch fresh on load (skip the 24h cache) and push any
  // change from another computer into this browser live via realtime.
  useEffect(() => {
    if (!supabase || !session) return;
    useGenericStore.getState().fetchEntity("settings", { force: true });
    const ch = supabase
      .channel("settings-live")
      .on("postgres_changes", { event: "UPDATE", schema: "public", table: "settings" }, (payload) => {
        const cur = useGenericStore.getState().getEntity("settings") || {};
        useGenericStore.getState().updateEntity("settings", { ...cur, ...payload.new });
      })
      .subscribe();
    return () => { supabase.removeChannel(ch); };
  }, [supabase, session]);
  // Keep metal prices in sync across users.
  // On mount + focus: pull latest from metal_lock_history (canonical Signet
  // London-fix lock) → also updates the shared metal_prices table. Then refresh
  // local store from metal_prices in case other clients have changed it manually.
  useEffect(() => {
    if (!supabase) return;
    let inFlight = false;
    const sync = async () => {
      // visibilitychange + focus both fire on tab return — run once.
      if (inFlight) return;
      inFlight = true;
      try {
        await useMetalPriceStore.getState().syncFromLatestLock(supabase);
        await useMetalPriceStore.getState().syncFromDb(supabase);
      } finally {
        inFlight = false;
      }
    };
    sync();
    const onVis = () => { if (document.visibilityState === "visible") sync(); };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", sync);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", sync);
    };
  }, [supabase]);

  // If no session exists, show the login screen
  if (!session) {
    return (
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/viewQuote" element={<ViewQuote />} />
        <Route path="/" element={<Navigate to="/login" />} />
      </Routes>
    );
  }

  // Extract the user's role from session metadata
  const userRole = session || "buyer"; // Default to 'buyer' if no role is set

  return (
    <div className="flex min-h-screen bg-gray-100">
      {/* Conditionally render Sidebar and Header for agents */}
      {session && <Sidebar />}
      {/* Global QB sync process view — outside <Routes> so a bulk create/update
          send stays visible (and stoppable) across page navigation. */}
      {session && <QbSyncJobWidget />}
      {session && <CommandPalette />}
      {session && <NavigationGuard />}
      {/* max-md:min-w-0 — flex items default to min-width:auto, so one wide
          table row propagates its min-content width up and blows the whole
          page out past the viewport (Shipments tabs were unreachable).
          min-width:0 lets pages shrink to the phone; tables scroll inside. */}
      {/* Margin tracks the sidebar's PINNED width only — a collapsed sidebar
          that expands on hover floats over this content instead of shoving
          it sideways under the cursor. */}
      <div
        className={
          session
            ? `flex-1 ${sidebarCollapsed ? "ml-16" : "ml-64"} transition-[margin] duration-200 ease-out max-md:ml-14 max-md:min-w-0`
            : "flex-1 max-md:min-w-0"
        }
      >
        <div className="flex flex-col min-h-screen">
          {/* {session && <Header />} */}
          <main className={session ? "flex-1 p-6 pt-2 max-md:p-3 max-md:pt-2" : "flex-1 p-6 max-md:p-3"}>
            <Suspense fallback={<Loading fill />}>
            <Routes>
              {/* Route accessible to both buyers and agents */}
              <Route path="/viewQuote" element={<ViewQuote />} />
              {/* Protected Routes for agents */}
              {session && (
                <>
                  <Route path="/ideas" element={<Ideas />} />
                  <Route path="/products" element={<Products />} />
                  <Route path="/designs" element={<Designs />} />
                  <Route path="/samples" element={<Samples />} />
                  <Route path="/quotes" element={<Quote />} />
                  <Route path="/newQuote" element={<NewQuote />} />
                  <Route path="/prices" element={<MetalPrices />} />
                  <Route path="/vendors" element={<Vendors />} />
                  <Route path="/vendor-submissions" element={<VendorSubmissions />} />
                  <Route path="/designQuote" element={<DesignQuote />} />
                  <Route path="/images" element={<ImageManager />} />
                  <Route path="/running-lines" element={<RunningLines />} />
                  <Route path="/import-history" element={<ImportHistory />} />
                  <Route path="/purchase-orders" element={<PurchaseOrders />} />
                  <Route path="/labels" element={<LabelOrders />} />
                  <Route path="/components" element={<ComponentOrders />} />
                  <Route path="/factory-costs" element={<FactoryCosts />} />
                  <Route path="/orderstream" element={<OrderStream />} />
                  <Route path="/invoice-match" element={<RequirePermission permission="signet_ap"><InvoiceMatch /></RequirePermission>} />
                  <Route path="/shipments" element={<Shipments />} />
                  <Route path="/pad-stock" element={<PadStock />} />
                  <Route path="/metal-locks" element={<MetalLocks />} />
                  <Route path="/settings" element={<RequireStaff><Settings /></RequireStaff>} />
                  <Route path="*" element={<Navigate to="/Ideas" />} />
                </>
              )}
              {/* <Route path="/" element={<Navigate to="/login" />} /> */}
            </Routes>
            </Suspense>
          </main>
        </div>
      </div>
    </div>
  );
}

function App() {
  return (
    <SupaBaseProvider>
      <VendorPreloader />
      <MessageProvider>
        <MessageBox />
        <AlertProvider>
          <Router>
            <AppContent />
          </Router>
        </AlertProvider>
      </MessageProvider>
    </SupaBaseProvider>
  );
}

export default App;
