// RYLR998 LoRa transport: Web Serial to the laptop-side module (USB-UART),
// AT-command framing to the rig-side module on the Teensy.
//
// Mirrors serial.js's event surface ("line" = a payload string from the rig,
// "status", "connection") so link.js can treat both transports uniformly.
// Module rules (REYAX AT guide): every command ends in CRLF and must be sent
// as ONE contiguous write (the parser has a ~500 µs inter-character timeout);
// wait for +OK before the next command — for AT+SEND, +OK arrives only after
// the packet has left the air, so gating on it is also our TX pacing. +RCV
// payloads are cut by the length field, never by commas.

import { RADIO } from "./constants.js";

const encoder = new TextEncoder();
const listeners = { line: new Set(), status: new Set(), connection: new Set(), stats: new Set() };

let port = null;
let reader = null;
let writer = null;
let readableClosed = null;
let buffer = "";
let connecting = false;
let configured = false;

// One AT command in flight at a time; +OK/+ERR resolves it.
let pendingAt = null; // { resolve, timer }
const txQueue = [];
let pumping = false;

const stats = {
  rssi: null,       // of the last packet we received (dBm)
  snr: null,        // module-reported, unit-ambiguous — treat as relative quality
  rxCount: 0,
  txCount: 0,
  txErrors: 0,
  lastRxAt: 0,      // performance.now()
};

export function on(event, fn) {
  listeners[event].add(fn);
  return () => listeners[event].delete(fn);
}

const emit = (event, ...args) => listeners[event].forEach((fn) => fn(...args));

export const isConnected = () => configured && !!writer;
export const getStats = () => ({ ...stats });

async function writeRaw(text) {
  if (!writer) throw new Error("radio not connected");
  await writer.write(encoder.encode(text + "\r\n"));
}

// Send one AT command and await the module's +OK / +ERR / value reply.
function sendAt(cmd, timeoutMs = 700) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (pendingAt?.resolve === resolve) pendingAt = null;
      resolve({ ok: false, text: "timeout" });
    }, timeoutMs);
    pendingAt = {
      resolve: (r) => {
        clearTimeout(timer);
        resolve(r);
      },
    };
    writeRaw(cmd).catch(() => {
      clearTimeout(timer);
      pendingAt = null;
      resolve({ ok: false, text: "write failed" });
    });
  });
}

// Queue an application payload to the rig. Payloads must be single-line ASCII
// (no CR/LF); the reliable-command layer above provides retries.
export async function send(text) {
  if (!isConnected()) return;
  if (text.length > RADIO.maxPayload) {
    emit("status", `Payload too long (${text.length} > ${RADIO.maxPayload})`, true);
    return;
  }
  if (txQueue.length >= 12) txQueue.shift(); // a wedged module must not grow this forever
  txQueue.push(text);
  pump();
}

async function pump() {
  if (pumping || !configured) return;
  pumping = true;
  try {
    while (txQueue.length > 0 && writer) {
      const payload = txQueue.shift();
      const r = await sendAt(`AT+SEND=${RADIO.rigAddress},${payload.length},${payload}`, 1500);
      stats.txCount++;
      if (!r.ok) stats.txErrors++;
      emit("stats", getStats());
    }
  } finally {
    pumping = false;
  }
}

function handleModuleLine(line) {
  if (!line) return;

  if (line.startsWith("+RCV=")) {
    // +RCV=<addr>,<len>,<data>,<RSSI>,<SNR> — data may contain commas.
    const m = line.match(/^\+RCV=(\d+),(\d+),/);
    if (!m) return;
    const len = Number(m[2]);
    const start = m[0].length;
    const data = line.slice(start, start + len);
    const tail = line.slice(start + len);
    const t = tail.match(/^,(-?\d+),(-?\d+)/);
    if (t) {
      stats.rssi = Number(t[1]);
      stats.snr = Number(t[2]);
    }
    stats.rxCount++;
    stats.lastRxAt = performance.now();
    emit("stats", getStats());
    if (Number(m[1]) === RADIO.rigAddress) emit("line", data);
    return;
  }

  if (line === "+OK" || line.startsWith("+ERR=") || line.startsWith("+IPR") ||
      line.startsWith("+ADDRESS") || line.startsWith("+NETWORK") ||
      line.startsWith("+BAND") || line.startsWith("+PARAMETER") ||
      line.startsWith("+CRFOP") || line.startsWith("+VER")) {
    if (pendingAt) {
      const p = pendingAt;
      pendingAt = null;
      p.resolve({ ok: !line.startsWith("+ERR="), text: line });
    }
    return;
  }

  if (line.startsWith("+READY")) {
    // Module rebooted mid-session (brownout?) — settings may be stale.
    if (configured) {
      configured = false;
      emit("status", "Radio module rebooted — reconnect", true);
      disconnect();
    }
  }
}

