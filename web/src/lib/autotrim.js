// Closed-loop "autotrim to center": adjusts each axis's servo trim (the 0° pulse)
// until the IMU at center returns to its *zeroed* attitude — i.e. the on-screen
// pitch/yaw read 0/0 — then persists the trim.
//
// The target is the saved zero (getZero()), NOT absolute gravity-level: the IMU is
// generally mounted at an angle, so its raw accel angle at the neutral attitude is
// arbitrary (commonly near ±180°). Only the zeroed reading — the same value shown
// on screen, wrapDeg(accel - zero) — is meaningful, so that is what we drive to 0.
//
// The pitch/yaw trims couple and the IMU may be rotated relative to the gimbal, so
// rather than two independent per-axis loops we estimate a 2x2 gain (Jacobian)
// J = d(ax,ay)/d(tp,ty) by probing each axis, then take damped Gauss–Newton steps
// dt = -J^-1 * e. This mirrors measure.js/projectPrincipal: never assume the IMU is
// aligned with the gimbal axes. Robustness comes from a backtracking line search
// (shrink a step that doesn't help) plus automatic re-probing of the gain when a
// step fails. Accuracy comes from averaging many independent samples per reading so
// the measurement standard error falls below the per-axis tolerance; the limiting
// factor is sensor noise, which is logged (SE) so a noisy rig is obvious.

import { send } from "./serial.js";
import { getAccel, getZero, wrapDeg, msSinceSample } from "./orientation.js";
import { getTrim, setTrim } from "./tables.js";
import { MIN_PULSE_US, MAX_PULSE_US, clamp } from "./constants.js";
import { SETTLE, measure, sleep } from "./measure.js";

// --- Tunables (safe to adjust if your servo gain / IMU noise differ) ---
const CFG = {
  ...SETTLE,
  // Precision overrides: average many independent samples (at the ~20 Hz stream
  // rate) to push the measurement standard error below the per-axis target. Settle
  // is kept short because trim steps are small; stableDeg is loose enough that
  // accelerometer noise doesn't stall the settle detector.
  minSettleMs: 500,
  maxSettleMs: 1500,
  sampleGapMs: 50,
  stableDeg: 0.2,
  stableCount: 4,
  averageSamples: 64,    // ↑ from 8 — SE ≈ sampleσ / 8; this is what buys sub-0.05°
  probeUs: 60,           // gain-probe size. Larger = cleaner gain + keeps the probe
                         // response well above noise so it never looks like "no data".
  tolPerAxisDeg: 0.05,   // converged once BOTH |ex| and |ey| are under this
  maxIter: 12,           // a tighter tolerance needs more refinement steps
  maxStepUs: 120,        // cap on a single step's magnitude (direction preserved)
  maxTravelUs: 250,      // cap on total trim drift from the starting trim (~±10°)
  backtrackMax: 3,       // step halvings before a step is declared a failure
  minResponseDeg: 0.2,   // a probe must move the IMU at least this much (else retry)
  minCond: 0.1,          // |sin(angle between the gain columns)| floor (separability)
  maxInitialDeg: 45,     // baseline beyond this = orientation mismatch, not a trim job
  streamStaleMs: 250,    // a fresh accel sample must have arrived within this window
  streamWaitMs: 4000,    // how long to wait for the stream to (re)appear
  probeRetries: 2,       // re-probe this many times before declaring "no response"
};

// Worst-axis error — the quantity we actually bound (each axis below tolPerAxisDeg).
const score = (e) => Math.max(Math.abs(e.x), Math.abs(e.y));
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });

// Run the closed loop. `onLog(line)` streams progress; `shouldAbort()` stops early.
// On success: persists trim. On failure/abort: reverts trim, persists nothing.
export async function run({ onLog = () => {}, shouldAbort = () => false } = {}) {
  const o = CFG;
  const tp0 = getTrim("p");
  const ty0 = getTrim("y");
  let tp = tp0;
  let ty = ty0;

  // Reference attitude = the saved zero (what the on-screen readout calls 0). The
  // error is the zeroed accel tilt — exactly the value the user sees — wrapped so a
  // raw reading near the ±180 branch cut yields a small angle, not ~±360.
  const ref = getZero();
  const measureErr = async () => {
    const m = await measure(o, shouldAbort, getAccel);
    return { x: wrapDeg(m.x - ref.x), y: wrapDeg(m.y - ref.y), noise: m.noise };
  };
  const clampTrim = (us, base) =>
    Math.round(clamp(clamp(us, base - o.maxTravelUs, base + o.maxTravelUs), MIN_PULSE_US, MAX_PULSE_US));
  const commandCenter = () => {
    send(`p ${Math.round(tp)}`);
    send(`y ${Math.round(ty)}`);
  };

  // Confirm the firmware is actively emitting accel lines (vs connected-but-silent).
  const streamFresh = () => msSinceSample() <= o.streamStaleMs;
  const waitForStream = async () => {
    const t0 = performance.now();
    while (!streamFresh() && !shouldAbort()) {
      if (performance.now() - t0 > o.streamWaitMs) return false;
      await sleep(100);
    }
    return !shouldAbort();
  };

  // Probe one axis by +probeUs and return the IMU error delta. Retries transient
  // glitches / stream gaps so a momentary hiccup doesn't abort the whole run.
  const probeDelta = async (cmd, baseUs, e0) => {
    for (let attempt = 0; attempt <= o.probeRetries; attempt++) {
      if (shouldAbort()) return null;
      if (!streamFresh()) {
        onLog("  waiting for IMU stream…");
        if (!(await waitForStream())) return null;
      }
      send(`${cmd} ${Math.round(baseUs + o.probeUs)}`);
      const ep = await measureErr();
      send(`${cmd} ${Math.round(baseUs)}`);
      const d = sub(ep, e0);
      if (Math.hypot(d.x, d.y) >= o.minResponseDeg) return d;
      onLog(`  weak ${cmd}-probe response (${Math.hypot(d.x, d.y).toFixed(2)}°), retrying…`);
    }
    return null;
  };

  // Probe each axis and return J^-1 (deg→µs), or null with a logged reason.
  const estimateGain = async (e0) => {
    const dP = await probeDelta("p", tp, e0);
    if (!dP) { onLog("  ✗ no pitch-probe response — servo at a travel stop, rig held, or stream stalled."); return null; }
    if (shouldAbort()) return null;
    const dY = await probeDelta("y", ty, e0);
    if (!dY) { onLog("  ✗ no yaw-probe response — servo at a travel stop, rig held, or stream stalled."); return null; }

    onLog(`  probe Δpitch→(${dP.x.toFixed(2)}, ${dP.y.toFixed(2)})  Δyaw→(${dY.x.toFixed(2)}, ${dY.y.toFixed(2)}) deg`);
    const c0 = { x: dP.x / o.probeUs, y: dP.y / o.probeUs };
    const c1 = { x: dY.x / o.probeUs, y: dY.y / o.probeUs };
    const det = c0.x * c1.y - c1.x * c0.y;
    const cond = Math.abs(det) / ((Math.hypot(c0.x, c0.y) * Math.hypot(c1.x, c1.y)) || 1);
    onLog(`  gain pitch≈${Math.hypot(c0.x, c0.y).toFixed(3)}  yaw≈${Math.hypot(c1.x, c1.y).toFixed(3)} deg/µs, separability=${cond.toFixed(2)}`);
    if (cond < o.minCond) { onLog("  ✗ both trims move the IMU the same way — axes indistinguishable."); return null; }
    return [
      [c1.y / det, -c1.x / det],
      [-c0.y / det, c0.x / det],
    ];
  };

  let best = { tp, ty, score: Infinity };
  let converged = false;

  try {
    onLog(`Autotrim → bring the IMU to the zeroed attitude at center. Start p=${tp0} y=${ty0} µs.`);
    onLog(`Target = current zero (raw ${ref.x.toFixed(1)}, ${ref.y.toFixed(1)})°. Averaging ${o.averageSamples} samples/reading — this takes ~1-2 min. Keep the rig still.`);

    if (!(await waitForStream())) {
      onLog("✗ IMU not streaming — connect the board and confirm angle/accel data is flowing, then re-run.");
      return;
    }

    commandCenter();
    let e = await measureErr();
    best = { tp, ty, score: score(e) };
    const se = e.noise / Math.sqrt(o.averageSamples);
    onLog(`Baseline e=(${e.x.toFixed(2)}, ${e.y.toFixed(2)}), worst-axis ${best.score.toFixed(2)}°, sampleσ=${e.noise.toFixed(2)}° (SE≈${se.toFixed(3)}°)`);
    if (shouldAbort()) return onLog("Aborted.");
    if (best.score < o.tolPerAxisDeg) { converged = true; onLog("Already centered."); return; }
    if (best.score > o.maxInitialDeg) {
      onLog(`✗ Baseline error ${best.score.toFixed(0)}° is far beyond the gimbal's trim authority (a few degrees).`);
      onLog("The saved zero was captured in a DIFFERENT orientation than the mounted IMU, so no trim can reach it.");
      onLog('Fix: hold the mounted rig at your true neutral, press "Save zero" THERE, then re-run autotrim.');
      return;
    }
    if (se > o.tolPerAxisDeg) {
      onLog(`⚠ Measurement noise (SE ${se.toFixed(3)}°) exceeds the ${o.tolPerAxisDeg}° target — accuracy will be noise-limited; steady the rig (vibration/airflow) or raise averageSamples.`);
    }

    onLog("Estimating gain (probing each axis)…");
    let Jinv = await estimateGain(e);
    if (!Jinv) return;

    for (let i = 0; i < o.maxIter && !shouldAbort(); i++) {
      // Full Gauss–Newton step, scaled to the magnitude cap (direction preserved).
      const fdtp = -(Jinv[0][0] * e.x + Jinv[0][1] * e.y);
      const fdty = -(Jinv[1][0] * e.x + Jinv[1][1] * e.y);
      const fmag = Math.hypot(fdtp, fdty) || 1;
      let alpha = Math.min(1, o.maxStepUs / fmag);

      // Backtracking line search: try the step; if it doesn't reduce the worst axis,
      // halve it.
      let accepted = false;
      for (let bt = 0; bt <= o.backtrackMax && !shouldAbort(); bt++) {
        const ctp = clampTrim(tp + alpha * fdtp, tp0);
        const cty = clampTrim(ty + alpha * fdty, ty0);
        const pinned =
          ctp === tp0 - o.maxTravelUs || ctp === tp0 + o.maxTravelUs ||
          cty === ty0 - o.maxTravelUs || cty === ty0 + o.maxTravelUs;
        const savedTp = tp, savedTy = ty;
        tp = ctp; ty = cty;
        commandCenter();
        const en = await measureErr();
        const sn = score(en);
        onLog(`  iter ${i + 1}${bt ? `.${bt}` : ""}: p=${ctp} y=${cty} → e=(${en.x.toFixed(3)}, ${en.y.toFixed(3)}) worst ${sn.toFixed(3)}°${pinned ? "  (travel limit)" : ""}`);
        if (sn < best.score) best = { tp: ctp, ty: cty, score: sn };
        if (sn < score(e)) { e = en; accepted = true; break; } // improvement → keep
        tp = savedTp; ty = savedTy; // revert this trial; shrink and retry
        alpha *= 0.5;
      }
      if (shouldAbort()) break;
      if (score(e) < o.tolPerAxisDeg) { onLog(`Converged in ${i + 1} iter.`); break; }

      if (!accepted) {
        // No step helped with the current gain estimate — re-probe once where we are
        // (handles nonlinearity, backlash, or a stale estimate at a finer scale).
        onLog("  step didn't improve; re-estimating gain…");
        commandCenter();
        e = await measureErr();
        Jinv = await estimateGain(e);
        if (!Jinv) break;
      }
    }
    if (shouldAbort()) return onLog("Aborted.");

    converged = best.score < o.tolPerAxisDeg;
    tp = converged ? best.tp : tp0;
    ty = converged ? best.ty : ty0;
    if (converged) {
      onLog(`Done. worst-axis |e|=${best.score.toFixed(3)}° ≤ ${o.tolPerAxisDeg}°.`);
    } else {
      onLog(`Did not converge (best worst-axis ${best.score.toFixed(3)}°). Trims NOT saved; restoring start.`);
      onLog("If it stalled just above target, accuracy is noise-limited (see SE above) — steady the rig or raise averageSamples, then re-run.");
    }
  } finally {
    commandCenter(); // always re-center at whatever trims we're leaving
    if (converged) {
      setTrim("p", Math.round(tp)); // persists + flows to the UI via onTrimChange
      setTrim("y", Math.round(ty));
      onLog(`Saved trim p=${Math.round(tp)} y=${Math.round(ty)} µs (persists across reloads). Center now reads ~0.`);
    }
  }
}
