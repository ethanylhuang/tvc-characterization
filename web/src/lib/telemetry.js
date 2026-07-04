// Rig telemetry store. Parses the firmware's downlink packets:
//
//   T,<seq>,<ms>,<state>,<trel>,<fx>,<fy>,<fz>,<trig_mg>,<p_us>,<y_us>,<vbat_mv>,<flags>,<rig_rssi>
//   E,<ms>,<text>
//
// and keeps: the latest snapshot, chart history, the event list, packet-loss
// stats (from the T sequence numbers), and a ground-side CSV of everything
// received (with local timestamps + our RSSI/SNR) for post-fire correlation.

import * as link from "./link.js";
import * as orientation from "./orientation.js";
import { SF_STATES } from "./constants.js";
import { toCSV, saveCSV, timestamp } from "./csv.js";

const HISTORY_MAX = 12000; // ~20 min at the 10 Hz burn rate
const EVENTS_MAX = 600;
const CSV_MAX = 100000;

const latest = {
  at: 0,          // performance.now() of last T packet
  rigMs: null,
  state: 0,
  stateName: "—",
  trelMs: null,
  fx: null, fy: null, fz: null,
  trigMg: null,
  pUs: null, yUs: null,
  vbatMv: null,
  flags: {},
  rigRssi: null,
};

const history = [];
const events = [];
const csvRows = [];
const stats = { rx: 0, lost: 0, lastSeq: null };

const changeListeners = new Set();
let notifyTimer = null;

export function onChange(fn) {
  changeListeners.add(fn);
  return () => changeListeners.delete(fn);
}

// Coalesce UI updates to ~10 Hz no matter how packets arrive.
function notify() {
  if (notifyTimer) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    changeListeners.forEach((fn) => fn());
  }, 100);
}

const decodeFlags = (bits) => ({
  imu: !!(bits & 1),
  sd: !!(bits & 2),
  logOpen: !!(bits & 4),
  biasDone: !!(bits & 8),
  planLoaded: !!(bits & 16),
  sdDropped: !!(bits & 32),
});

function pushCsv(type, t, extra) {
  if (csvRows.length >= CSV_MAX) return;
  const radio = link.getRadioStats();
  csvRows.push({
    local_time: new Date().toISOString(),
    type,
    rig_ms: t.rigMs,
    state: t.stateName,
    t_rel_ms: t.trelMs,
    fused_x_deg: t.fx,
    fused_y_deg: t.fy,
    fused_z_deg: t.fz,
    trig_mg: t.trigMg,
    p_cmd_us: t.pUs,
    y_cmd_us: t.yUs,
    vbat_mv: t.vbatMv,
    rig_rssi_dbm: t.rigRssi,
    gnd_rssi_dbm: radio.rssi,
    gnd_snr: radio.snr,
    event: extra ?? "",
  });
}

function handleTelemetry(parts) {
  if (parts.length < 14) return;
  const seq = Number(parts[1]);
  if (stats.lastSeq != null) {
    const gap = (seq - stats.lastSeq + 65536) % 65536;
    if (gap > 1 && gap < 1000) stats.lost += gap - 1;
  }
  stats.lastSeq = seq;
  stats.rx++;

  latest.at = performance.now();
  latest.rigMs = Number(parts[2]);
  latest.state = Number(parts[3]);
  latest.stateName = SF_STATES[latest.state] ?? `?${parts[3]}`;
  latest.trelMs = parts[4] === "" ? null : Number(parts[4]);
  latest.fx = Number(parts[5]);
  latest.fy = Number(parts[6]);
  latest.fz = Number(parts[7]);
  latest.trigMg = Number(parts[8]);
  latest.pUs = Number(parts[9]);
  latest.yUs = Number(parts[10]);
  latest.vbatMv = Number(parts[11]);
  latest.flags = decodeFlags(Number(parts[12]));
  latest.rigRssi = Number(parts[13]);

  // Chart the zeroed angle, same compensation as the characterization tests:
  // subtract the saved zero and wrap the difference into [-180, 180]. The
  // mounted IMU reads ~±180° about X at neutral, so the raw value flickers
  // between +180 and -180 (a 360° chart jump); zero-then-wrap keeps it small.
  // CSV rows keep the raw values.
  const zero = orientation.getZero();
  history.push({
    t: latest.at,
    rigMs: latest.rigMs,
    trelMs: latest.trelMs,
    fx: orientation.wrapDeg(latest.fx - zero.x),
    fy: orientation.wrapDeg(latest.fy - zero.y),
    trigMg: latest.trigMg,
    pUs: latest.pUs, yUs: latest.yUs,
    vbatMv: latest.vbatMv,
  });
  if (history.length > HISTORY_MAX) history.splice(0, history.length - HISTORY_MAX);

  // Over the radio there are no "angle deg" text lines — feed the IMU display
  // from telemetry instead (fused stands in for the accel tilt too).
  if (link.getTransport() === "radio") {
    orientation.ingestSample({
      srcMs: latest.rigMs,
      fused: { x: latest.fx, y: latest.fy, z: latest.fz },
      accel: { x: latest.fx, y: latest.fy },
    });
  }

  pushCsv("T", latest);
  notify();
}

function handleEvent(line) {
  const m = line.match(/^E,(\d+),(.*)$/);
  if (!m) return;
  const ev = { at: performance.now(), rigMs: Number(m[1]), text: m[2], localTime: new Date() };
  events.push(ev);
  if (events.length > EVENTS_MAX) events.splice(0, events.length - EVENTS_MAX);
  pushCsv("E", { ...latest, rigMs: ev.rigMs }, ev.text);
  notify();
}

link.on("line", (line) => {
  if (line.startsWith("T,")) handleTelemetry(line.split(","));
  else if (line.startsWith("E,")) handleEvent(line);
});

export const getLatest = () => latest;
export const getHistory = () => history;
export const getEvents = () => events;
export const getStats = () => ({ ...stats, ageMs: latest.at ? performance.now() - latest.at : null });
export const lossPct = () => (stats.rx + stats.lost > 0 ? (100 * stats.lost) / (stats.rx + stats.lost) : 0);

export function resetSession() {
  stats.rx = 0;
  stats.lost = 0;
  stats.lastSeq = null;
  history.length = 0;
  events.length = 0;
  csvRows.length = 0;
  notify();
}

export const csvRowCount = () => csvRows.length;

// Save everything received this session as a ground-station CSV in data/.
export async function saveGroundCsv(label = "ground") {
  if (!csvRows.length) throw new Error("nothing received yet");
  const columns = Object.keys(csvRows[0]);
  const name = `${label}_${timestamp()}.csv`;
  const { path } = await saveCSV(name, toCSV(columns, csvRows));
  return path;
}
