import { StrictMode, Suspense, lazy, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import App from "./App.jsx";
// Side-effect import: the telemetry store subscribes to link lines for the
// whole session, so packets arriving while another page is open still land in
// the history/CSV — and radio telemetry keeps feeding the IMU display.
import "./lib/telemetry.js";
import * as orientation from "./lib/orientation.js";
import * as tables from "./lib/tables.js";
import "./styles.css";

// Saved calibration is session-wide: the telemetry chart zeroes against the
// IMU zero on every page, and the ground station computes plan/center µs from
// the tables + trim. Load here — not in App.jsx, which only mounts on #/.
orientation.loadZero();
tables.loadTables();
tables.loadTrim();

// Lazy so Plotly (large) only loads when the analysis page is opened, keeping
// the testing page's bundle small.
const Analysis = lazy(() =>
  import("./analysis/Analysis.jsx").then((m) => ({ default: m.Analysis }))
);
const GroundStation = lazy(() =>
  import("./components/GroundStation.jsx").then((m) => ({ default: m.GroundStation }))
);

// Pages on the same server, switched by hash: #/ (testing), #/ground
// (static-fire ground station), #/analysis.
function routeFromHash() {
  const h = window.location.hash.replace(/^#\/?/, "");
  return h === "analysis" ? "analysis" : h === "ground" ? "ground" : "testing";
}

function Root() {
  const [route, setRoute] = useState(routeFromHash());
  useEffect(() => {
    const onHash = () => setRoute(routeFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  return (
    <>
      <nav className="topnav">
        <a href="#/" className={route === "testing" ? "active" : ""}>Testing</a>
        <a href="#/ground" className={route === "ground" ? "active" : ""}>Ground station</a>
        <a href="#/analysis" className={route === "analysis" ? "active" : ""}>Data analysis</a>
      </nav>
      {route === "analysis" ? (
        <Suspense fallback={<p style={{ padding: 16, color: "#888" }}>Loading…</p>}>
          <Analysis />
        </Suspense>
      ) : route === "ground" ? (
        <Suspense fallback={<p style={{ padding: 16, color: "#888" }}>Loading…</p>}>
          <GroundStation />
        </Suspense>
      ) : (
        <App />
      )}
    </>
  );
}

createRoot(document.getElementById("root")).render(
  <StrictMode>
    <Root />
  </StrictMode>
);
