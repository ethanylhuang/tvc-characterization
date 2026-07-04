// Static-fire plan model + the arm-day command flows.
//
// Plans are edited in gimbal DEGREES (what the test design speaks) and
// resolved to raw microseconds with the CURRENT calibrated tables + trim at
// upload time — the firmware never guesses the deg→µs mapping. A checksum
// computed the same way on both ends verifies the upload byte-for-byte.

import { FIRE_DEFAULTS } from "./constants.js";
import * as tables from "./tables.js";
import * as link from "./link.js";

// Runtime-tunable firmware settings mirrored in the UI (sf set <key> <val>).
export const DEFAULT_SETTINGS = {
  bias_ms: 8000,     // gyro-bias stillness window (spec: >= 5 s)
  tail_ms: 10000,    // logging continues this long past t0
  trig_mg: 350,      // ignition threshold: | |a| - 1 g | in milli-g
  trig_n: 3,         // consecutive samples over threshold (~29 ms at 104 Hz)
  trig_mode: 1,      // 1 = auto accel detect, 0 = manual "FIRE" only
};

export const defaultPlans = () => ({
  1: { A: 4, steps: FIRE_DEFAULTS[1](4) },
  2: { A: 4, steps: FIRE_DEFAULTS[2](4) },
});

// Resolve one step to the raw pulse the firmware will command.
export const stepUs = (step) => tables.commandUs(step.axis, step.deg, tables.getTrim(step.axis));

// Firmware plan string + the matching checksum (see staticfire.cpp).
export function compilePlan(steps) {
  const sorted = [...steps]
    .map((s) => ({ tMs: Math.round(Number(s.t) * 1000), axis: s.axis, us: stepUs(s) }))
    .sort((a, b) => a.tMs - b.tMs);
  let ck = 0;
  for (const s of sorted) {
    ck = (ck + s.tMs * 31 + s.us * 7 + s.axis.charCodeAt(0)) & 0xffff;
  }
  return {
    spec: sorted.map((s) => `${s.tMs}:${s.axis}:${s.us}`).join(","),
    ck,
    endMs: sorted.length ? sorted[sorted.length - 1].tMs : 0,
    count: sorted.length,
  };
}

async function must(cmd) {
  const r = await link.request(cmd);
  if (!r.ok) throw new Error(`${cmd} → ${r.text}`);
  return r.text;
}

// Push center trim, tunables, and the step plan; verify the firmware's
// checksum echo. Call with the rig IDLE.
export async function uploadPlan(fire, steps, settings, onLog = () => {}) {
  const centerP = tables.commandUs("p", 0, tables.getTrim("p"));
  const centerY = tables.commandUs("y", 0, tables.getTrim("y"));
  onLog(`center ${centerP}/${centerY} µs`);
  await must(`sf center ${centerP} ${centerY}`);

  for (const [key, val] of Object.entries(settings)) {
    await must(`sf set ${key} ${Math.round(val)}`);
  }

  const plan = compilePlan(steps);
  if (!plan.count) throw new Error("plan has no steps");
  onLog(`plan ${fire}: ${plan.count} steps, ends t+${(plan.endMs / 1000).toFixed(1)} s`);
  const reply = await must(`sf plan ${fire} ${plan.spec}`);
  if (!reply.includes(`ck=${plan.ck}`)) {
    throw new Error(`plan checksum mismatch (sent ck=${plan.ck}, rig said "${reply}")`);
  }
  onLog(`verified ${reply.replace(/^ok\s*/, "")}`);
  return plan;
}

export const arm = (fire) => must(`sf arm ${fire}`);
export const fireNow = () => must("sf fire");
export const disarm = () => must("sf disarm");
export const abort = () => must("sf abort");
export const status = () => must("sf status");

// ---- Persistence (data/staticfire.json via the vite plugin) ----

export async function loadSaved() {
  try {
    const res = await fetch("/api/staticfire");
    if (!res.ok) return null;
    const saved = await res.json();
    return saved && typeof saved === "object" ? saved : null;
  } catch {
    return null;
  }
}

export async function save(state) {
  try {
    await fetch("/api/staticfire", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(state),
    });
  } catch {
    // best-effort, same as tables.js
  }
}
