import { useEffect, useMemo, useRef } from "react";
import { useSerial } from "./hooks/useSerial.js";
import { useTableRanges } from "./hooks/useTableRanges.js";
import { useOrientationDisplay } from "./hooks/useOrientationDisplay.js";
import { ConnectionBar } from "./components/ConnectionBar.jsx";
import { ServoPanel } from "./components/ServoPanel.jsx";
import { ImuPanel } from "./components/ImuPanel.jsx";
import { Characterize } from "./components/Characterize.jsx";
import { Stage } from "./components/Stage.jsx";
import * as serial from "./lib/serial.js";
import * as orientation from "./lib/orientation.js";
import * as tables from "./lib/tables.js";

export default function App() {
  const conn = useSerial();
  const ranges = useTableRanges();

  // Stable refs for the imperative 60 Hz display loop.
  const viewRef = useRef(null);
  const modelRef = useRef(null);
  const viewRotRef = useRef({ x: -18, y: -24 });
  const rx = useRef(null);
  const ry = useRef(null);
  const readRefs = useMemo(() => ({ x: rx, y: ry }), []);

  useOrientationDisplay({ viewRef, modelRef, viewRotRef, readRefs });

  // Feed serial lines into the orientation store and load any saved tables and
  // calibration (IMU zero + servo trim). All independent best-effort fetches.
  useEffect(() => {
    const off = serial.on("line", (line) => orientation.processLine(line));
    tables.loadTables();
    tables.loadTrim();
    orientation.loadZero();
    return off;
  }, []);

  return (
    <main>
      <aside>
        <h1>TVC + IMU</h1>
        <ConnectionBar {...conn} />
        <ServoPanel connected={conn.connected} ranges={ranges} />
        <ImuPanel readRefs={readRefs} />
        <Characterize connected={conn.connected} />
      </aside>
      <Stage viewRef={viewRef} modelRef={modelRef} viewRotRef={viewRotRef} />
    </main>
  );
}
