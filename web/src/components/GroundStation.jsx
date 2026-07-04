// Static-fire ground station: link + system health at a glance, the fixed
// Fire 1 / Fire 2 plans (spec-defined; view + upload + bench dry run), the
// arm/fire/abort flow, live telemetry charts, and the rig event log. Works
// over the radio (field) and over USB (full bench rehearsal — same telemetry
// packets flow both ways).
import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { useSerial } from "../hooks/useSerial.js";
import { ConnectionBar } from "./ConnectionBar.jsx";
import { StripChart } from "./StripChart.jsx";
import * as link from "../lib/link.js";
import * as telemetry from "../lib/telemetry.js";
import * as tables from "../lib/tables.js";
import * as sf from "../lib/staticfire.js";

const STATE_COLORS = {
  "—": "#666", IDLE: "#666", BIAS: "#0b5fa5", ARMED: "#c07800", FIRING: "#b00020", TAIL: "#0a7d38",
};

// 2S LiPo-ish coloring; adjust if the rig battery differs.
const vbatClass = (mv) => (mv == null || mv < 500 ? "" : mv > 7400 ? "good" : mv > 6800 ? "warn" : "bad");

const fmtAge = (ms) => (ms == null ? "—" : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);
const fmtClock = (d) => d.toTimeString().slice(0, 8);

function Tile({ k, v, cls = "", sub }) {
  return (
    <div className={`tile ${cls}`}>
      <div className="k">{k}</div>
      <div className="v">{v}</div>
      {sub && <div className="sub">{sub}</div>}
    </div>
  );
}

