// TVC mount characterization tests. Each routine sweeps/steps the servo in RAW
// microseconds and measures the IMU response, pairing commanded µs (input) with
// measured degrees (output) — table-independent. Returns { columns, rows, name }
// for CSV export. Reuses the autotune measurement primitives in measure.js.

import { clamp } from "./constants.js";
import { send, getTransport } from "./link.js";
import { zeroNow, getZero, setZero, wrapDeg } from "./orientation.js";
import { PRESETS } from "./autotune.js";
import { timestamp } from "./csv.js";
import {
  SETTLE, mean, std, buildSweep, measure, projectPrincipal,
  noiseFloor, captureSeries, riseTime, settlingTime, overshoot, maxSlew,
} from "./measure.js";

const round = Math.round;

// Project a captured sample onto the principal axis using the gyro-FUSED angle.
// Transient tests MUST use this, not accel: during a fast move the accelerometer
// reads gravity + the mount's own linear acceleration, so the accel-derived angle
// is corrupted mid-move. The complementary filter is gyro-dominated and stays
// valid through the motion.
const alongFused = (pa, r) => pa.project({ x: r.fx, y: r.fy }).along;

// Command a pulse, wait for settle, return the averaged {x, y, noise} reading.
async function settleAt(axis, us, o, shouldAbort) {
  send(`${axis} ${us}`);
  return measure(o, shouldAbort, undefined);
}

// Center the axis, zero the display, and (optionally) discover the principal
// deflection axis by reading both µs extremes — robust to IMU mounting skew.
async function prep(axis, o, log, shouldAbort, withAxis = false) {
  const p = PRESETS[axis];
  log(`Centering ${axis} (${p.centerUs} µs) and zeroing…`);
  const c = await settleAt(axis, p.centerUs, o, shouldAbort);
  zeroNow();
  const center = { x: c.x, y: c.y };
  let pa = null;
  if (withAxis) {
    const lo = await settleAt(axis, p.minUs, o, shouldAbort);
    const hi = await settleAt(axis, p.maxUs, o, shouldAbort);
    await settleAt(axis, p.centerUs, o, shouldAbort);
    pa = projectPrincipal([lo, hi], center, 0.5);
    if (pa.ok) log(`Principal axis (X,Y) = (${pa.ux.toFixed(2)}, ${pa.uy.toFixed(2)}).`);
  }
  return { preset: p, center, pa };
}

const result = (test, axis, columns, rows, summary) => ({
  columns,
  rows,
  summary,
  name: `${test}_${axis}_${timestamp()}.csv`,
});

// ---- 1. Repeatability ----------------------------------------------------
async function repeatability({ axis }, { onLog = () => {}, shouldAbort = () => false } = {}) {
  const o = { ...SETTLE };
  const p = PRESETS[axis];
  const K = 5;
  const N = 8;
  const cols = ["test", "axis", "setpoint_us", "trial", "raw_x_deg", "raw_y_deg", "along_deg", "resid_deg", "noise_sigma_deg"];
  const rows = [];
  try {
    const { pa } = await prep(axis, o, onLog, shouldAbort, true);
    if (!pa || !pa.ok) { onLog("No deflection detected — check rig/firmware."); return null; }
    const setpoints = Array.from({ length: K }, (_, i) => round(p.minUs + ((p.maxUs - p.minUs) * i) / (K - 1)));
    onLog(`${K} setpoints × ${N} trials, approaching each from center.`);
    let worstStd = 0;
    let worstRange = 0;
    for (const sp of setpoints) {
      if (shouldAbort()) break;
      const alongs = [];
      for (let t = 0; t < N; t++) {
        if (shouldAbort()) break;
        await settleAt(axis, p.centerUs, o, shouldAbort); // always approach from center
        const m = await settleAt(axis, sp, o, shouldAbort);
        const { along, residual } = pa.project(m);
        alongs.push(along);
        rows.push({ test: "repeatability", axis, setpoint_us: sp, trial: t, raw_x_deg: m.x, raw_y_deg: m.y, along_deg: along, resid_deg: residual, noise_sigma_deg: m.noise });
      }
      const s = std(alongs);
      const range = Math.max(...alongs) - Math.min(...alongs);
      worstStd = Math.max(worstStd, s);
      worstRange = Math.max(worstRange, range);
      onLog(`  ${sp} µs: mean ${mean(alongs).toFixed(2)}°, σ ${s.toFixed(3)}°, range ${range.toFixed(3)}°`);
    }
    onLog(`Worst-case: σ ${worstStd.toFixed(3)}°, range ${worstRange.toFixed(3)}°.`);
    return result("repeatability", axis, cols, rows, { worstStd, worstRange });
  } finally {
    send(`${axis} ${p.centerUs}`);
  }
}

