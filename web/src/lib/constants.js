// Shared constants, utilities, and the built-in (fallback) lookup tables.

export const BAUD = 115200;
export const MIN_PULSE_US = 500; // absolute pulse floor (pitch travels to 500µs); must match firmware
export const MAX_PULSE_US = 2600;

export const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

// RYLR998 radio link settings — MUST match src/config.h on the firmware side.
// Both modules (laptop + rig) are configured from these on every connect/boot.
export const RADIO = {
  baud: 115200,          // module factory default UART rate
  groundAddress: 1,      // the module plugged into the laptop
  rigAddress: 2,         // the module wired to the Teensy
  networkId: 6,          // 3-15 valid (18 = factory default; preamble must be 12 off-18)
  bandHz: 915000000,     // US ISM; 868500000 for EU
  parameter: "7,9,1,12", // SF7, BW 500 kHz, CR 4/5, preamble 12 — ~32-43 ms on air
  powerDbm: 22,
  maxPayload: 240,       // AT+SEND hard limit
};

// Static-fire defaults. Times in seconds, amplitudes in gimbal degrees; the
// user's plan edits are persisted to data/staticfire.json. The t=0 steps are
// the "hold center" — they absorb the thrust spike right at ignition.
export const FIRE_DEFAULTS = {
  // Fire 1 — shakedown + primary steps (X = pitch axis, Y = yaw axis).
  1: (A = 4) => [
    { t: 0.0, axis: "p", deg: 0 },
    { t: 0.0, axis: "y", deg: 0 },
    { t: 1.0, axis: "p", deg: A },
    { t: 1.8, axis: "p", deg: 0 },
    { t: 2.2, axis: "y", deg: A },
    { t: 3.0, axis: "y", deg: 0 },
  ],
  // Fire 2 — refined steps + repeatability (the repeat is deliberately last).
  2: (A = 4) => [
    { t: 0.0, axis: "p", deg: 0 },
    { t: 0.0, axis: "y", deg: 0 },
    { t: 0.9, axis: "p", deg: A },
    { t: 1.5, axis: "p", deg: 0 },
    { t: 1.8, axis: "y", deg: A },
    { t: 2.4, axis: "y", deg: 0 },
    { t: 2.7, axis: "p", deg: A },
    { t: 3.3, axis: "p", deg: 0 },
  ],
};

export const SF_STATES = ["IDLE", "BIAS", "ARMED", "FIRING", "TAIL"];

// Built-in lookup tables: commanded microseconds -> gimbal deflection (deg).
// Defaults only; server-saved tables (data/tables.json) override them at load.
export const DEFAULT_TABLES = {
  p: [
    [1280, 21], [1380, 15], [1430, 11.5], [1480, 8], [1530, 4.5],
    [1555, 2.5], [1580, 0.75], [1605, 0], [1630, -1], [1680, -3.5],
    [1730, -6.5], [1780, -10], [1880, -15],
  ],
  y: [
    [1490, 7], [1515, 6], [1540, 5], [1565, 4], [1590, 2.5],
    [1615, 1], [1640, 0], [1665, -1.25], [1690, -2], [1715, -4],
    [1740, -5], [1765, -6.25], [1790, -7.5], [1815, -9], [1840, -10],
  ],
};
