// Shared constants, utilities, and the built-in (fallback) lookup tables.

export const BAUD = 115200;
export const MIN_PULSE_US = 555;
export const MAX_PULSE_US = 2600;

export const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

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
