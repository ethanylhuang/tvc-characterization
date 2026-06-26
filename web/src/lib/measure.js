// Shared measurement primitives for autotune and the characterization tests.
// Pure-ish helpers (sleep/mean/std/projection/transient analysis) plus the
// servo-aware routines (settle+average, noise floor, high-rate capture).

import { MIN_PULSE_US, MAX_PULSE_US } from "./constants.js";
import { getAccel, onSample, wrapDeg } from "./orientation.js";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const mean = (a) => a.reduce((s, v) => s + v, 0) / (a.length || 1);
export const std = (a) => {
  if (a.length < 2) return 0;
  const m = mean(a);
  return Math.sqrt(mean(a.map((v) => (v - m) * (v - m))));
};

// Circular mean/std for RAW IMU angles (deg). The pitch axis uses atan2(y, z),
// whose ±180 branch cut means a plain mean of e.g. [+179, -179] collapses to ~0
// instead of ±180 — and no later wrapDeg can undo that. Averaging on the unit
// circle is correct everywhere; for tightly-clustered settled samples it matches
// the arithmetic mean, so the bounded yaw axis is unaffected.
export const meanAngle = (a) => {
  if (!a.length) return 0;
  let s = 0, c = 0;
  for (const v of a) { const r = (v * Math.PI) / 180; s += Math.sin(r); c += Math.cos(r); }
  return (Math.atan2(s, c) * 180) / Math.PI;
};
export const stdAngle = (a) => {
  if (a.length < 2) return 0;
  const m = meanAngle(a);
  return Math.sqrt(mean(a.map((v) => { const d = wrapDeg(v - m); return d * d; })));
};

// Default settle/averaging parameters (autotune extends this with its own keys).
export const SETTLE = {
  minSettleMs: 500,    // let the servo physically travel before sampling
  maxSettleMs: 2500,   // cap on the adaptive stabilization wait
  sampleGapMs: 60,     // ~one firmware frame at 20 Hz
  stableDeg: 0.05,     // "stable" once consecutive samples agree to this...
  stableCount: 3,      // ...for this many samples in a row
  averageSamples: 8,   // window averaged into the recorded value
};

// Build a sorted, de-duplicated µs sweep within the pulse range (incl. center/max).
export function buildSweep(o) {
  const set = new Set();
  for (let us = o.minUs; us <= o.maxUs + 1e-6; us += o.stepUs) set.add(Math.round(us));
  set.add(Math.round(o.maxUs));
  set.add(Math.round(o.centerUs));
  return [...set]
    .filter((us) => us >= MIN_PULSE_US && us <= MAX_PULSE_US)
    .sort((a, b) => a - b);
}

// The pulse is already commanded; wait for settle, then average a window.
// `sample` defaults to accel-only (drift-free); transient tests can inject another.
export async function measure(o, shouldAbort = () => false, sample = getAccel) {
  await sleep(o.minSettleMs);

  let elapsed = o.minSettleMs;
  let prev = sample();
  let hits = 0;
  while (elapsed < o.maxSettleMs && !shouldAbort()) {
    await sleep(o.sampleGapMs);
    elapsed += o.sampleGapMs;
    const cur = sample();
    // Wrap the deltas so a step across the ±180 cut isn't seen as ~360° of motion
    // (which would stall the stability detector and run out the settle timeout).
    if (Math.abs(wrapDeg(cur.x - prev.x)) < o.stableDeg && Math.abs(wrapDeg(cur.y - prev.y)) < o.stableDeg) {
      if (++hits >= o.stableCount) break;
    } else {
      hits = 0;
    }
    prev = cur;
  }

  const xs = [];
  const ys = [];
  for (let i = 0; i < o.averageSamples && !shouldAbort(); i++) {
    const a = sample();
    xs.push(a.x);
    ys.push(a.y);
    await sleep(o.sampleGapMs);
  }
  return { x: meanAngle(xs), y: meanAngle(ys), noise: Math.max(stdAngle(xs), stdAngle(ys)) };
}

