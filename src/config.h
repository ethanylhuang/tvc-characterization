// Shared compile-time configuration for the TVC static-fire firmware.
//
// Wiring (Teensy 4.1):
//   pitch servo  pin 5           yaw servo  pin 6
//   IMU ISM330DHCX  SDA 18 / SCL 19 (Wire, 400 kHz)
//   RYLR998 radio   Serial2 — Teensy pin 7 (RX2) <- module TXD
//                             Teensy pin 8 (TX2) -> module RXD
//                             VDD 3.3 V, GND common with the Teensy.
//                             (3.3 V logic on both sides — no level shifter.)
//   Sync LED        pin 13 (built-in) + optional external bright LED on pin 33
//                   (drive a MOSFET/transistor if the LED needs > a few mA)
//   Battery sense   pin 14 (A0) through a divider: VBAT --[47k]-- A0 --[10k]-- GND
//                   47k/10k = ratio 5.7 -> 2S (8.4 V) reads 1.47 V, 3S (12.6 V)
//                   reads 2.21 V, both safely under 3.3 V. Leave unwired if
//                   unused; the ground station shows the raw reading either way.
//
// The RADIO_* values MUST match the ground-side settings in
// web/src/lib/constants.js (RADIO). Both RYLR998 modules are configured from
// these on every boot/connect, so flashing + reloading keeps them in sync.

#pragma once

#define FW_VERSION "tvc-sf 1.0"

// ---------- Servos ----------
const int PITCH_PIN = 5;
const int YAW_PIN = 6;
const int MIN_PULSE_US = 500;  // must match web/src/lib/constants.js
const int MAX_PULSE_US = 2600;
// Microseconds that give 0 deg gimbal deflection (from the lookup tables).
// The ground station overrides these at arm time with its calibrated trim.
const int PITCH_CENTER_US = 1605;
const int YAW_CENTER_US = 1640;

// ---------- IMU ----------
const int SDA_PIN = 18;
const int SCL_PIN = 19;

// ---------- Radio (RYLR998) ----------
#define RADIO_SERIAL Serial2       // pins 7 (RX2) / 8 (TX2)
const long RADIO_BAUD = 115200;    // module factory default
const int RADIO_ADDR_RIG = 2;      // this Teensy
const int RADIO_ADDR_GROUND = 1;   // the laptop-side module
const int RADIO_NETWORKID = 6;     // 3..15 valid (18 = factory default; avoid neighbors)
const long RADIO_BAND_HZ = 915000000;  // US ISM. Use 868500000 in the EU.
// AT+PARAMETER=<SF>,<BW>,<CR>,<preamble>. SF7 + BW 500 kHz + CR 4/5 favors low
// latency: ~30 ms on air for a telemetry packet, plenty for a few hundred m LOS.
const int RADIO_SF = 7;
const int RADIO_BW = 9;            // 7=125 kHz, 8=250 kHz, 9=500 kHz
const int RADIO_CR = 1;            // 1 = 4/5
const int RADIO_PREAMBLE = 12;
const int RADIO_POWER_DBM = 22;    // max
const int RADIO_MAX_PAYLOAD = 240; // AT+SEND hard limit
const unsigned long RADIO_TX_GAP_MS = 15;      // idle gap between our sends
const unsigned long RADIO_TX_TIMEOUT_MS = 700; // waiting for +OK after AT+SEND
const unsigned long RADIO_RX_QUIET_MS = 120;   // hold telemetry after an uplink
                                               // so ground retries get clear air

// ---------- Telemetry ----------
const unsigned long TELEM_IDLE_MS = 1000;  // period when IDLE
const unsigned long TELEM_PREP_MS = 200;   // period during BIAS/ARMED
const unsigned long TELEM_HOT_MS = 100;    // period during FIRING/TAIL

// ---------- Battery sense ----------
const int VBAT_PIN = 14;            // A0; set to -1 if unwired
const float VBAT_RATIO = 5.7f;      // (47k + 10k) / 10k divider

// ---------- Sync LED ----------
const int LED_PIN = 13;
const int EXT_LED_PIN = 33;         // optional external bright LED (or -1)
const unsigned long LED_SYNC_MS = 300;  // solid-on flash length at t0

// ---------- Static fire defaults (runtime-tunable via "sf set") ----------
const unsigned long SF_BIAS_MS = 8000;        // gyro bias window (spec: >= 5 s)
const unsigned long SF_TAIL_MS = 10000;       // keep logging this long past t0
const unsigned long SF_ARM_TIMEOUT_MS = 600000; // auto-disarm if no ignition (10 min)
const int SF_TRIG_MG = 350;                   // |{|a|} - 1 g| threshold, milli-g
const int SF_TRIG_N = 3;                      // consecutive samples over threshold
const float SF_STILL_DPS = 1.5f;              // gyro stillness limit during bias cal
const int SF_MAX_STEPS = 16;                  // plan capacity

// ---------- SD logging ----------
const unsigned long LOG_PREALLOC_BYTES = 64UL * 1024UL * 1024UL; // 64 MB
const unsigned long LOG_SYNC_MS = 1000;  // periodic sync outside the burn window