// ---- 2. Hysteresis -------------------------------------------------------
async function hysteresis({ axis }, { onLog = () => {}, shouldAbort = () => false } = {}) {
  const o = { ...SETTLE };
  const p = PRESETS[axis];
  const cols = ["test", "axis", "us", "direction", "raw_x_deg", "raw_y_deg", "along_deg", "resid_deg"];
  const rows = [];
  try {
    const { pa } = await prep(axis, o, onLog, shouldAbort, true);
    if (!pa || !pa.ok) { onLog("No deflection detected — check rig/firmware."); return null; }
    const sweep = buildSweep(p);
    const along = {}; // us -> { up, down }
    const runDir = async (list, dir) => {
      for (const us of list) {
        if (shouldAbort()) return;
        const m = await settleAt(axis, us, o, shouldAbort);
        const pr = pa.project(m);
        rows.push({ test: "hysteresis", axis, us, direction: dir, raw_x_deg: m.x, raw_y_deg: m.y, along_deg: pr.along, resid_deg: pr.residual });
        (along[us] ||= {})[dir] = pr.along;
      }
    };
    onLog("Ascending sweep…");
    await runDir(sweep, "up");
    if (!shouldAbort()) { onLog("Descending sweep…"); await runDir([...sweep].reverse(), "down"); }
    let maxGap = 0;
    let maxGapUs = null;
    for (const us of sweep) {
      const a = along[us];
      if (a && a.up != null && a.down != null) {
        const gap = Math.abs(a.up - a.down);
        if (gap > maxGap) { maxGap = gap; maxGapUs = us; }
      }
    }
    onLog(`Max hysteresis gap ${maxGap.toFixed(3)}° at ${maxGapUs} µs.`);
    return result("hysteresis", axis, cols, rows, { maxGap, maxGapUs });
  } finally {
    send(`${axis} ${p.centerUs}`);
  }
}

