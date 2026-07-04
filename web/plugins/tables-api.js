// Vite middleware plugin: persists the auto-tuned lookup tables to data/tables.json
// (GET/POST /api/tables) and saves characterization CSVs under data/ (POST /api/save).
// Active in both `vite dev` and `vite preview` so saving works either way.
import fs from "node:fs";
import path from "node:path";

// web/plugins -> project-root/data/
const DATA_DIR = path.resolve(import.meta.dirname, "../../data");
const DATA_FILE = path.join(DATA_DIR, "tables.json");
const CAL_FILE = path.join(DATA_DIR, "calibration.json");
const SF_FILE = path.join(DATA_DIR, "staticfire.json");

// Pulse-width bounds, mirrored from web/src/lib/constants.js, for server-side
// defense-in-depth when persisting trim.
const MIN_PULSE_US = 555;
const MAX_PULSE_US = 2600;
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

function readTables() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  } catch {
    return {};
  }
}

function readCalibration() {
  try {
    return JSON.parse(fs.readFileSync(CAL_FILE, "utf8"));
  } catch {
    return {};
  }
}

// Persist the IMU zero offset and/or servo trim. Read-merge-write so saving one
// sub-object never clobbers the other. Clients always send complete sub-objects.
function saveCalibration(req, res) {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 10000) req.destroy();
  });
  req.on("end", () => {
    try {
      const { zero, trim } = JSON.parse(body || "{}");
      const patch = {};
      if (zero !== undefined) {
        if (!["x", "y", "z"].every((k) => Number.isFinite(zero[k]))) {
          throw new Error("zero must have finite x, y, z");
        }
        patch.zero = { x: zero.x, y: zero.y, z: zero.z };
      }
      if (trim !== undefined) {
        if (!["p", "y"].every((k) => Number.isFinite(trim[k]))) {
          throw new Error("trim must have finite p, y");
        }
        patch.trim = {
          p: clamp(Math.round(trim.p), MIN_PULSE_US, MAX_PULSE_US),
          y: clamp(Math.round(trim.y), MIN_PULSE_US, MAX_PULSE_US),
        };
      }
      const cal = { ...readCalibration(), ...patch };
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(CAL_FILE, JSON.stringify(cal, null, 2));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: false, error: error.message }));
    }
  });
}

// Save an arbitrary text file (a characterization CSV) under data/.
function saveFile(req, res) {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 5_000_000) req.destroy();
  });
  req.on("end", () => {
    try {
      const { name, content, subdir } = JSON.parse(body || "{}");
      if (typeof name !== "string" || typeof content !== "string") {
        throw new Error("expected { name, content }");
      }
      const safe = path.basename(name).replace(/[^A-Za-z0-9._-]/g, "_");
      if (!/\.csv$/.test(safe)) throw new Error("name must end in .csv");
      // Optional dated run folder (a full-suite run): sanitize it the same way as
      // the filename so it can't escape data/, then nest the CSV under it.
      const safeSub = subdir ? path.basename(String(subdir)).replace(/[^A-Za-z0-9._-]/g, "_") : "";
      const dir = safeSub ? path.join(DATA_DIR, safeSub) : DATA_DIR;
      const file = path.join(dir, safe);
      if (!path.resolve(file).startsWith(DATA_DIR)) throw new Error("invalid path");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, content);
      const rel = safeSub ? `data/${safeSub}/${safe}` : `data/${safe}`;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, path: rel }));
    } catch (error) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: false, error: error.message }));
    }
  });
}

// Persist the static-fire plans/settings (an opaque JSON blob owned by the
// ground station page — same best-effort pattern as tables/calibration).
function saveStaticfire(req, res) {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
    if (body.length > 100000) req.destroy();
  });
  req.on("end", () => {
    try {
      const state = JSON.parse(body || "{}");
      if (!state || typeof state !== "object" || Array.isArray(state)) {
        throw new Error("expected a JSON object");
      }
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(SF_FILE, JSON.stringify(state, null, 2));
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    } catch (error) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: false, error: error.message }));
    }
  });
}

function middleware(req, res, next) {
  if (req.url.startsWith("/api/save") && req.method === "POST") {
    return saveFile(req, res);
  }
  if (req.url.startsWith("/api/staticfire")) {
    if (req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      try {
        res.end(fs.readFileSync(SF_FILE, "utf8"));
      } catch {
        res.end("{}");
      }
      return;
    }
    if (req.method === "POST") return saveStaticfire(req, res);
    return next();
  }
  if (req.url.startsWith("/api/calibration")) {
    if (req.method === "GET") {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify(readCalibration()));
      return;
    }
    if (req.method === "POST") return saveCalibration(req, res);
    return next();
  }
  if (!req.url.startsWith("/api/tables")) return next();

  if (req.method === "GET") {
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(readTables()));
    return;
  }

  if (req.method === "POST") {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 100000) req.destroy();
    });
    req.on("end", () => {
      try {
        const { code, points } = JSON.parse(body || "{}");
        if (!code || !Array.isArray(points)) throw new Error("expected { code, points }");
        const tables = readTables();
        tables[code] = points;
        fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
        fs.writeFileSync(DATA_FILE, JSON.stringify(tables, null, 2));
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: true }));
      } catch (error) {
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: error.message }));
      }
    });
    return;
  }

  next();
}

export function tablesApi() {
  return {
    name: "tvc-tables-api",
    configureServer(server) {
      server.middlewares.use(middleware);
    },
    configurePreviewServer(server) {
      server.middlewares.use(middleware);
    },
  };
}
