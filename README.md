# TVC characterization

Combined thrust-vector-control + IMU rig on a single Teensy 4.1, driven from one
web interface over either link:

- **USB serial** (115200 baud) — bench work: servo commands, IMU stream, autotune,
  the full characterization suite.
- **LoRa radio** (2× REYAX RYLR998) — field work: the same command protocol
  wirelessly, plus live telemetry, a system-health panel, and the on-board
  **static-fire sequencer** (Fire 1 / Fire 2) with full-rate logging to the
  Teensy 4.1's built-in SD card.

## Layout

Firmware (PlatformIO) at the root; the web app is a React + Vite project in `web/`.

```
platformio.ini             Teensy 4.1 build config
src/
  main.cpp                 glue: servos (pitch=5, yaw=6), ISM330DHCX IMU, command
                           dispatch (USB + radio), telemetry, battery sense
  config.h                 pins, radio parameters, static-fire defaults (one place)
  radio.{h,cpp}            RYLR998 AT driver: config state machine, paced TX queue,
                           length-based +RCV parsing, RSSI/SNR
  staticfire.{h,cpp}       arm/fire lifecycle: gyro-bias cal, accel ignition detect,
                           step-plan executor, sync LED, post-burn bias re-check
  sdlog.{h,cpp}            SD logging: pre-allocated CSV, RAM ring buffer, deferred
                           sync during the burn, log ls/cat/rm
data/                      tables.json + characterization CSVs (created at runtime)
web/
  package.json             React + Vite project
  vite.config.js           dev/preview server config
  plugins/tables-api.js    Vite middleware: /api/tables, /api/calibration,
                           /api/staticfire, /api/save (CSV)
  index.html               Vite entry
  src/
    main.jsx               React entry + routes (#/ testing, #/ground, #/analysis)
    App.jsx                testing-page layout + wiring
    styles.css
    lib/                   framework-agnostic logic
      constants.js         constants, default tables, RADIO config, fire-plan specs
      serial.js            Web Serial (USB) connect/disconnect/send + line events
      lora.js              Web Serial driver for the laptop-side RYLR998
      link.js              active-transport mux + reliable "!seq"/"@seq" commands
      telemetry.js         T/E packet parsing, history, events, loss stats, ground CSV
      staticfire.js        fire-plan model, deg→µs compilation, upload/arm flows
      orientation.js       IMU angle store, tracking mode, sample events
      tables.js            lookup tables, gimbal-command math, persistence
      measure.js           shared measurement primitives (settle, projection, capture)
      autotune.js          automated lookup-table characterization
      characterize.js      the six mount-characterization tests
      csv.js               CSV formatting + save-to-data/
    hooks/                 useSerial / useTableRanges / useOrientationDisplay
    components/            ConnectionBar, ServoPanel, AutoTune, ImuPanel, Characterize,
                           GroundStation, StripChart, Stage, NumberField
```

## Firmware

```
pio run                # compile
pio run -t upload      # flash the Teensy
pio device monitor     # view the serial stream
```

### Command protocol (USB and radio)

- `p <us>` / `y <us>` — set pitch/yaw servo pulse width (µs). Rejected while a
  static fire owns the servos (BIAS/ARMED/FIRING/TAIL).
- `r <ms>` — USB streaming period (5–1000 ms; default 50).
- `ping` → `pong <ms> <state> <fw>` — link check with round-trip timing.
- `vbat` → battery millivolts. `telem <0|1>` — telemetry on/off.
- `sf plan <1|2> <t_ms:axis:us,...>` — upload a fire plan (verified by checksum).
- `sf center <p_us> <y_us>` — neutral pulses (the web sends its calibrated trim).
- `sf set <key> <val>` — `bias_ms tail_ms arm_to_ms trig_mg trig_n trig_mode`.
- `sf get` / `sf status` — config / full status line.
- `sf arm <1|2>` · `sf fire` (manual t0) · `sf disarm` · `sf abort`.
- `tlog <1|0>` — session SD log (`tlm_###.csv`, same CSV schema as fire logs):
  full-rate IMU/servo rows outside a fire (bench characterization, field
  checkout). IDLE only; arming a fire closes it automatically.
- `log ls` / `log cat <name>` / `log rm <name>` — SD maintenance, **USB only**
  (`cat` dumps between `----BEGIN <name>----` / `----END----` markers; IDLE only).

Any command may be wrapped as `!<seq> <cmd>`; the reply comes back as
`@<seq> ok|err ...` and a retransmitted seq replays the cached reply without
re-executing — that is what makes retries over a lossy radio link safe. The
ground station wraps everything it sends this way.

Continuous output:

- USB: `ms <t> angle deg X: .. Y: .. Z: ..` (fused) and `ms <t> accel deg X: .. Y: ..`
  (accel-only tilt), unchanged from before.