// ---- 3. Response time ----------------------------------------------------
async function response({ axis }, { onLog = () => {}, shouldAbort = () => false } = {}) {
  const o = { ...SETTLE };
  const p = PRESETS[axis];
  const cols = ["test", "axis", "kind", "step_id", "from_us", "to_us", "t_ms", "src_ms", "accel_x_deg", "accel_y_deg", "fused_x_deg", "fused_y_deg", "along_deg", "rise_ms", "settle_ms", "overshoot_pct", "rate_hz"];
  const rows = [];
  const half = Math.max(p.maxUs - p.centerUs, p.centerUs - p.minUs);
  const steps = [];
  for (const f of [0.25, 0.5, 1.0]) for (const d of [1, -1]) steps.push(clamp(round(p.centerUs + d * f * half), p.minUs, p.maxUs));
  try {
    const { pa } = await prep(axis, o, onLog, shouldAbort, true);
    if (!pa || !pa.ok) { onLog("No deflection detected — check rig/firmware."); return null; }
    send("r 10"); // request ~100 Hz stream
    onLog("Capturing transients with the gyro-fused angle (motion-robust).");
    let lowRate = false;
    let id = 0;
    for (const toUs of steps) {
      if (shouldAbort()) break;
      await settleAt(axis, p.centerUs, o, shouldAbort);
      const cap = await captureSeries({ windowMs: 1500, actionAtMs: 200, action: () => send(`${axis} ${toUs}`) }, shouldAbort);
      id++;
      const series = cap.rows.map((r) => ({ t: r.tMs, v: alongFused(pa, r) }));
      const pre = series.filter((s) => s.t < cap.actionTMs).map((s) => s.v);
      const fromV = pre.length ? mean(pre) : (series[0]?.v ?? 0);
      const toV = mean(series.slice(-5).map((s) => s.v));
      const post = series.map((s) => ({ t: s.t - cap.actionTMs, v: s.v })).filter((s) => s.t >= 0);
      const rise = riseTime(post, fromV, toV);
      const band = Math.max(0.3, 0.05 * Math.abs(toV - fromV));
      const settle = settlingTime(series, toV, band, cap.actionTMs);
      const over = overshoot(series, fromV, toV, cap.actionTMs) * 100;
      if (cap.rateHz < 60) lowRate = true;
      for (const r of cap.rows) {
        rows.push({ test: "response", axis, kind: "sample", step_id: id, from_us: p.centerUs, to_us: toUs, t_ms: r.tMs, src_ms: r.srcMs, accel_x_deg: r.ax, accel_y_deg: r.ay, fused_x_deg: r.fx, fused_y_deg: r.fy, along_deg: alongFused(pa, r) });
      }
      rows.push({ test: "response", axis, kind: "metric", step_id: id, from_us: p.centerUs, to_us: toUs, rise_ms: rise, settle_ms: settle, overshoot_pct: over, rate_hz: cap.rateHz });
      onLog(`  →${toUs} µs: rise ${rise != null ? rise.toFixed(0) : "—"} ms, settle ${settle.toFixed(0)} ms, overshoot ${over.toFixed(1)}%`);
    }
    send("r 50");
    if (lowRate) onLog("⚠ Stream stayed ~20 Hz (firmware rate command not active) — rise/settle resolution ~50 ms.");
    return result("response", axis, cols, rows, {});
  } finally {
    send("r 50");
    send(`${axis} ${p.centerUs}`);
  }
}