function handleData(text) {
  buffer += text;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop();
  for (const line of lines) handleModuleLine(line.trim());
}

async function readLoop() {
  const decoder = new TextDecoderStream();
  readableClosed = port.readable.pipeTo(decoder.writable).catch(() => {});
  reader = decoder.readable.getReader();
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      handleData(value);
    }
  } catch {
    // unplug — teardown handles it
  } finally {
    try { reader.releaseLock(); } catch {}
    reader = null;
  }
}

// Assert the full link configuration. The module persists most settings, but
// re-asserting on every connect means a fresh/borrowed module just works and
// both ends provably match src/config.h.
async function configure() {
  const steps = [
    ["AT", "probe"],
    [`AT+ADDRESS=${RADIO.groundAddress}`, "address"],
    [`AT+NETWORKID=${RADIO.networkId}`, "network id"],
    [`AT+BAND=${RADIO.bandHz}`, "band"],
    [`AT+PARAMETER=${RADIO.parameter}`, "RF parameters"],
    [`AT+CRFOP=${RADIO.powerDbm}`, "TX power"],
  ];
  for (const [cmd, label] of steps) {
    let r = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      r = await sendAt(cmd, 700);
      if (r.ok) break;
    }
    if (!r.ok) throw new Error(`radio config failed at ${label} (${r.text})`);
  }
}

export async function connect() {
  if (connecting || port) return;
  if (!navigator.serial) {
    emit("status", "Web Serial unavailable (use Chrome/Edge)", true);
    return;
  }
  connecting = true;
  try {
    emit("status", "Pick the RADIO's serial port…");
    port = await navigator.serial.requestPort();
    await port.open({ baudRate: RADIO.baud });
    writer = port.writable.getWriter();
    readLoop();
    emit("status", "Configuring radio…");
    await configure();
    configured = true;
    stats.rxCount = 0;
    stats.txCount = 0;
    stats.txErrors = 0;
    stats.rssi = null;
    stats.snr = null;
    emit("connection", true);
    emit("status", `Radio ready — addr ${RADIO.groundAddress} → rig ${RADIO.rigAddress}, ${(RADIO.bandHz / 1e6).toFixed(0)} MHz`);
  } catch (error) {
    await teardown();
    emit("status", radioErrorMessage(error), true);
  } finally {
    connecting = false;
  }
}

export async function disconnect() {
  await teardown();
  emit("status", "Radio disconnected");
}

async function teardown() {
  configured = false;
  txQueue.length = 0;
  if (pendingAt) {
    pendingAt.resolve({ ok: false, text: "disconnected" });
    pendingAt = null;
  }
  if (reader) { try { await reader.cancel(); } catch {} }
  if (readableClosed) { try { await readableClosed; } catch {} }
  if (writer) { try { writer.releaseLock(); } catch {} }
  if (port) { try { await port.close(); } catch {} }
  port = null;
  writer = null;
  reader = null;
  readableClosed = null;
  buffer = "";
  emit("connection", false);
}

function radioErrorMessage(error) {
  if (!error) return "Radio error";
  if (error.name === "NotFoundError") return "No port selected";
  if (error.name === "NetworkError") return "Port unavailable — replug and retry";
  if (error.name === "InvalidStateError") return "Port already open";
  return error.message || "Radio error";
}

if (typeof navigator !== "undefined" && navigator.serial) {
  navigator.serial.addEventListener("disconnect", (event) => {
    if (event.target === port) {
      teardown();
      emit("status", "Radio unplugged", true);
    }
  });
}
