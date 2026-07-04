// Parse a folder of characterization CSVs into a structured "run" for the
// data-analysis dashboard. A run is one folder; within it we keep the LATEST
// file per (test, axis) — matching analysis/analyze.py's latest() behaviour, so
// pointing at a flat data/ dir with many timestamps still yields one clean set.

const NAME_RE = /^([a-z]+)_([py])_(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})\.csv$/;

// Minimal CSV parse: the rig writes plain numeric/identifier cells (csv.js only
// quotes on [",\n], which never occurs in these columns), so a split is enough.
// Numeric-looking cells become numbers; everything else stays a string.
function parseCSV(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.length > 0);
  if (!lines.length) return [];
  const cols = lines[0].split(",");
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split(",");
    const row = {};
    for (let c = 0; c < cols.length; c++) {
      const v = cells[c];
      if (v === "" || v === undefined) row[cols[c]] = null;
      else {
        const n = Number(v);
        row[cols[c]] = Number.isNaN(n) ? v : n;
      }
    }
    rows.push(row);
  }
  return rows;
}

// Build a run from a FileList (a webkitdirectory pick). Returns:
//   { name, tests: { <test>: { p: rows[], y: rows[], stamp } } }
export async function parseRun(fileList) {
  const files = Array.from(fileList).filter((f) => /\.csv$/i.test(f.name));
  // Keep only the newest file per (test, axis) by its timestamp in the name.
  const latest = new Map(); // `${test}_${axis}` -> { file, stamp }
  let folder = "";
  for (const f of files) {
    const rel = f.webkitRelativePath || f.name;
    if (!folder) folder = rel.includes("/") ? rel.split("/")[0] : "";
    const m = NAME_RE.exec(f.name);
    if (!m) continue;
    const [, test, axis, stamp] = m;
    const key = `${test}_${axis}`;
    const prev = latest.get(key);
    if (!prev || stamp > prev.stamp) latest.set(key, { file: f, test, axis, stamp });
  }

  const tests = {};
  for (const { file, test, axis, stamp } of latest.values()) {
    const rows = parseCSV(await file.text());
    (tests[test] ||= {})[axis] = rows;
    tests[test].stamp = stamp;
  }
  return { name: folder || "run", tests };
}

// Tests we know how to chart, in display order, with friendly titles.
export const TEST_ORDER = ["repeatability", "hysteresis", "response", "deadband", "slew", "coupling"];
export const TEST_LABELS = {
  repeatability: "Repeatability",
  hysteresis: "Hysteresis",
  response: "Response time",
  deadband: "Deadband",
  slew: "Max slew",
  coupling: "Cross-axis coupling",
};
export const AXIS_LABELS = { p: "Pitch", y: "Yaw" };