// ---- 4. Deadband ---------------------------------------------------------
async function deadband({ axis }, { onLog = () => {}, shouldAbort = () => false } = {}) {
  const o = { ...SETTLE, minSettleMs: 350, averageSamples: 6 };
  const p = PRESETS[axis];
  const k = 3; // detection threshold in sigmas
  const deltas = [1, 2, 3, 4, 5, 6, 8, 10, 12];
  const cols = ["test", "axis", "base_us", "dir", "delta_us", "raw_x_deg", "raw_y_deg", "along_deg", "along_base_deg", "d_along_deg", "noise_sigma_deg", "exceeds_3sigma"];
  const rows = [];
  try {
    const { pa } = await prep(axis, o, onLog, shouldAbort, true);
    if (!pa || !pa.ok) { onLog("No deflection detected — check rig/firmware."); return null; }
    const half = Math.max(p.maxUs - p.centerUs, p.centerUs - p.minUs);
    const bases = [p.centerUs, round(p.centerUs + 0.25 * half), round(p.centerUs - 0.25 * half), round(p.centerUs + 0.5 * half), round(p.centerUs - 0.5 * half)]
      .map((u) => clamp(u, p.minUs, p.maxUs));
    let worst = 0;
    // Exceeds the worst backlash (~25 µs), so the approach fully takes up the lash
    // in the + direction before the nudges begin.
    const PRELOAD = 40;
    for (const base of bases) {
      if (shouldAbort()) break;
      // Approach the base from below, then step the nudges monotonically upward
      // with NO return-to-base. With no direction reversal during the sweep,
      // backlash is taken up once (by the approach) and can't masquerade as
      // deadband, so the test measures true servo resolution.
      await settleAt(axis, clamp(base - PRELOAD, p.minUs, p.maxUs), o, shouldAbort);
      const baseM = await settleAt(axis, base, o, shouldAbort);
      const baseAlong = pa.project(baseM).along;
      const nf = await noiseFloor({ ms: 2000, gapMs: 50 }, shouldAbort);
      let detected = null;
      for (const d of deltas) {
        if (shouldAbort()) break;
        const m = await settleAt(axis, clamp(base + d, p.minUs, p.maxUs), o, shouldAbort);
        const along = pa.project(m).along;
        const dAlong = Math.abs(wrapDeg(along - baseAlong));
        const exceeds = dAlong > k * nf.sigma;
        if (exceeds && detected == null) detected = d;
        rows.push({ test: "deadband", axis, base_us: base, dir: "+", delta_us: d, raw_x_deg: m.x, raw_y_deg: m.y, along_deg: along, along_base_deg: baseAlong, d_along_deg: dAlong, noise_sigma_deg: nf.sigma, exceeds_3sigma: exceeds ? 1 : 0 });
      }
      worst = Math.max(worst, detected ?? 99);
      onLog(`  base ${base} µs: σ ${nf.sigma.toFixed(3)}°, deadband ${detected != null ? `≈ ${detected} µs` : "> 12 µs"}`);
    }
    onLog(`Worst-case deadband ${worst >= 99 ? "> 12" : `≈ ${worst}`} µs.`);
    return result("deadband", axis, cols, rows, { worst });
  } finally {
    send(`${axis} ${p.centerUs}`);
  }
}

// ---- 5. Maximum angular slew --------------------------------------------
async function slew({ axis }, { onLog = () => {}, shouldAbort = () => false } = {}) {
  const o = { ...SETTLE };
  const p = PRESETS[axis];
  const reps = 3;
  const cols = ["test", "axis", "kind", "direction", "rep", "t_ms", "src_ms", "accel_x_deg", "accel_y_deg", "fused_x_deg", "fused_y_deg", "along_deg", "max_slew_dps", "n_transient_samples", "rate_hz"];
  const rows = [];
  try {
    const { pa } = await prep(axis, o, onLog, shouldAbort, true);
    if (!pa || !pa.ok) { onLog("No deflection detected — check rig/firmware."); return null; }
    send("r 10");
    onLog("Capturing transients with the gyro-fused angle (motion-robust).");
    const runs = [{ dir: "up", from: p.minUs, to: p.maxUs }, { dir: "down", from: p.maxUs, to: p.minUs }];
    const best = {};
    for (const run of runs) {
      if (shouldAbort()) break;
      let dirMax = 0;
      for (let r = 0; r < reps; r++) {
        if (shouldAbort()) break;
        await settleAt(axis, run.from, o, shouldAbort);
        const cap = await captureSeries({ windowMs: 1200, actionAtMs: 200, action: () => send(`${axis} ${run.to}`) }, shouldAbort);
        const series = cap.rows.map((rw) => ({ t: rw.tMs, v: alongFused(pa, rw) }));
        const sl = maxSlew(series, 3, cap.actionTMs);
        dirMax = Math.max(dirMax, sl);
        const nTrans = cap.rows.filter((rw) => rw.tMs >= cap.actionTMs).length;
        for (const rw of cap.rows) {
          rows.push({ test: "slew", axis, kind: "sample", direction: run.dir, rep: r, t_ms: rw.tMs, src_ms: rw.srcMs, accel_x_deg: rw.ax, accel_y_deg: rw.ay, fused_x_deg: rw.fx, fused_y_deg: rw.fy, along_deg: alongFused(pa, rw) });
        }
        rows.push({ test: "slew", axis, kind: "metric", direction: run.dir, rep: r, max_slew_dps: sl, n_transient_samples: nTrans, rate_hz: cap.rateHz });
        if (cap.rateHz < 80) onLog(`  ⚠ ${cap.rateHz.toFixed(0)} Hz — slew likely underestimated (need firmware r 10).`);
      }
      best[run.dir] = dirMax;
      onLog(`  ${run.dir}: max slew ${dirMax.toFixed(0)} °/s`);
    }
    send("r 50");
    return result("slew", axis, cols, rows, best);
  } finally {
    send("r 50");
    send(`${axis} ${p.centerUs}`);
  }
}

