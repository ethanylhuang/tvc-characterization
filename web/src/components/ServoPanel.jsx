import { Fragment, useEffect, useState } from "react";
import { NumberField } from "./NumberField.jsx";
import { AutoTune } from "./AutoTune.jsx";
import { AutoTrim } from "./AutoTrim.jsx";
import { useTrim } from "../hooks/useTrim.js";
import * as link from "../lib/link.js";
import * as tables from "../lib/tables.js";

const AXES = [
  { code: "p", label: "Pitch" },
  { code: "y", label: "Yaw" },
];

// Gimbal command: per-axis gimbal angle, trim, and raw-µs override, plus
// "Center both" and the auto-tune/autotrim controls. Trim is shared, persisted
// state in tables.js (see useTrim) so the manual field and autotrim agree.
export function ServoPanel({ connected, ranges }) {
  const [deg, setDeg] = useState({ p: "0", y: "0" });
  const trim = useTrim();
  const [cmd, setCmd] = useState({ p: "", y: "" });
  const [usLabel, setUsLabel] = useState({ p: "— µs", y: "— µs" });

  const sendAngle = (code, degVal, trimVal) => {
    const us = tables.commandUs(code, degVal, trimVal);
    setUsLabel((prev) => ({ ...prev, [code]: `${us} µs` }));
    link.sendCmd(`${code} ${us}`); // acked+retried over radio, raw over USB
  };

  // Refresh the µs labels on mount and whenever the tables or trim change
  // (e.g. autotrim or a loaded calibration updates the shared trim).
  useEffect(() => {
    setUsLabel({
      p: `${tables.commandUs("p", deg.p, trim.p)} µs`,
      y: `${tables.commandUs("y", deg.y, trim.y)} µs`,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ranges, trim.p, trim.y]);

  // Push the current UI values to the board on connect.
  useEffect(() => {
    if (!connected) return;
    for (const { code } of AXES) sendAngle(code, deg[code], trim[code]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected]);

  const commitDeg = (code, value) => {
    setDeg((prev) => ({ ...prev, [code]: value }));
    sendAngle(code, value, trim[code]);
  };
  const commitTrim = (code, value) => {
    tables.setTrim(code, value); // shared + persisted; flows back via useTrim
    sendAngle(code, deg[code], tables.getTrim(code));
  };
  const commitCmd = (code, value) => {
    if (value === "") return;
    const us = tables.rawUs(value);
    setCmd((prev) => ({ ...prev, [code]: String(us) }));
    setUsLabel((prev) => ({ ...prev, [code]: `${us} µs` }));
    link.sendCmd(`${code} ${us}`);
  };

  const centerBoth = () => {
    setDeg({ p: "0", y: "0" });
    sendAngle("p", "0", trim.p);
    sendAngle("y", "0", trim.y);
  };

  return (
    <div className="group">
      <h2>Gimbal command</h2>
      {AXES.map(({ code, label }) => (
        <Fragment key={code}>
          <NumberField
            label={`${label} deg`}
            value={deg[code]}
            onCommit={(v) => commitDeg(code, v)}
            min={ranges[code].min}
            max={ranges[code].max}
            step="0.25"
            suffix={<span className="us">{usLabel[code]}</span>}
          />
          <NumberField
            label={`${label} trim µs`}
            value={String(trim[code])}
            onCommit={(v) => commitTrim(code, v)}
            step="1"
          />
          <NumberField
            label={`${label} cmd µs`}
            value={cmd[code]}
            onCommit={(v) => commitCmd(code, v)}
            min="555"
            max="2600"
            step="1"
            placeholder="raw µs"
          />
        </Fragment>
      ))}
      <button className="secondary" onClick={centerBoth}>Center both</button>
      <AutoTune connected={connected} />
      <AutoTrim connected={connected} />
    </div>
  );
}
