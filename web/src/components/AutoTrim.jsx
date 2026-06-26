import { useRef, useState } from "react";
import * as autotrim from "../lib/autotrim.js";

// "Autotrim center" button + streaming log. Closed-loop adjusts pitch/yaw trim
// until the IMU reads level at center, then persists. Clicking while running stops.
export function AutoTrim({ connected }) {
  const [log, setLog] = useState("");
  const [running, setRunning] = useState(false);
  const abortRef = useRef(false);

  const start = async () => {
    if (running) {
      abortRef.current = true; // active button → stop
      return;
    }
    if (!connected) {
      setLog("Connect to the board first.\n");
      return;
    }

    abortRef.current = false;
    setRunning(true);
    setLog("");
    const append = (line) => setLog((prev) => prev + line + "\n");
    try {
      await autotrim.run({ onLog: append, shouldAbort: () => abortRef.current });
    } catch (error) {
      append("Error: " + (error?.message || error));
    } finally {
      setRunning(false);
    }
  };

  return (
    <>
      <button className="secondary" onClick={start}>
        {running ? "Stop autotrim" : "Autotrim center"}
      </button>
      {log && <pre className="out">{log}</pre>}
    </>
  );
}