// ---- 6. Cross-axis coupling ---------------------------------------------
async function coupling({ axis }, { onLog = () => {}, shouldAbort = () => false } = {}) {
  const o = { ...SETTLE };
  const swept = axis;
  const held = axis === "p" ? "y" : "p";
  const ps = PRESETS[swept];
  const ph = PRESETS[held];
  const cols = ["test", "swept_axis", "held_axis", "us", "raw_x_deg", "raw_y_deg", "along_swept_deg", "resid_cross_deg"];
  const rows = [];
  try {
    send(`${held} ${ph.centerUs}`); // hold the other axis at center
    const { pa } = await prep(swept, o, onLog, shouldAbort, true);
    if (!pa || !pa.ok) { onLog("No deflection detected — check rig/firmware."); return null; }
    send(`${held} ${ph.centerUs}`);
    const sweep = buildSweep(ps);
    let maxAlong = 0;
    let maxResid = 0;
    onLog(`Sweeping ${swept}, holding ${held} at center.`);
    for (const us of sweep) {
      if (shouldAbort()) break;
      const m = await settleAt(swept, us, o, shouldAbort);
      const { along, residual } = pa.project(m);
      maxAlong = Math.max(maxAlong, Math.abs(along));
      maxResid = Math.max(maxResid, Math.abs(residual));
      rows.push({ test: "coupling", swept_axis: swept, held_axis: held, us, raw_x_deg: m.x, raw_y_deg: m.y, along_swept_deg: along, resid_cross_deg: residual });
    }
    const ratio = maxAlong > 0 ? (100 * maxResid) / maxAlong : 0;
    onLog(`Swept max ${maxAlong.toFixed(2)}°, cross (held ${held}) max ${maxResid.toFixed(2)}°, coupling ${ratio.toFixed(1)}%.`);
    return result("coupling", swept, cols, rows, { maxAlong, maxResid, ratio });
  } finally {
    send(`${swept} ${ps.centerUs}`);
    send(`${held} ${ph.centerUs}`);
  }
}

// Every test centers and zeroNow()s the display for measurement framing. Wrap them
// so the user's saved/working display zero is restored when the test ends (success,
// abort, or error). The PERSISTED zero is never at risk here — only saveZero() writes
// calibration.json, and no characterization test calls it.
function preserveZero(run) {
  return async (params, opts) => {
    // These tests live on the 20-100 Hz sample stream; over LoRa telemetry is
    // ~5-10 Hz and command latency ~100 ms, so results would be garbage.
    if (getTransport() === "radio") {
      opts?.onLog?.("Characterization needs the USB link — the radio stream is too slow for measurement capture.");
      return null;
    }
    const z0 = getZero();
    try {
      return await run(params, opts);
    } finally {
      setZero(z0);
    }
  };
}

export const TESTS = {
  repeatability: { label: "Repeatability", run: preserveZero(repeatability) },
  hysteresis: { label: "Hysteresis", run: preserveZero(hysteresis) },
  response: { label: "Response time", run: preserveZero(response) },
  deadband: { label: "Deadband", run: preserveZero(deadband) },
  slew: { label: "Max slew", run: preserveZero(slew) },
  coupling: { label: "Cross-axis", run: preserveZero(coupling) },
};
