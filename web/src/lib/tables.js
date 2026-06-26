// Lookup tables + gimbal-command math + persistence. Holds the current tables,
// converts a commanded gimbal angle (+ trim) into microseconds, and saves/loads
// tuned tables via the /api/tables endpoint.

import { MIN_PULSE_US, MAX_PULSE_US, DEFAULT_TABLES, clamp } from "./constants.js";

const changeListeners = new Set();
const INV = { p: invert(DEFAULT_TABLES.p), y: invert(DEFAULT_TABLES.y) };

// Servo trim (the 0° pulse) per axis, in raw µs. null ⇒ fall back to the table's
// own center. Shared, persisted state so the manual trim field and the autotrim
// routine read/write one source of truth (see trimCenter/getTrim/setTrim below).
const trim = { p: null, y: null };
const trimListeners = new Set();

function invert(table) {
  return table
    .map(([us, deg]) => ({ us, deg }))
    .sort((a, b) => a.deg - b.deg);
}

function usForDeflection(inv, deg) {
  const lo = inv[0];
  const hi = inv[inv.length - 1];
  deg = clamp(deg, lo.deg, hi.deg);
  for (let i = 0; i < inv.length - 1; i++) {
    const a = inv[i];
    const b = inv[i + 1];
    if (deg >= a.deg && deg <= b.deg) {
      const f = b.deg === a.deg ? 0 : (deg - a.deg) / (b.deg - a.deg);
      return a.us + f * (b.us - a.us);
    }
  }
  return hi.us;
}

export function onChange(fn) {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

const emitChange = () => changeListeners.forEach((fn) => fn());

// Trim changes don't affect the table ranges, so they get their own channel
// (separate from onChange, which drives useTableRanges).
export function onTrimChange(fn) {
  trimListeners.add(fn);
  return () => trimListeners.delete(fn);
}

const emitTrim = () => trimListeners.forEach((fn) => fn());

// The table's own 0° pulse — the default trim when none has been set (1605/1640).
export const trimCenter = (code) => Math.round(usForDeflection(INV[code], 0));

export function getTrim(code) {
  return Number.isFinite(trim[code]) ? trim[code] : trimCenter(code);
}

// Set a trim (raw µs) and, by default, persist it. clears to the table center
// when given a non-finite value.
export function setTrim(code, us, persist = true) {
  const v = Math.round(Number(us));
  trim[code] = Number.isFinite(v) ? clamp(v, MIN_PULSE_US, MAX_PULSE_US) : null;
  emitTrim();
  if (persist) saveTrim();
}

async function saveTrim() {
  try {
    await fetch("/api/calibration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ trim: { p: getTrim("p"), y: getTrim("y") } }),
    });
  } catch {
    // best-effort; the in-memory trim still applies
  }
}

// Restore saved trim at startup.
export async function loadTrim() {
  try {
    const res = await fetch("/api/calibration");
    if (!res.ok) return;
    const c = await res.json();
    if (c.trim) {
      for (const code of ["p", "y"]) {
        if (Number.isFinite(c.trim[code])) trim[code] = Math.round(c.trim[code]);
      }
      emitTrim();
    }
  } catch {
    // offline / no server data — keep table-center defaults
  }
}

export function getRanges() {
  const range = (code) => {
    const inv = INV[code];
    return { min: inv[0].deg, max: inv[inv.length - 1].deg };
  };
  return { p: range("p"), y: range("y") };
}

// Commanded gimbal angle (deg) + neutral trim (µs) -> pulse width. Trim is the
// 0 deg pulse; the table curve is re-centered onto it. Empty trim falls back to
// the table's own center so a cleared field can't slam the servo to the minimum.
export function commandUs(code, angleStr, trimStr) {
  const angle = Number(angleStr) || 0;
  const center = usForDeflection(INV[code], 0);
  const trimVal = Number(trimStr);
  const trim = Number.isFinite(trimVal) && trimStr !== "" ? trimVal : center;
  const us = Math.round(usForDeflection(INV[code], angle) - center + trim);
  return clamp(us, MIN_PULSE_US, MAX_PULSE_US);
}

export const rawUs = (value) => clamp(Math.round(Number(value)), MIN_PULSE_US, MAX_PULSE_US);

function applyTable(code, points) {
  INV[code] = invert(points);
  emitChange();
}

// Apply a [[us, deg], ...] table immediately and (by default) persist it so it
// survives reloads. Called by the autotune routine.
export async function setTable(code, points, persist = true) {
  applyTable(code, points);
  if (!persist) return;
  try {
    await fetch("/api/tables", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code, points }),
    });
  } catch {
    // persistence is best-effort; the in-memory table still applies
  }
}

// Overlay any server-saved tables onto the built-in defaults at startup.
export async function loadTables() {
  try {
    const res = await fetch("/api/tables");
    if (!res.ok) return;
    const saved = await res.json();
    for (const code of ["p", "y"]) {
      if (Array.isArray(saved[code]) && saved[code].length >= 2) applyTable(code, saved[code]);
    }
  } catch {
    // offline / no server data — keep defaults
  }
}
