# TVC characterization

Combined thrust-vector-control + IMU rig on a single Teensy 4.1. One serial link
(115200 baud) carries both servo commands and the IMU orientation stream, driven
from one minimal web interface.

## Layout

Firmware (PlatformIO) at the root; the web app is a React + Vite project in `web/`.

```
platformio.ini             Teensy 4.1 build config
src/main.cpp                firmware: 2 servos (pitch=5, yaw=6) + ISM330DHCX IMU
data/                      tables.json + characterization CSVs (created at runtime)
web/
  package.json             React + Vite project
  vite.config.js           dev/preview server config
  plugins/tables-api.js    Vite middleware: GET/POST /api/tables, POST /api/save (CSV)
  index.html               Vite entry
  src/
    main.jsx               React entry
    App.jsx                layout + wiring
    styles.css
    lib/                   framework-agnostic logic
      constants.js         constants + built-in default tables
      serial.js            Web Serial connect/disconnect/send + line events
      orientation.js       IMU angle store, tracking mode, sample events
      tables.js            lookup tables, gimbal-command math, persistence
      measure.js           shared measurement primitives (settle, projection, capture)
      autotune.js          automated lookup-table characterization
      characterize.js      the six mount-characterization tests
      csv.js               CSV formatting + save-to-data/
    hooks/                 useSerial / useTableRanges / useOrientationDisplay
    components/            ConnectionBar, ServoPanel, AutoTune, ImuPanel, Characterize, Stage, NumberField
```

## Firmware

```
pio run                # compile
pio run -t upload      # flash the Teensy
pio device monitor     # view the serial stream
```

Serial protocol:

- `p <us>\n` — set pitch servo pulse width (microseconds)
- `y <us>\n` — set yaw servo pulse width (microseconds)
- `r <ms>\n` — set the serial streaming period (5–1000 ms; default 50). Used by the
  characterization tests to capture transients at ~100 Hz, then restore 50.
- continuously emits `ms <t> angle deg X: .. Y: .. Z: ..` (fused complementary filter)
- and `ms <t> accel deg X: .. Y: ..` (accelerometer-only tilt). The `ms <t>` prefix
  is the firmware millis timestamp; older parsers ignore it.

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

Open the URL in Chrome or Edge (Web Serial), click **Connect**, pick the Teensy.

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
