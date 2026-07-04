// CSV formatting + saving captured rows to the server's data/ folder.

function fmt(v) {
  if (v == null) return "";
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return "";
    return Number.isInteger(v) ? String(v) : v.toFixed(3);
  }
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCSV(columns, rows) {
  const head = columns.join(",");
  const body = rows.map((r) => columns.map((c) => fmt(r[c])).join(",")).join("\n");
  return `${head}\n${body}\n`;
}

// POST the CSV to the dev/preview server, which writes it under data/ (or under
// data/<subdir>/ when a run folder is given, e.g. a full-suite run).
export async function saveCSV(name, content, subdir) {
  const res = await fetch("/api/save", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, content, ...(subdir ? { subdir } : {}) }),
  });
  if (!res.ok) throw new Error(`save failed (${res.status})`);
  return res.json(); // { ok, path }
}

// Filesystem-safe timestamp for filenames, e.g. 2026-06-24_01-23-45.
export function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").replace(/-\d+Z$/, "");
}
