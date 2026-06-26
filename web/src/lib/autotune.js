// Automated lookup-table characterization for pitch and yaw.
//
// For each pulse width it commands the servo, waits a fixed minimum then
// adaptively waits for the angle to stabilize, and averages a window of
// accelerometer-only samples. It sweeps up and down and averages matching
// points to cancel servo backlash, projects the X/Y tilt onto its principal
// direction (accurate even if the IMU isn't perfectly aligned with the gimbal
// plane), anchors 0 deg at the center command, and orients the sign to match the
// table convention. The result is applied and saved automatically.

import { send } from "./serial.js";
import { zeroNow, getZero, setZero } from "./orientation.js";
import { setTable } from "./tables.js";
import { SETTLE, meanAngle, buildSweep, measure, projectPrincipal } from "./measure.js";

const TIMING = {
  ...SETTLE,
  bidirectional: true,    // sweep up then down and average (backlash cancel)
  minDeflectionDeg: 0.5,  // floor: below this total travel, assume no motion
  satSlopeDegPerUs: 0.005, // below this |Δdeg/Δµs| at an endpoint = saturated/dead
};

// µs ranges are the *true* mechanical travel limits — sweeping past them only
// records a flat, saturated tail (many µs mapping to the same angle), which makes
// the gimbal-command inverse lookup degenerate. centerUs is the measured 0° trim.
export const PRESETS = {
  y: { code: "y", label: "yaw", centerUs: 1640, minUs: 1300, maxUs: 1800, stepUs: 20 },
  p: { code: "p", label: "pitch", centerUs: 1605, minUs: 1300, maxUs: 1860, stepUs: 25 },
};

async function sweepOnce(list, o, samplesByUs, log, shouldAbort) {
  for (const us of list) {
    if (shouldAbort()) return;
    send(`${o.code} ${us}`);
    const m = await measure(o, shouldAbort);
    if (!samplesByUs.has(us)) samplesByUs.set(us, []);
    samplesByUs.get(us).push(m);
    log(`  ${us} µs → X ${m.x.toFixed(2)}  Y ${m.y.toFixed(2)}  (±${m.noise.toFixed(2)})`);
  }
}

function analyze(samplesByUs, o) {
  const usList = [...samplesByUs.keys()].sort((a, b) => a - b);
  const avg = new Map();
  let maxNoise = 0;
  for (const us of usList) {
    const ms = samplesByUs.get(us);
    // Circular mean: the up/down passes for a given µs can straddle the ±180 cut
    // on the pitch axis, where a plain mean would collapse to a bogus value.
    avg.set(us, { x: meanAngle(ms.map((m) => m.x)), y: meanAngle(ms.map((m) => m.y)) });
    maxNoise = Math.max(maxNoise, ...ms.map((m) => m.noise));
  }

  const c = avg.get(o.centerUs) || avg.get(usList[Math.floor(usList.length / 2)]);

  // Discover the gimbal's motion direction and project each point onto it.
  const pa = projectPrincipal(usList.map((us) => avg.get(us)), c, o.minDeflectionDeg);
  if (!pa.ok) return { ok: false, maxNoise };

  let maxResidual = 0;
  let pts = usList.map((us) => {
    const { along, residual } = pa.project(avg.get(us));
    maxResidual = Math.max(maxResidual, residual);
    return { us, deg: along };
  });

  // Trim saturated/dead endpoints: if the deflection barely moves across an
  // outermost step the gimbal has hit a travel stop there, so commanding past it
  // buys nothing and would make the inverse lookup degenerate (many µs → one
  // angle). Only the ends are trimmed, never interior points.
  const flat = (a, b) => Math.abs((a.deg - b.deg) / (a.us - b.us)) < o.satSlopeDegPerUs;
  const dropped = [];
  while (pts.length > 2 && flat(pts[pts.length - 1], pts[pts.length - 2])) dropped.push(pts.pop());
  while (pts.length > 2 && flat(pts[0], pts[1])) dropped.push(pts.shift());

  // Orient so the lower-µs end reads positive (matches the existing tables).
  const flip = pts[0].deg < pts[pts.length - 1].deg ? -1 : 1;
  const table = pts.map((p) => [p.us, Math.round(p.deg * flip * 100) / 100]);

  return {
    ok: true,
    table,
    maxNoise,
    maxResidual,
    ux: pa.ux,
    uy: pa.uy,
    dropped: dropped.sort((a, b) => a.us - b.us).map((p) => p.us),
  };
}