// Discover the gimbal's motion direction in IMU space (the principal axis) so the
// deflection scalar is invariant to how the IMU is mounted. `points`/`center` are
// {x,y} accel tilts (deg); differences are wrapped for the atan2 branch cut.
export function projectPrincipal(points, center, minMag = 0.5) {
  let far = { mag: 0, vx: 0, vy: 0 };
  for (const p of points) {
    const vx = wrapDeg(p.x - center.x);
    const vy = wrapDeg(p.y - center.y);
    const mag = Math.hypot(vx, vy);
    if (mag > far.mag) far = { mag, vx, vy };
  }
  const ok = far.mag >= minMag;
  const ux = ok ? far.vx / far.mag : 1;
  const uy = ok ? far.vy / far.mag : 0;
  const project = (p) => {
    const vx = wrapDeg(p.x - center.x);
    const vy = wrapDeg(p.y - center.y);
    const along = vx * ux + vy * uy;
    return { along, residual: Math.hypot(vx - along * ux, vy - along * uy) };
  };
  return { ok, ux, uy, far, project };
}

// Measure the resting noise floor (std of the held angle). Used to set the
// deadband detection threshold and as a sanity check for every test.
export async function noiseFloor({ ms = 3000, gapMs = 50 } = {}, shouldAbort = () => false, sample = getAccel) {
  const xs = [];
  const ys = [];
  let elapsed = 0;
  while (elapsed < ms && !shouldAbort()) {
    const a = sample();
    xs.push(a.x);
    ys.push(a.y);
    await sleep(gapMs);
    elapsed += gapMs;
  }
  return { n: xs.length, meanX: meanAngle(xs), meanY: meanAngle(ys), stdX: stdAngle(xs), stdY: stdAngle(ys), sigma: Math.max(stdAngle(xs), stdAngle(ys)) };
}

// High-rate timestamped capture for transient tests. Subscribes to the orientation
// sample stream, optionally fires `action` (e.g. the step command) at `actionAtMs`,
// and records until `windowMs` elapses. Returns rows + the effective sample rate.
export async function captureSeries({ windowMs, action = null, actionAtMs = 0 }, shouldAbort = () => false) {
  const rows = [];
  const t0 = performance.now();
  let actionTMs = null;
  let fired = false;

  const off = onSample((s) => {
    rows.push({
      tMs: performance.now() - t0,
      srcMs: s.srcMs,
      ax: s.accel.x, ay: s.accel.y,
      fx: s.fused.x, fy: s.fused.y, fz: s.fused.z,
    });
  });

  try {
    while (performance.now() - t0 < windowMs && !shouldAbort()) {
      if (!fired && action && performance.now() - t0 >= actionAtMs) {
        actionTMs = performance.now() - t0;
        action();
        fired = true;
      }
      await sleep(10);
    }
    if (!fired && action) { actionTMs = performance.now() - t0; action(); }
  } finally {
    off();
  }

  return { t0, rows, actionTMs, rateHz: rows.length / (windowMs / 1000) };
}

// ---- Transient analysis (operate on a projected scalar series [{t, v}]) ----

function crossTime(series, target) {
  for (let i = 1; i < series.length; i++) {
    const a = series[i - 1];
    const b = series[i];
    if ((a.v - target) * (b.v - target) <= 0 && a.v !== b.v) {
      const f = (target - a.v) / (b.v - a.v);
      return a.t + f * (b.t - a.t);
    }
  }
  return null;
}

export function riseTime(series, fromV, toV, lo = 0.1, hi = 0.9) {
  const span = toV - fromV;
  const tLo = crossTime(series, fromV + lo * span);
  const tHi = crossTime(series, fromV + hi * span);
  return tLo != null && tHi != null ? tHi - tLo : null;
}

export function settlingTime(series, finalV, band, fromT = 0) {
  let lastOut = null;
  for (const s of series) {
    if (s.t < fromT) continue;
    if (Math.abs(s.v - finalV) > band) lastOut = s.t;
  }
  return lastOut == null ? 0 : lastOut - fromT;
}

export function overshoot(series, fromV, toV, fromT = 0) {
  const span = toV - fromV;
  if (span === 0) return 0;
  let peak = 0;
  for (const s of series) {
    if (s.t < fromT) continue;
    peak = Math.max(peak, (s.v - toV) / span);
  }
  return Math.max(0, peak);
}

export function maxSlew(series, smoothN = 3, fromT = 0) {
  const s = series.filter((p) => p.t >= fromT);
  if (s.length < 2) return 0;
  const v = s.map((_, i) => {
    let sum = 0;
    let c = 0;
    for (let j = Math.max(0, i - smoothN + 1); j <= i; j++) { sum += s[j].v; c++; }
    return sum / c;
  });
  let max = 0;
  for (let i = 1; i < s.length; i++) {
    const dt = (s[i].t - s[i - 1].t) / 1000;
    if (dt <= 0) continue;
    max = Math.max(max, Math.abs((v[i] - v[i - 1]) / dt));
  }
  return max;
}
