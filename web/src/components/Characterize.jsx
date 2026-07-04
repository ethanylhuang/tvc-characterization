import { useRef, useState } from "react";
import { TESTS } from "../lib/characterize.js";
import { toCSV, saveCSV, timestamp } from "../lib/csv.js";

const KEYS = Object.keys(TESTS);
const axisName = (a) => (a === "p" ? "pitch" : "yaw");

// Mount characterization panel: pick an axis and run a single test, or run every
// test for one axis / both axes. Each test saves its own CSV to data/.
export function Characterize({ connected }) {
  const [axis, setAxis] = useState("p");
  const [log, setLog] = useState("");
  const [running, setRunning] = useState(null); // run key in progress, or null
  const [saved, setSaved] = useState("");
  const abortRef = useRef(false);

  // Run one test on one axis and save its CSV. `subdir` (optional) nests the CSV
  // under a dated run folder — used by the full-suite runs.
  const runOne = async (key, ax, append, subdir) => {
    append(`=== ${TESTS[key].label} — ${axisName(ax)} ===`);
    const out = await TESTS[key].run({ axis: ax }, { onLog: append, shouldAbort: () => abortRef.current });
    if (out && out.rows.length) {
      try {
        const { path } = await saveCSV(out.name, toCSV(out.columns, out.rows), subdir);
        append(`Saved ${out.rows.length} rows to ${path}`);
        setSaved(path);
      } catch (error) {
        append("⚠ save failed: " + (error?.message || error));
      }
    }
  };

  // Run every test across the given axes, in order. The whole suite saves into one
  // dated folder (data/<timestamp>/) so each full run stays organized on disk.
  const runMany = (axes) => async (append) => {
    const runDir = timestamp();
    append(`Running all ${KEYS.length} tests for ${axes.map(axisName).join(" + ")} — this takes several minutes.`);
    append(`Saving this run to data/${runDir}/`);
    for (const ax of axes) {
      for (const key of KEYS) {
        if (abortRef.current) { append("Aborted."); return; }
        await runOne(key, ax, append, runDir);
      }
    }
    append("\nAll tests complete.");
  };

  // Shared run lifecycle: `runKey` identifies what's running (click again to stop).
  const start = async (runKey, work) => {
    if (running) {
      if (running === runKey) abortRef.current = true; // active button → stop
      return;
    }
    if (!connected) {
      setLog("Connect to the board first.\n");
      return;
    }
    abortRef.current = false;
    setRunning(runKey);
    setSaved("");
    setLog("");
    const append = (line) => setLog((prev) => prev + line + "\n");
    try {
      await work(append);
    } catch (error) {
      append("Error: " + (error?.message || error));
    } finally {
      setRunning(null);
    }
  };

  const busy = (runKey) => !!running && running !== runKey; // disable everything but the active button

  return (
    <div className="group">
      <h2>Characterization</h2>
      <div className="row">
        <button className={axis === "p" ? "" : "secondary"} onClick={() => setAxis("p")} disabled={!!running}>Pitch</button>
        <button className={axis === "y" ? "" : "secondary"} onClick={() => setAxis("y")} disabled={!!running}>Yaw</button>
      </div>
      {[0, 2, 4].map((i) => (
        <div className="row" key={i}>
          {KEYS.slice(i, i + 2).map((key) => (
            <button
              key={key}
              className="secondary"
              disabled={busy(key)}
              onClick={() => start(key, (append) => runOne(key, axis, append))}
            >
              {running === key ? "Stop" : TESTS[key].label}
            </button>
          ))}
        </div>
      ))}
      <div className="row">
        <button className="secondary" disabled={busy("all:p")} onClick={() => start("all:p", runMany(["p"]))}>
          {running === "all:p" ? "Stop" : "All · Pitch"}
        </button>
        <button className="secondary" disabled={busy("all:y")} onClick={() => start("all:y", runMany(["y"]))}>
          {running === "all:y" ? "Stop" : "All · Yaw"}
        </button>
      </div>
      <button className="secondary" disabled={busy("all:both")} onClick={() => start("all:both", runMany(["p", "y"]))}>
        {running === "all:both" ? "Stop" : "All · Both axes"}
      </button>
      {log && <pre className="out">{log}</pre>}
      {saved && <div className="status">Saved to {saved}</div>}
    </div>
  );
}