- Telemetry (radio + USB): `T,<seq>,<ms>,<state>,<t_rel>,<fx>,<fy>,<fz>,<trig_mg>,
  <p_us>,<y_us>,<vbat_mv>,<flags>,<rig_rssi>` at 1 Hz idle / 5 Hz armed / 10 Hz firing.
- Events (radio + USB): `E,<ms>,<text>` — state changes, bias results, ignition,
  each plan step, log open/close, aborts.

## Radio link (RYLR998)

Two REYAX RYLR998 modules: one wired to the Teensy, one on a USB-UART adapter at
the laptop. All link settings live in `src/config.h` and `web/src/lib/constants.js`
(`RADIO`) — **they must match**, and both ends re-assert them on every boot/connect.

Wiring (rig side — 3.3 V logic, no level shifter):

```
RYLR998 VDD → Teensy 3.3 V     (decouple: 10 µF + 0.1 µF at the module pin;
RYLR998 GND → Teensy GND        TX peaks at ~145 mA — a sagging rail crashes it)
RYLR998 TXD → Teensy pin 7 (RX2)
RYLR998 RXD → Teensy pin 8 (TX2)
```

Laptop side: any 3.3 V USB-UART (TXD→RXD, RXD→TXD, GND, 3.3 V with real current
headroom). The web app configures it on **Connect radio**.

Defaults chosen for this app: 915 MHz (US ISM), network id 6, addresses 1
(ground) / 2 (rig), `AT+PARAMETER=7,9,1,12` (SF7, BW 500 kHz, CR 4/5) — ~32–43 ms
on air per packet, which supports 10 Hz telemetry with margin at a few hundred
meters line of sight at 22 dBm. If you ever need more range, drop BW to 250 kHz
or raise SF one notch (both ends!) and accept a lower telemetry rate.

Radio limitations to know: LoRa is half-duplex and ~240 bytes/packet, so the
radio carries commands + telemetry, **not** the 20–100 Hz measurement streams —
characterization/autotune/autotrim refuse to run over radio by design, and the
static-fire sequences run on the Teensy itself with full-rate data going to SD.

## Static fire (Ground station page)

Open **Ground station** (`#/ground`). It works over the radio in the field and
over USB on the bench — same telemetry, same buttons, so rehearse the whole
flow indoors first.

The health tiles show: telemetry age + packet loss, RSSI/SNR (both directions),
IMU, SD card + logging state, gyro-bias status, battery voltage, the live
ignition metric, and the commanded servo pulses.

**Fire plans.** Fire 1 (shakedown: hold 1 s, X step, settle, Y step) and Fire 2
(refined steps + X repeatability last, so tail-off only ever clips the redundant
measurement) are pre-loaded to the spec timeline with A = 4°. Every constant is
editable — steps are entered in degrees and compiled to raw µs through the
current calibrated tables + trim at upload time. `Upload plan` pushes trim,
trigger settings, and the step list, then verifies the firmware's checksum echo.

**Sequence flow** (one `ARM` does the whole pre-ignition timeline):

1. `ARM fire N` (click-twice confirm) → the rig **pre-creates the SD log** and
   starts logging at 104 Hz, centers the servos, and runs the stillness-gated
   **gyro-bias calibration** (default 8 s; restarts itself if anyone touches the
   stand). Hands off from here.
2. `BIAS → ARMED` happens automatically; the banner turns amber. The pad
   countdown can proceed on its own schedule — **t0 comes from the rig, not
   from you**: ignition is detected on-board when |‖a‖ − 1 g| exceeds the
   threshold (default 350 mg) for 3 consecutive samples (~29 ms). The igniter
   delay therefore never needs to be guessed, and the `FIRE` button remains as
   a manual fallback (set "Manual only" mode if you prefer).
3. At t0 the LED goes **solid for 300 ms** (from fast-blink, then dark) — an
   unambiguous camera-frame sync mark — and the plan steps execute on millis()
   relative to t0. Telemetry runs at 10 Hz through the burn.
4. After the last step the rig holds center, keeps logging to t0 + 10 s
   (post-burn gyro-bias re-check happens in the quiet tail), closes the log,
   and disarms itself. The ground station auto-saves everything it received as
   `data/ground_fireN_<ts>.csv`.

`ABORT` always works: centers the servos, closes the log, back to IDLE. An
armed rig that never sees ignition auto-disarms after 10 min (`arm_to_ms`).

**Suggested field timeline** (radio makes the old t−15 s choreography loose —
only the order matters):

```
T−60 s   Ping / Rig status green, plan uploaded+verified, camera rolling
T−30 s   ARM → watch BIAS run (don't touch the stand)
T−15 s   banner ARMED — call "go" for the countdown
T−0      ignition: rig detects t0, LED flashes, sequence runs itself
T+10 s   log closes, state IDLE, ground CSV auto-saved — safe to approach
```