function formatLiteral(name, table) {
  const cells = table.map(([us, deg]) => `[${us}, ${deg}]`);
  const lines = [];
  for (let i = 0; i < cells.length; i += 5) lines.push("  " + cells.slice(i, i + 5).join(", "));
  return `const ${name} = [\n${lines.join(",\n")},\n];`;
}

// Run a sweep for the given preset. `onLog(line)` streams progress; `shouldAbort()`
// is polled to stop early. Applies + persists the resulting table on success.
export async function run(preset, { onLog = () => {}, shouldAbort = () => false } = {}) {
  const o = { ...TIMING, ...preset };
  const samplesByUs = new Map();
  // The sweep re-zeros the live display for measurement framing; snapshot the
  // user's working zero and restore it afterward so a run doesn't clobber it.
  const z0 = getZero();
  try {
    const up = buildSweep(o);
    const down = [...up].reverse();
    const points = up.length * (o.bidirectional ? 2 : 1);
    onLog(`Auto-tune ${o.label}: ${up.length} pts, ${o.minUs}–${o.maxUs} µs @ ${o.stepUs} µs` +
      `${o.bidirectional ? ", up+down" : ""} (~${Math.ceil(points * 1.3)} s).`);
    onLog("Reading the accelerometer (static). Keep the rig still and free to move…");

    // Center, let it settle, then zero the IMU so the readouts track deflection
    // from center during the sweep.
    send(`${o.code} ${o.centerUs}`);
    onLog(`Centering (${o.centerUs} µs) and zeroing…`);
    await measure(o, shouldAbort);
    zeroNow();
    if (shouldAbort()) {
      onLog("Aborted.");
      return;
    }

    await sweepOnce(up, o, samplesByUs, onLog, shouldAbort);
    if (o.bidirectional && !shouldAbort()) {
      onLog("  — return sweep —");
      await sweepOnce(down, o, samplesByUs, onLog, shouldAbort);
    }
    if (shouldAbort()) {
      onLog("Aborted.");
      return;
    }

    const res = analyze(samplesByUs, o);
    if (!res.ok) {
      onLog(`No deflection detected (peak travel < ${o.minDeflectionDeg}°).`);
      onLog("Check: firmware flashed? IMU streaming? rig free to move? deflection on a gravity-tilt axis?");
      return;
    }

    const name = o.code === "y" ? "YAW_TABLE" : "PITCH_TABLE";
    if (res.dropped.length) {
      onLog(`Trimmed ${res.dropped.length} saturated endpoint(s) at ${res.dropped.join(", ")} µs ` +
        `(deflection flat < ${o.satSlopeDegPerUs}°/µs — gimbal travel stop).`);
    }
    const span = res.table.map(([, d]) => d);
    onLog(`\nDone. principal axis (X,Y) = (${res.ux.toFixed(2)}, ${res.uy.toFixed(2)}), ` +
      `range ${res.table[0][0]}–${res.table[res.table.length - 1][0]} µs ` +
      `(${Math.max(...span).toFixed(2)}° to ${Math.min(...span).toFixed(2)}°), ` +
      `noise ≤ ${res.maxNoise.toFixed(2)}°, cross-axis ≤ ${res.maxResidual.toFixed(2)}°.`);
    if (res.maxResidual > 1.0) {
      onLog(`⚠ Large cross-axis tilt — the IMU may be misaligned with the ${o.label} plane.`);
    }
    onLog(`\n${formatLiteral(name, res.table)}`);

    setTable(o.code, res.table); // apply in-memory + persist to the server
    onLog("\nApplied and saved — persists across reloads.");
  } finally {
    send(`${o.code} ${o.centerUs}`); // always re-center
    setZero(z0); // restore the user's working zero (the sweep changed it)
  }
}
