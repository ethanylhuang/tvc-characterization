// Build Plotly traces for each test, overlaying every loaded run on shared axes.
// Each (run × sub-series) is its own trace so it toggles independently in the
// legend; traces are grouped by run (legendgroup) so a whole run toggles too.
// Colours/styling are left to Plotly's defaults to stay clean and minimal.

import { AXIS_LABELS } from "./parse.js";

const sortBy = (rows, k) => [...rows].sort((a, b) => a[k] - b[k]);
const groupBy = (rows, k) => {
  const m = new Map();
  for (const r of rows) {
    const key = r[k];
    if (!m.has(key)) m.set(key, []);
    m.get(key).push(r);
  }
  return m;
};
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);

// When more than one run is loaded, prefix series names with the run and group
// them in the legend. With a single run the legend stays uncluttered.
function lg(name, run, multi) {
  if (!multi) return { name };
  return { name: `${name}`, legendgroup: run, legendgrouptitle: { text: run } };
}

// Normalize a transient capture: subtract the pre-step baseline and shift time
// so the commanded step sits at t=0 (matches analyze.py's step-response view).
function normTransient(rows, tKey = "t_ms", vKey = "along_deg", stepMs = 200) {
  const s = sortBy(rows.filter((r) => r[tKey] != null && r[vKey] != null), tKey);
  const pre = s.filter((r) => r[tKey] < stepMs - 20).map((r) => r[vKey]);
  const base = pre.length ? mean(pre) : s[0]?.[vKey] ?? 0;
  return {
    x: s.map((r) => (r[tKey] - stepMs) / 1000),
    y: s.map((r) => r[vKey] - base),
  };
}

// ---- per-test trace builders: (rows, runName, multi) -> trace[] -------------

function repeatability(rows, run, multi) {
  const pts = rows.filter((r) => r.setpoint_us != null && r.along_deg != null);
  const g = groupBy(pts, "setpoint_us");
  const sps = [...g.keys()].sort((a, b) => a - b);
  const meanLine = sps.map((sp) => mean(g.get(sp).map((r) => r.along_deg)));
  return [
    { x: pts.map((r) => r.setpoint_us), y: pts.map((r) => r.along_deg), mode: "markers",
      type: "scattergl", marker: { size: 5, opacity: 0.55 }, ...lg(`${run} · trials`, run, multi) },
    { x: sps, y: meanLine, mode: "lines+markers", type: "scatter",
      ...lg(`${run} · mean`, run, multi) },
  ];
}

function hysteresis(rows, run, multi) {
  return ["up", "down"].map((dir) => {
    const s = sortBy(rows.filter((r) => r.direction === dir && r.along_deg != null), "us");
    return { x: s.map((r) => r.us), y: s.map((r) => r.along_deg), mode: "lines",
      type: "scatter", line: dir === "down" ? { dash: "dash" } : {},
      ...lg(`${dir === "up" ? "increasing µs" : "decreasing µs"}`, run, multi) };
  });
}

function response(rows, run, multi) {
  const samples = rows.filter((r) => r.kind === "sample");
  const steps = [...groupBy(samples, "step_id").entries()].sort((a, b) => a[0] - b[0]);
  return steps.map(([id, srows]) => {
    const { x, y } = normTransient(srows);
    const to = srows[0]?.to_us;
    return { x, y, mode: "lines", type: "scattergl",
      ...lg(`step ${id} → ${to} µs`, run, multi) };
  });
}

function deadband(rows, run, multi) {
  const valid = rows.filter((r) => r.delta_us != null && r.d_along_deg != null);
  const bases = [...groupBy(valid, "base_us").entries()].sort((a, b) => a[0] - b[0]);
  const traces = bases.map(([base, brows]) => {
    const s = sortBy(brows, "delta_us");
    return { x: s.map((r) => r.delta_us), y: s.map((r) => r.d_along_deg),
      mode: "lines+markers", type: "scatter", ...lg(`base ${base} µs`, run, multi) };
  });
  // 3σ detection threshold (median noise across the run).
  const sigmas = valid.map((r) => r.noise_sigma_deg).filter((v) => v != null);
  if (sigmas.length) {
    const thr = 3 * sortBy(sigmas.map((v) => ({ v })), "v")[Math.floor(sigmas.length / 2)].v;
    const xs = valid.map((r) => r.delta_us);
    const lo = Math.min(...xs), hi = Math.max(...xs);
    traces.push({ x: [lo, hi], y: [thr, thr], mode: "lines", type: "scatter",
      line: { dash: "dot" }, ...lg("3σ noise", run, multi) });
  }
  return traces;
}

function slew(rows, run, multi) {
  const samples = rows.filter((r) => r.kind === "sample");
  const byRun = groupBy(samples, "direction");
  const traces = [];
  for (const dir of ["up", "down"]) {
    const drows = byRun.get(dir) || [];
    for (const [rep, rrows] of [...groupBy(drows, "rep").entries()].sort((a, b) => a[0] - b[0])) {
      const { x, y } = normTransient(rrows);
      traces.push({ x, y, mode: "lines", type: "scattergl",
        line: dir === "down" ? { dash: "dash" } : {},
        ...lg(`${dir} · rep ${rep}`, run, multi) });
    }
  }
  return traces;
}

function coupling(rows, run, multi) {
  const s = sortBy(rows.filter((r) => r.us != null), "us");
  return [
    { x: s.map((r) => r.us), y: s.map((r) => r.along_swept_deg), mode: "lines",
      type: "scatter", ...lg("swept axis", run, multi) },
    { x: s.map((r) => r.us), y: s.map((r) => r.resid_cross_deg), mode: "lines",
      type: "scatter", line: { dash: "dash" }, ...lg("cross axis", run, multi) },
  ];
}

const BUILDERS = { repeatability, hysteresis, response, deadband, slew, coupling };

// Axis titles per (test, axis-of-plot). x is the commanded input or time.
const AXIS_TITLES = {
  repeatability: { x: "commanded µs", y: "deflection (deg)" },
  hysteresis: { x: "commanded µs", y: "deflection (deg)" },
  response: { x: "time since step (s)", y: "deflection from start (deg)" },
  deadband: { x: "Δ command (µs)", y: "|Δ deflection| (deg)" },
  slew: { x: "time since step (s)", y: "deflection from start (deg)" },
  coupling: { x: "commanded µs", y: "deflection (deg)" },
};

// For a given test + IMU axis (p/y), gather traces across all runs and a layout.
export function buildChart(test, imuAxis, runs) {
  const builder = BUILDERS[test];
  const present = runs.filter((r) => r.tests[test]?.[imuAxis]?.length);
  if (!builder || !present.length) return null;
  const multi = present.length > 1;
  const data = present.flatMap((r) => builder(r.tests[test][imuAxis], r.name, multi));
  const titles = AXIS_TITLES[test];
  const layout = {
    title: { text: AXIS_LABELS[imuAxis], font: { size: 13 } },
    xaxis: { title: { text: titles.x } },
    yaxis: { title: { text: titles.y } },
    margin: { l: 55, r: 16, t: 34, b: 44 },
    legend: { font: { size: 10 }, groupclick: "toggleitem" },
    hovermode: "closest",
  };
  return { data, layout };
}