**After the fire**: the full-rate data is on the SD card (`sfN_###.csv`). Pull
the card, or plug in USB and run `log ls` / `log cat <name>` from any serial
terminal. Columns: `t_ms, t_rel_ms, state, event, accel g ×3, gyro dps ×3 (raw —
subtract the bias_done event values), fused deg ×3, tilt deg ×2, servo µs ×2,
vbat_mv, trig_mg`. Events are rows with the `event` column set. Ring-buffer
`dropped` bytes are reported at close and should always be 0.

**Battery sense** (optional): battery + → 47 kΩ → pin 14 (A0) → 10 kΩ → GND
(ratio 5.7 in `config.h`; good for 2S/3S). Unwired, the tile reads n/a.

## Web interface

```
cd web
npm install            # first time only
npm run dev            # Vite dev server with HMR at http://127.0.0.1:8787
# npm run build        # production bundle to web/dist/
# npm run preview      # serve the built bundle (same table API)
```

Vite provides the dev server and hot-module reload; a small Vite plugin
(`plugins/tables-api.js`) serves `GET`/`POST /api/tables` to persist tuned tables
to `data/tables.json` in both `dev` and `preview`.

Open the URL in Chrome or Edge (Web Serial). **Connect USB** picks the Teensy
directly; **Connect radio** picks the laptop-side RYLR998's USB-UART port and
configures the module automatically. Everything below works over either link
(the measurement-driven routines — characterization, autotune, autotrim —
require USB).

- **Gimbal command** — enter a gimbal *deflection in degrees* per axis. The page
  inverse-interpolates the pitch/yaw lookup tables (commanded µs → deflection) to
  a pulse width, re-centers it on the per-axis **trim µs** (the neutral 0° pulse,
  default 1605 pitch / 1640 yaw), and sends the raw `p`/`y` command.
  The resulting µs is shown beside each axis. **cmd µs** sends a raw pulse width
  directly, bypassing the table (handy for characterization). **Center both**
  zeroes both axes.
- **IMU orientation** — an upright gray cylinder shows the board attitude
  (drag to orbit the view). Per-axis X/Y/Z readouts; **Zero** captures the
  current reading as the new reference. **Tracking** toggles the angle source:
  *Dynamic* uses the fused complementary filter (responsive, good while moving);
  *Static* uses the accelerometer only for a drift-free steady-state tilt (best
  for characterization measurements). Heading (Z) always comes from the gyro,
  since the accelerometer can't sense rotation about gravity.

The built-in default tables live in `web/src/lib/constants.js` (`DEFAULT_TABLES`).
At startup the app overlays any saved `data/tables.json` on top, so a tuned axis
wins automatically.

### Auto-tune (`web/src/lib/autotune.js`)

**Auto-tune pitch** and **Auto-tune yaw** each run an automated characterization
sweep. For each pulse width the routine commands the servo, waits a fixed minimum
then adaptively waits for the angle to stabilize, and averages a window of
accelerometer-only samples. It sweeps the range up *and* down and averages
matching points to cancel servo backlash, projects the X/Y tilt onto its
principal direction (so it stays accurate even if the IMU isn't perfectly
aligned with the gimbal plane), anchors 0° at the center command, and orients
the sign to match the table convention.

The result is **applied immediately and saved to `data/tables.json`** — no
copy/paste, and it persists across reloads. (Delete that file to fall back to the
built-in defaults.) Connect first; it reads the accelerometer regardless of the
UI toggle.

### Characterization (`web/src/lib/characterize.js`)

The **Characterization** panel measures the physical mount. Pick an axis, run any
test; each sweeps/steps the servo in **raw microseconds** (table-independent) and
pairs commanded µs with the IMU-measured degrees, then saves one CSV per run to
`data/` (via `POST /api/save`). All tests project the X/Y tilt onto the gimbal's
discovered principal axis, so the result is robust to IMU mounting skew.

- **Repeatability** — K setpoints × N trials, each approached from center; per-setpoint σ/range.
- **Hysteresis** — ascending vs descending sweep kept separate; up−down gap per µs.
- **Response time** — high-rate (`r 10`) capture of step transients; rise/settling/overshoot.
- **Deadband** — measures the noise floor, then the smallest µs step that moves >3σ.
- **Max slew** — full-range step both directions at ~100 Hz; max angular rate (deg/s).
- **Cross-axis** — sweep one axis holding the other centered; leakage onto the held axis.

Shared measurement primitives (settle/average, principal-axis projection,
noise floor, high-rate capture, transient analysis) live in `web/src/lib/measure.js`
and are reused by both autotune and the characterization tests.

## Notes

- Pins: pitch = 5, yaw = 6; IMU on Wire (SDA 18 / SCL 19).
- IMU axis → cylinder mapping signs are mounting-dependent; flip a sign in the
  model transform in `web/src/hooks/useOrientationDisplay.js` if a motion reads
  backwards.
