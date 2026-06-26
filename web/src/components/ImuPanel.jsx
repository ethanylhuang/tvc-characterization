import { useState } from "react";
import * as orientation from "../lib/orientation.js";

// IMU readouts (updated directly via refs by the display loop), the dynamic/
// static tracking toggle, and the zero button.
export function ImuPanel({ readRefs }) {
  const [mode, setMode] = useState(orientation.getMode());

  return (
    <div className="group">
      <h2>IMU orientation</h2>
      <div className="readout"><span>Pitch</span><b ref={readRefs.x}>0.00°</b></div>
      <div className="readout"><span>Yaw</span><b ref={readRefs.y}>0.00°</b></div>
      <div className="row">
        <button className="secondary" onClick={() => setMode(orientation.toggleMode())}>
          {mode === "static" ? "Tracking: Static (accel)" : "Tracking: Dynamic"}
        </button>
        <button className="secondary" onClick={() => orientation.zeroNow()}>Zero</button>
      </div>
      <div className="row">
        <button className="secondary" onClick={() => { orientation.zeroNow(); orientation.saveZero(); }}>
          Save zero
        </button>
        <button className="secondary" onClick={() => orientation.clearZero()}>Clear</button>
      </div>
    </div>
  );
}
