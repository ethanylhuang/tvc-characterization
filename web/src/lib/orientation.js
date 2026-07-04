// IMU orientation store: parses the serial angle/accel lines and exposes the
// zeroed target plus the dynamic/static tracking mode. Smoothing and rendering
// live in the React layer (useOrientationDisplay); this module holds no DOM.

const anglePattern = /angle\s+deg\s+X:\s*(-?\d+(?:\.\d+)?)\s+Y:\s*(-?\d+(?:\.\d+)?)\s+Z:\s*(-?\d+(?:\.\d+)?)/i;
const accelPattern = /accel\s+deg\s+X:\s*(-?\d+(?:\.\d+)?)\s+Y:\s*(-?\d+(?:\.\d+)?)/i;
// Optional firmware timestamp prefix, e.g. "ms 12345 angle deg ...".
const tsPattern = /(?:^|\s)ms\s+(\d+)\b/i;

// Two sources from the firmware: the fused complementary-filter angle (dynamic)
// and the accelerometer-only tilt (static, drift-free but noisier).
const fused = { x: 0, y: 0, z: 0 };
const accel = { x: 0, y: 0 };
const zero = { x: 0, y: 0, z: 0 };
let mode = "static"; // "dynamic" | "static" — default to the drift-free accel estimate
let lastSrcMs = null;  // most recent firmware timestamp (ms), if the stream carries one
let lastSampleMs = -Infinity; // local clock (perf.now) of the last accel line parsed

const modeListeners = new Set();
const sampleListeners = new Set();

export function onMode(fn) {
  modeListeners.add(fn);
  return () => modeListeners.delete(fn);
}

// Per-frame sample event for high-rate time-series capture (response/slew tests).
// Fires once per accel line (the second of each angle/accel pair), so both the
// fused and accel values for that frame are fresh.
export function onSample(fn) {
  sampleListeners.add(fn);
  return () => sampleListeners.delete(fn);
}

function emitSample() {
  if (!sampleListeners.size) return;
  const s = { srcMs: lastSrcMs, accel: { x: accel.x, y: accel.y }, fused: { x: fused.x, y: fused.y, z: fused.z } };
  sampleListeners.forEach((fn) => fn(s));
}

// Direct sample injection for the radio link: telemetry packets arrive already
// parsed (no "angle deg" text lines), so the ground station pushes them here.
// Radio telemetry only carries the fused angle; it stands in for the accel tilt
// too, which keeps the display/settle machinery alive at the radio's low rate.
export function ingestSample({ srcMs, fused: f, accel: a }) {
  if (f) {
    fused.x = f.x;
    fused.y = f.y;
    if (f.z != null) fused.z = f.z;
  }
  if (a) {
    accel.x = a.x;
    accel.y = a.y;
  }
  if (srcMs != null) lastSrcMs = srcMs;
  lastSampleMs = performance.now();
  emitSample();
}

export function processLine(line) {
  const t = line.match(tsPattern);
  if (t) lastSrcMs = Number(t[1]); // prefix only; the same line still carries angle/accel

  const f = line.match(anglePattern);
  if (f) {
    fused.x = Number(f[1]);
    fused.y = Number(f[2]);
    fused.z = Number(f[3]);
    return;
  }
  const a = line.match(accelPattern);
  if (a) {
    accel.x = Number(a[1]);
    accel.y = Number(a[2]);
    lastSampleMs = performance.now();
    emitSample();
  }
}

// Milliseconds since the last accel line was parsed — used to confirm the IMU is
// actively streaming before/while a measurement-driven routine runs.
export const msSinceSample = () => performance.now() - lastSampleMs;

// Latest accelerometer-only tilt — used by autotune regardless of display mode.
export const getAccel = () => ({ x: accel.x, y: accel.y });

// Latest fused (complementary-filter) angle. Z free-integrates (heading drift).
export const getFused = () => ({ x: fused.x, y: fused.y, z: fused.z });

// Normalize an angle (deg) into [-180, 180]. The accel roll uses atan2, which
// has a branch cut at ±180; without this, a small tilt that straddles the cut
// turns into a ~360° jump and the model whips around.
export function wrapDeg(a) {
  a = ((a + 180) % 360 + 360) % 360 - 180;
  return a;
}

// The accelerometer can't sense heading, so Z always comes from the fused/gyro Z.
function currentRaw() {
  return {
    x: mode === "static" ? accel.x : fused.x,
    y: mode === "static" ? accel.y : fused.y,
    z: fused.z,
  };
}

// Zeroed reading for the active source — recomputed each frame by the display loop.
export function getTarget() {
  const r = currentRaw();
  // Wrap each zeroed difference so a reading that crosses the ±180 branch cut
  // (e.g. center sitting near 180°) yields a small angle instead of ~±360°.
  return {
    x: wrapDeg(r.x - zero.x),
    y: wrapDeg(r.y - zero.y),
    z: wrapDeg(r.z - zero.z),
  };
}

export const getMode = () => mode;

export function setMode(next) {
  mode = next;
  modeListeners.forEach((fn) => fn(mode));
}

export function toggleMode() {
  setMode(mode === "dynamic" ? "static" : "dynamic");
  return mode;
}

// Volatile snapshot of the current raw reading as the new zero. Also used
// internally by autotune for measurement framing, so it must NOT persist.
export function zeroNow() {
  const r = currentRaw();
  zero.x = r.x;
  zero.y = r.y;
  zero.z = r.z;
}

export const getZero = () => ({ ...zero });

// Apply an offset directly (e.g. one loaded from disk). Does not persist.
export function setZero(z) {
  zero.x = z.x;
  zero.y = z.y;
  zero.z = z.z;
}

// The ONLY path that writes the zero to disk — keeps autotune's internal
// zeroNow() from ever persisting. Best-effort, like tables.setTable.
export async function saveZero() {
  try {
    await fetch("/api/calibration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ zero: getZero() }),
    });
  } catch {
    // persistence is best-effort; the in-memory zero still applies
  }
}

// Restore a saved zero at startup. Overlays the persisted offset onto the
// default 0; missing/invalid data leaves the default in place.
export async function loadZero() {
  try {
    const res = await fetch("/api/calibration");
    if (!res.ok) return;
    const c = await res.json();
    if (c.zero && ["x", "y", "z"].every((k) => Number.isFinite(c.zero[k]))) setZero(c.zero);
  } catch {
    // offline / no server data — keep the default zero
  }
}

// Reset the offset to 0 and persist the reset.
export async function clearZero() {
  setZero({ x: 0, y: 0, z: 0 });
  return saveZero();
}
