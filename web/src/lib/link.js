// The one link the app talks through: USB Web Serial (bench) or the RYLR998
// LoRa radio (field), selected at connect time. Presents serial.js's surface
// ("line"/"status"/"connection" events + send) plus:
//
//   request(cmd)  — reliable command: wraps as "!<seq> <cmd>", awaits the
//                   firmware's "@<seq> ok|err ..." reply, retransmits the SAME
//                   seq on timeout (the firmware replays its cached reply
//                   without re-executing, so retries are idempotent). Requests
//                   are serialized — the firmware caches only the last seq.
//   sendCmd(line) — fire-and-forget on USB (legacy protocol), reliable on
//                   radio (a lost "p 1500" would otherwise vanish silently).

import * as serial from "./serial.js";
import * as lora from "./lora.js";

const listeners = { line: new Set(), status: new Set(), connection: new Set(), transport: new Set() };

let transport = null; // null | "usb" | "radio"
let seq = 0;
let pendingAck = null;       // { seq, resolve }
let requestChain = Promise.resolve();

export function on(event, fn) {
  listeners[event].add(fn);
  return () => listeners[event].delete(fn);
}
const emit = (event, ...args) => listeners[event].forEach((fn) => fn(...args));

export const getTransport = () => transport;
export const isConnected = () =>
  transport === "usb" ? serial.isConnected() : transport === "radio" ? lora.isConnected() : false;
export const getRadioStats = () => lora.getStats();
export const onRadioStats = (fn) => lora.on("stats", fn);

function handleLine(from, line) {
  if (from !== transport) return;
  // ACKs for the reliable layer are consumed here; everything else fans out.
  if (line.startsWith("@") && pendingAck) {
    const space = line.indexOf(" ");
    if (space > 1 && Number(line.slice(1, space)) === pendingAck.seq) {
      const p = pendingAck;
      pendingAck = null;
      p.resolve(line.slice(space + 1));
      return;
    }
  }
  emit("line", line);
}

serial.on("line", (line) => handleLine("usb", line));
lora.on("line", (line) => handleLine("radio", line));
serial.on("status", (text, isError) => { if (transport === "usb" || !transport) emit("status", text, isError); });
lora.on("status", (text, isError) => { if (transport === "radio" || !transport) emit("status", text, isError); });
serial.on("connection", (up) => {
  if (transport !== "usb") return;
  if (!up) transport = null;
  emit("connection", up);
  emit("transport", transport);
});
lora.on("connection", (up) => {
  if (transport !== "radio") return;
  if (!up) transport = null;
  emit("connection", up);
  emit("transport", transport);
});

export async function connect(kind = "usb") {
  if (transport) {
    emit("status", `Already connected via ${transport} — disconnect first`, true);
    return;
  }
  transport = kind;
  emit("transport", transport);
  if (kind === "radio") await lora.connect();
  else await serial.connect();
  if (!isConnected()) {
    transport = null;
    emit("transport", null);
  }
}

export async function disconnect() {
  const t = transport;
  if (t === "radio") await lora.disconnect();
  else if (t === "usb") await serial.disconnect();
  transport = null;
  emit("transport", null);
}

// Raw line out (no ack). Characterization/autotune stream through this on USB.
export async function send(text) {
  if (transport === "radio") return lora.send(text);
  return serial.send(text);
}

// Reliable request. Timeout covers a full LoRa round trip (~70 ms on air)
// plus module pacing and a telemetry packet squeezing in between.
export function request(cmd, { retries = 3, timeoutMs } = {}) {
  const budget = timeoutMs ?? (transport === "radio" ? 1500 : 600);
  const run = async () => {
    if (!isConnected()) throw new Error("not connected");
    const mySeq = ++seq;
    const frame = `!${mySeq} ${cmd}`;
    for (let attempt = 0; attempt <= retries; attempt++) {
      await send(frame); // same seq every attempt — firmware dedupes
      const reply = await new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (pendingAck?.seq === mySeq) pendingAck = null;
          resolve(null);
        }, budget);
        pendingAck = {
          seq: mySeq,
          resolve: (text) => {
            clearTimeout(timer);
            resolve(text);
          },
        };
      });
      if (reply != null) {
        // Replies are "ok ...", "err ...", or a query result ("pong ...",
        // "status ...") — anything that isn't an explicit err counts as ok.
        return { ok: !reply.startsWith("err"), text: reply };
      }
    }
    throw new Error(`no ack for "${cmd}" after ${retries + 1} tries`);
  };
  // Serialize: one outstanding request at a time (firmware caches one seq).
  const result = requestChain.then(run);
  requestChain = result.catch(() => {});
  return result;
}

// Best-effort command: legacy raw line on USB, acked+retried on radio.
export function sendCmd(line) {
  if (transport === "radio") {
    return request(line)
      .then((r) => {
        // Surface firmware rejections ("err servos locked (ARMED)", …) —
        // fire-and-forget callers like ServoPanel never read the result.
        if (!r.ok) emit("status", `${line} → ${r.text}`, true);
        return r;
      })
      .catch((e) => {
        emit("status", e.message, true);
        return { ok: false, text: e.message };
      });
  }
  return send(line);
}