export function GroundStation() {
  const conn = useSerial();
  const [, bump] = useReducer((x) => x + 1, 0);
  const [fire, setFire] = useState(1);
  // Plans are fixed to the spec sequences — no in-UI editing. µs per step
  // still follow the calibrated tables/trim at render time.
  const plans = useMemo(() => sf.defaultPlans(), []);
  const [settings, setSettings] = useState({ ...sf.DEFAULT_SETTINGS });
  const [busy, setBusy] = useState(null);
  const [confirm, setConfirm] = useState(null); // "arm" | "fire"
  const [ops, setOps] = useState([]);
  const uploadedRef = useRef(null); // { fire, spec } of the last verified upload
  const savedFireEnd = useRef(0);   // rigMs of the last auto-saved log_closed event
  const confirmTimer = useRef(null);
  const abortDryRun = useRef(false);

  // Re-render on telemetry ticks (~10 Hz max) + refresh radio stats.
  useEffect(() => telemetry.onChange(bump), []);

  // Don't re-save a fire that ended before this page (re)mounted.
  useEffect(() => {
    const done = [...telemetry.getEvents()].reverse()
      .find((e) => e.text.startsWith("log_closed") || e.text.startsWith("abort"));
    if (done) savedFireEnd.current = done.rigMs;
  }, []);
  useEffect(() => {
    const t = setInterval(bump, 1000); // keep ages ticking when packets stop
    return () => clearInterval(t);
  }, []);

  // Load persisted settings once (plans are fixed, not persisted).
  useEffect(() => {
    sf.loadSaved().then((saved) => {
      if (saved?.settings) setSettings((s) => ({ ...s, ...saved.settings }));
    });
  }, []);

  // Persist settings edits (debounced, best-effort).
  useEffect(() => {
    const t = setTimeout(() => sf.save({ settings }), 600);
    return () => clearTimeout(t);
  }, [settings]);

  const t = telemetry.getLatest();
  const stats = telemetry.getStats();
  const radio = link.getRadioStats();
  const isRadio = conn.transport === "radio";
  const live = conn.connected && stats.ageMs != null && stats.ageMs < 5000;
  const stateName = live ? t.stateName : "—";

  const opsLog = (line) =>
    setOps((prev) => [...prev.slice(-199), `${fmtClock(new Date())}  ${line}`]);

  // Auto-save the ground CSV when the rig reports its log closed (fire over).
  useEffect(() => {
    const evs = telemetry.getEvents();
    const done = [...evs].reverse().find((e) => e.text.startsWith("log_closed") || e.text.startsWith("abort"));
    if (done && done.rigMs !== savedFireEnd.current && telemetry.csvRowCount() > 0) {
      savedFireEnd.current = done.rigMs;
      telemetry
        .saveGroundCsv(`ground_fire${fire}`)
        .then((path) => opsLog(`ground CSV saved → ${path}`))
        .catch((e) => opsLog(`ground CSV save failed: ${e.message}`));
    }
  }); // runs on every telemetry render; guarded by rigMs

  const plan = plans[fire];
  const compiled = sf.compilePlan(plan.steps);
  const uploaded = uploadedRef.current;
  const uploadCurrent = uploaded && uploaded.fire === fire && uploaded.spec === compiled.spec;

  const run = (key, fn) => async () => {
    if (busy) return;
    setBusy(key);
    setConfirm(null);
    try {
      await fn();
    } catch (e) {
      opsLog(`✗ ${e.message}`);
    } finally {
      setBusy(null);
    }
  };

  const doUpload = run("upload", async () => {
    opsLog(`uploading fire ${fire} plan…`);
    await sf.uploadPlan(fire, plan.steps, settings, opsLog);
    uploadedRef.current = { fire, spec: compiled.spec };
    opsLog(`✓ plan ${fire} verified on rig`);
  });

  // Two-step confirmation for the irreversible buttons.
  const confirmable = (key, label, action) => () => {
    if (confirm === key) {
      setConfirm(null);
      clearTimeout(confirmTimer.current);
      action();
      return;
    }
    setConfirm(key);
    clearTimeout(confirmTimer.current);
    confirmTimer.current = setTimeout(() => setConfirm(null), 4000);
    opsLog(`${label}: press again within 4 s to confirm`);
  };

  const doArm = confirmable("arm", "ARM", run("arm", async () => {
    telemetry.resetSession(); // fresh loss stats + CSV per attempt
    const reply = await sf.arm(fire);
    opsLog(`✓ ${reply}`);
  }));
  const doFire = confirmable("fire", "MANUAL FIRE", run("fire", async () => {
    opsLog(`✓ ${await sf.fireNow()}`);
  }));
  const doDisarm = run("disarm", async () => opsLog(`✓ ${await sf.disarm()}`));
  const doAbort = run("abort", async () => opsLog(`✓ ${await sf.abort()}`));
  const doStatus = run("status", async () => opsLog(await sf.status()));
  const doPing = run("ping", async () => {
    const t0 = performance.now();
    const r = await link.request("ping");
    opsLog(`${r.text} (rtt ${(performance.now() - t0).toFixed(0)} ms)`);
  });
  // Session SD log (tlm_###.csv) — full-rate rows while IDLE; arming a fire
  // closes it automatically, so the toggle only drives the idle case.
  const doTlog = run("tlog", async () => {
    const r = await link.request(t.flags.logOpen ? "tlog 0" : "tlog 1");
    opsLog(r.text);
  });

  const armed = ["BIAS", "ARMED", "FIRING", "TAIL"].includes(stateName);

  // Bench dry run: play the selected plan's steps through normal servo
  // commands, real timing, then recenter. No arm/ignition/logging — the
  // firmware rejects p/y unless IDLE, so this can never run during a fire.
  const doDryRun = run("dryrun", async () => {
    abortDryRun.current = false;
    const steps = [...plan.steps]
      .map((s) => ({ tMs: Math.round(Number(s.t) * 1000), axis: s.axis, us: sf.stepUs(s) }))
      .sort((a, b) => a.tMs - b.tMs);
    opsLog(`dry run plan ${fire}: ${steps.length} steps over ${(steps[steps.length - 1].tMs / 1000).toFixed(1)} s`);
    const t0 = performance.now();
    for (const s of steps) {
      if (abortDryRun.current) { opsLog("dry run stopped"); break; }
      const wait = s.tMs - (performance.now() - t0);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const r = await link.sendCmd(`${s.axis} ${s.us}`);
      if (r && r.ok === false) throw new Error(`step ${s.axis} ${s.us} → ${r.text}`);
      opsLog(`t+${(s.tMs / 1000).toFixed(1)} s  ${s.axis} → ${s.us} µs`);
    }
    const centerP = tables.commandUs("p", 0, tables.getTrim("p"));
    const centerY = tables.commandUs("y", 0, tables.getTrim("y"));
    await link.sendCmd(`p ${centerP}`);
    await link.sendCmd(`y ${centerY}`);
    opsLog(`✓ dry run done — recentered ${centerP}/${centerY} µs`);
  });
  const events = telemetry.getEvents();
  const history = telemetry.getHistory();

  return (
    <div className="ground">
      <div className="ground-left">
        <div className="group" style={{ borderTop: "none", paddingTop: 0 }}>
          <h2>Link</h2>
          <ConnectionBar {...conn} />
        </div>

        <div className="state-banner" style={{ background: STATE_COLORS[stateName] }}>
          <span className={stateName === "ARMED" || stateName === "FIRING" ? "pulse" : ""}>{stateName}</span>
          {t.trelMs != null && live && <span className="trel">t+{(t.trelMs / 1000).toFixed(2)} s</span>}
        </div>

        <div className="tiles">
          <Tile k="Telemetry" v={live ? fmtAge(stats.ageMs) : "—"} cls={live ? (stats.ageMs < 2500 ? "good" : "warn") : "bad"}
                sub={`${stats.rx} pkts · ${telemetry.lossPct().toFixed(1)}% loss`} />
          <Tile k="RSSI gnd/rig" v={isRadio ? `${radio.rssi ?? "—"} / ${live ? t.rigRssi : "—"}` : "USB"}
                sub={isRadio ? `SNR ${radio.snr ?? "—"}` : "wired"} />
          <Tile k="IMU" v={live ? (t.flags.imu ? "OK" : "FAIL") : "—"} cls={live ? (t.flags.imu ? "good" : "bad") : ""} />
          <Tile k="SD card" v={live ? (t.flags.sd ? "OK" : "MISSING") : "—"} cls={live ? (t.flags.sd ? "good" : "bad") : ""}
                sub={live && t.flags.logOpen ? (t.flags.sdDropped ? "logging ⚠ drops" : "logging ●") : "idle"} />
          <Tile k="Gyro bias" v={live ? (t.flags.biasDone ? "DONE" : armed ? "measuring…" : "—") : "—"}
                cls={live && t.flags.biasDone ? "good" : ""} />
          <Tile k="Battery" v={live && t.vbatMv >= 500 ? `${(t.vbatMv / 1000).toFixed(2)} V` : "n/a"}
                cls={live ? vbatClass(t.vbatMv) : ""} />
          <Tile k="Trigger" v={live ? `${t.trigMg} mg` : "—"}
                cls={live && stateName === "ARMED" ? (t.trigMg < settings.trig_mg ? "good" : "bad") : ""}
                sub={`fires at ${settings.trig_mg} mg${settings.trig_mode ? "" : " (manual only)"}`} />
          <Tile k="Servos" v={live ? `${t.pUs} / ${t.yUs}` : "—"} sub="pitch / yaw µs" />
        </div>

        <div className="group">
          <h2>Fire plan</h2>
          <div className="row">
            {[1, 2].map((n) => (
              <button key={n} className={fire === n ? "" : "secondary"} disabled={!!busy || armed} onClick={() => setFire(n)}>
                Fire {n}
              </button>
            ))}
          </div>
          <table className="steps">
            <thead>
              <tr><th>t (s)</th><th>axis</th><th>deg</th><th>µs</th></tr>
            </thead>
            <tbody>
              {plan.steps.map((s, i) => (
                <tr key={i}>
                  <td>{Number(s.t).toFixed(1)}</td>
                  <td>{s.axis === "p" ? "X (pitch)" : "Y (yaw)"}</td>
                  <td>{s.deg}</td>
                  <td className="us">{sf.stepUs(s)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row">
            <button className="secondary" disabled={!conn.connected || !!busy || armed} onClick={doUpload}>
              {busy === "upload" ? "Uploading…" : uploadCurrent ? "Upload ✓ (re-send)" : "Upload plan"}
            </button>
            <button
              className="secondary"
              disabled={!conn.connected || (!!busy && busy !== "dryrun") || armed}
              onClick={() => (busy === "dryrun" ? (abortDryRun.current = true) : doDryRun())}
            >
              {busy === "dryrun" ? "Stop dry run" : `Run plan ${fire} now`}
            </button>
          </div>
          <div className="status">
            plan {fire}: {compiled.count} steps, ends t+{(compiled.endMs / 1000).toFixed(1)} s
            {uploadCurrent ? " — verified on rig" : " — not uploaded yet"}
          </div>

          <details>
            <summary className="status">Trigger & timing settings</summary>
            {[
              ["bias_ms", "Bias window (ms)"],
              ["tail_ms", "Log tail after t0 (ms)"],
              ["trig_mg", "Ignition threshold (mg)"],
              ["trig_n", "Debounce (samples)"],
            ].map(([key, label]) => (
              <div className="field" key={key}>
                <label>{label}</label>
                <input type="number" value={settings[key]} disabled={armed}
                       onChange={(e) => setSettings((s) => ({ ...s, [key]: Number(e.target.value) }))} />
              </div>
            ))}
            <div className="field">
              <label>Ignition detect</label>
              <select value={settings.trig_mode} disabled={armed}
                      onChange={(e) => setSettings((s) => ({ ...s, trig_mode: Number(e.target.value) }))}>
                <option value={1}>Auto (accelerometer)</option>
                <option value={0}>Manual FIRE button only</option>
              </select>
            </div>
          </details>
        </div>

        <div className="group">
          <h2>Sequence control</h2>
          <div className="row">
            <button className="btn-arm" disabled={!conn.connected || !!busy || !uploadCurrent || armed} onClick={doArm}>
              {confirm === "arm" ? "CONFIRM ARM" : `ARM fire ${fire}`}
            </button>
            <button className="btn-fire" disabled={!conn.connected || !!busy || !["ARMED", "BIAS"].includes(stateName)} onClick={doFire}>
              {confirm === "fire" ? "CONFIRM FIRE" : "FIRE (manual t0)"}
            </button>
          </div>
          <div className="row">
            <button className="secondary" disabled={!conn.connected || !!busy || !["BIAS", "ARMED"].includes(stateName)} onClick={doDisarm}>
              Disarm
            </button>
            <button className="btn-abort" disabled={!conn.connected} onClick={doAbort}>
              ABORT
            </button>
          </div>
          <div className="row">
            <button className="secondary" disabled={!conn.connected || !!busy} onClick={doPing}>Ping</button>
            <button className="secondary" disabled={!conn.connected || !!busy} onClick={doStatus}>Rig status</button>
            <button className="secondary" disabled={!conn.connected || !!busy || armed} onClick={doTlog}>
              {live && t.flags.logOpen && !armed ? "Stop session log" : "Start session log"}
            </button>
          </div>
          {ops.length > 0 && <pre className="out">{ops.join("\n")}</pre>}
        </div>
      </div>

      <div className="ground-right">
        <StripChart title="Gimbal angle (fused, zeroed)" unit="°" data={history} windowS={60}
                    series={[{ key: "fx", label: "X", color: "#0b5fa5" }, { key: "fy", label: "Y", color: "#b00020" }]} />
        <StripChart title="Servo command" unit=" µs" data={history} windowS={60}
                    series={[{ key: "pUs", label: "pitch", color: "#0b5fa5" }, { key: "yUs", label: "yaw", color: "#b00020" }]} />
        <StripChart title="Ignition metric ||a|−1g|" unit=" mg" data={history} windowS={60} hline={Number(settings.trig_mg) || null}
                    series={[{ key: "trigMg", label: "metric", color: "#c07800" }]} />
        <div className="group" style={{ flex: 1, minHeight: 120 }}>
          <h2>
            Rig events
            <button className="secondary evt-save" disabled={!telemetry.csvRowCount()}
                    onClick={run("csv", async () => opsLog(`ground CSV saved → ${await telemetry.saveGroundCsv(`ground_fire${fire}`)}`))}>
              Save ground CSV ({telemetry.csvRowCount()} rows)
            </button>
          </h2>
          <pre className="out events-out">
            {[...events].reverse().map((e) => `${fmtClock(e.localTime)}  [${(e.rigMs / 1000).toFixed(1)}s]  ${e.text}`).join("\n") || "no events yet"}
          </pre>
        </div>
      </div>
    </div>
  );
}
