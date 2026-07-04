// Data-analysis dashboard: import one or more run folders, get every chart for
// every test automatically. Multiple runs overlay on shared axes for comparison;
// each series toggles from the chart legend.
import { useMemo, useRef, useState } from "react";
import { Chart } from "../components/Chart.jsx";
import { parseRun, TEST_ORDER, TEST_LABELS } from "./parse.js";
import { buildChart } from "./charts.js";

export function Analysis() {
  const [runs, setRuns] = useState([]); // [{ name, tests }]
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef(null);

  async function onPick(e) {
    const files = e.target.files;
    if (!files || !files.length) return;
    setBusy(true);
    setError("");
    try {
      const run = await parseRun(files);
      if (!Object.keys(run.tests).length) {
        setError("No characterization CSVs found in that folder.");
      } else {
        // De-dupe by folder name: re-importing the same run replaces it.
        setRuns((prev) => [...prev.filter((r) => r.name !== run.name), run]);
      }
    } catch (err) {
      setError(String(err?.message || err));
    } finally {
      setBusy(false);
      if (inputRef.current) inputRef.current.value = ""; // allow re-pick of same folder
    }
  }

  const removeRun = (name) => setRuns((prev) => prev.filter((r) => r.name !== name));

  // Only render test sections that at least one run actually has.
  const sections = useMemo(
    () => TEST_ORDER.filter((t) => runs.some((r) => r.tests[t])),
    [runs]
  );

  return (
    <div className="analysis">
      <div className="analysis-bar">
        <button onClick={() => inputRef.current?.click()} disabled={busy}>
          {busy ? "Loading…" : "Import run folder"}
        </button>
        <input
          ref={inputRef}
          type="file"
          webkitdirectory=""
          directory=""
          multiple
          style={{ display: "none" }}
          onChange={onPick}
        />
        <div className="run-chips">
          {runs.map((r) => (
            <span className="run-chip" key={r.name}>
              {r.name}
              <button className="x" onClick={() => removeRun(r.name)} title="Remove run">×</button>
            </span>
          ))}
        </div>
        {error && <span className="status error">{error}</span>}
      </div>

      {!runs.length ? (
        <p className="empty">
          Import a run folder to populate the charts. Import more folders to overlay runs on
          the same axes — toggle any series from the chart legend.
        </p>
      ) : (
        sections.map((test) => (
          <section className="test-section" key={test}>
            <h2>{TEST_LABELS[test]}</h2>
            <div className="charts-grid">
              {["p", "y"].map((axis) => {
                const chart = buildChart(test, axis, runs);
                return chart ? (
                  <Chart key={axis} data={chart.data} layout={chart.layout} />
                ) : null;
              })}
            </div>
          </section>
        ))
      )}
    </div>
  );
}
