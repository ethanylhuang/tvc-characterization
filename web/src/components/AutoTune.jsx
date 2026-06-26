import { useRef, useState } from "react";
import * as autotune from "../lib/autotune.js";

// Pitch / yaw auto-tune buttons + streaming log. Clicking the active button stops
// the run. Results are applied and persisted by the autotune routine itself.
export function AutoTune({ connected }) {
  const [log, setLog] = useState("");
  const [running, setRunning] = useState(null); // preset key in progress, or null
  const abortRef = useRef(false);

  const start = async (key) => {
    if (running) {
      if (running === key) abortRef.current = true; // active button → stop
      return;
    }
    if (!connected) {
      setLog("Connect to the board first.\n");
      return;
    }

    abortRef.current = false;
    setRunning(key);
    setLog("");
    const append = (line) => setLog((prev) => prev + line + "\n");
    try {
      await autotune.run(autotune.PRESETS[key], {
        onLog: append,
        shouldAbort: () => abortRef.current,
      });
    } catch (error) {
      append("Error: " + (error?.message || error));
    } finally {
      setRunning(null);
    }
  };

  const label = (key) =>
    running === key ? `Stop ${autotune.PRESETS[key].label}` : `Auto-tune ${autotune.PRESETS[key].label}`;

  return (
    <>
      <div className="row">
        <button className="secondary" onClick={() => start("p")}>{label("p")}</button>
        <button className="secondary" onClick={() => start("y")}>{label("y")}</button>
      </div>
      {log && <pre className="out">{log}</pre>}
    </>
  );
}
