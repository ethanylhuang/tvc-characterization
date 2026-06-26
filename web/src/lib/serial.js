// Web Serial connection: one shared port, robust connect/disconnect/reconnect.
// Framework-agnostic — subscribe to "line" / "status" / "connection" events.

import { BAUD } from "./constants.js";

const encoder = new TextEncoder();
const listeners = { line: new Set(), status: new Set(), connection: new Set() };

let chosenPort = null;
let port = null;
let reader = null;
let writer = null;
let readableClosed = null;
let buffer = "";
let connecting = false;
let disconnecting = false;

export function on(event, fn) {
  listeners[event].add(fn);
  return () => listeners[event].delete(fn);
}

const emit = (event, ...args) => listeners[event].forEach((fn) => fn(...args));

export const isConnected = () => !!writer;

async function pickPort() {
  if (chosenPort) return chosenPort;
  const granted = await navigator.serial.getPorts();
  if (granted.length === 1) {
    chosenPort = granted[0];
    return chosenPort;
  }
  chosenPort = await navigator.serial.requestPort();
  return chosenPort;
}

export async function connect() {
  if (connecting || port) return;
  if (!navigator.serial) {
    emit("status", "Web Serial unavailable (use Chrome/Edge)", true);
    return;
  }

  connecting = true;
  try {
    port = await pickPort();
    await port.open({ baudRate: BAUD });
    writer = port.writable.getWriter();
    emit("connection", true);
    emit("status", "Connected");
    readLoop();
  } catch (error) {
    chosenPort = null;
    await teardown();
    emit("status", serialErrorMessage(error), true);
  } finally {
    connecting = false;
  }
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
    // stream error (e.g. unplug) — teardown handled by disconnect/event
  } finally {
    try { reader.releaseLock(); } catch {}
    reader = null;
  }
}

function handleData(text) {
  buffer += text;
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop();
  for (const line of lines) emit("line", line);
}

export async function send(text) {
  if (!writer) return;
  try {
    await writer.write(encoder.encode(text + "\n"));
  } catch {
    emit("status", "Write failed", true);
    await disconnect();
  }
}

export async function disconnect() {
  if (disconnecting) return;
  disconnecting = true;
  try {
    await teardown();
    emit("status", "Disconnected");
  } finally {
    disconnecting = false;
  }
}

async function teardown() {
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

function serialErrorMessage(error) {
  if (!error) return "Serial error";
  if (error.name === "NotFoundError") return "No port selected";
  if (error.name === "NetworkError") return "Port unavailable — replug and retry";
  if (error.name === "InvalidStateError") return "Port already open";
  return error.message || "Serial error";
}

if (typeof navigator !== "undefined" && navigator.serial) {
  navigator.serial.addEventListener("disconnect", (event) => {
    if (event.target === port || event.target === chosenPort) {
      chosenPort = null;
      teardown();
      emit("status", "Device unplugged", true);
    }
  });
}
