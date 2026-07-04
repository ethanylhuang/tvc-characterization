#include "radio.h"
#include "config.h"

// ---------- TX queue ----------
// Two lanes: high-priority (command ACKs, events — never dropped) and normal
// (telemetry — drop-oldest, a stale sample has no value). Payloads are short,
// so fixed slots keep this allocation-free.
struct Slot {
  char text[200];
  bool used = false;
};
// Arming emits a burst of events plus the command ACK — the high lane must
// hold all of them, because it never drops.
static Slot hiQ[8];
static Slot loQ[6];
static int hiHead = 0, hiTail = 0;
static int loHead = 0, loTail = 0;

static bool inflight = false;
static unsigned long inflightAt = 0;
static unsigned long lastTxDoneMs = 0;
static unsigned long lastRxMs = 0;
static unsigned long rxCount = 0;
static unsigned long txErrors = 0;
static int lastRssi = 0;
static int lastSnr = 0;

static void (*payloadHandler)(const char *) = nullptr;

// ---------- Config state machine ----------
// The module keeps settings in flash, but re-asserting them on every boot means
// a swapped/fresh module just works. Order matters only in that AT probes first.
enum CfgState { CFG_START, CFG_AWAIT, CFG_READY, CFG_OFFLINE };
static CfgState cfgState = CFG_START;
static int cfgIndex = 0;
static int cfgTries = 0;
static unsigned long cfgSentAt = 0;
static unsigned long offlineRetryAt = 0;

static void cfgCommand(int index, char *out, size_t n) {
  switch (index) {
    case 0: snprintf(out, n, "AT"); break;
    case 1: snprintf(out, n, "AT+ADDRESS=%d", RADIO_ADDR_RIG); break;
    case 2: snprintf(out, n, "AT+NETWORKID=%d", RADIO_NETWORKID); break;
    case 3: snprintf(out, n, "AT+BAND=%ld", RADIO_BAND_HZ); break;
    case 4: snprintf(out, n, "AT+PARAMETER=%d,%d,%d,%d", RADIO_SF, RADIO_BW, RADIO_CR, RADIO_PREAMBLE); break;
    case 5: snprintf(out, n, "AT+CRFOP=%d", RADIO_POWER_DBM); break;
    default: out[0] = '\0';
  }
}
static const int CFG_COUNT = 6;

// Serial2's stock 64-byte RX buffer can overflow while a long SD write runs;
// give it room for several full frames. The TX side matters even more: without
// a buffer, printing a 130-char AT+SEND blocks ~11 ms at 115200 — right in the
// middle of the 9.6 ms IMU sample budget during a burn.
static uint8_t rxExtra[512];
static uint8_t txExtra[512];
static char rxLine[300];
static size_t rxLen = 0;

bool radioReady() { return cfgState == CFG_READY; }
int radioLastRssi() { return lastRssi; }
int radioLastSnr() { return lastSnr; }
unsigned long radioRxCount() { return rxCount; }
unsigned long radioTxErrors() { return txErrors; }
unsigned long radioMsSinceRx() { return lastRxMs ? millis() - lastRxMs : (unsigned long)-1; }

void radioBegin(void (*onPayload)(const char *)) {
  payloadHandler = onPayload;
  RADIO_SERIAL.begin(RADIO_BAUD);
  RADIO_SERIAL.addMemoryForRead(rxExtra, sizeof(rxExtra));
  RADIO_SERIAL.addMemoryForWrite(txExtra, sizeof(txExtra));
  cfgState = CFG_START;
  cfgIndex = 0;
  cfgTries = 0;
}

bool radioSend(const char *payload, bool highPrio) {
  size_t len = strlen(payload);
  if (len == 0 || len > (size_t)RADIO_MAX_PAYLOAD || len >= sizeof(hiQ[0].text)) return false;

  if (highPrio) {
    if (hiQ[hiHead].used) return false;  // 8 unsent ACKs deep — link is gone anyway
    strcpy(hiQ[hiHead].text, payload);
    hiQ[hiHead].used = true;
    hiHead = (hiHead + 1) % 8;
    return true;
  }
  if (loQ[loHead].used) {                // full: drop the oldest telemetry
    loQ[loTail].used = false;
    loTail = (loTail + 1) % 6;
  }
  strcpy(loQ[loHead].text, payload);
  loQ[loHead].used = true;
  loHead = (loHead + 1) % 6;
  return true;
}

static void moduleWrite(const char *line) {
  RADIO_SERIAL.print(line);
  RADIO_SERIAL.print("\r\n");
}

// ---------- RX ----------

static void handleRcv(const char *line) {
  // +RCV=<addr>,<len>,<data>,<RSSI>,<SNR> — <data> may itself contain commas,
  // so it must be cut by <len>, never by comma-splitting.
  int addr = 0, len = 0, consumed = 0;
  if (sscanf(line, "+RCV=%d,%d,%n", &addr, &len, &consumed) < 2 || consumed == 0) return;
  const char *data = line + consumed;
  if (len < 0 || (size_t)len > strlen(data)) return;

  int rssi = 0, snr = 0;
  if (sscanf(data + len, ",%d,%d", &rssi, &snr) == 2) {
    lastRssi = rssi;
    lastSnr = snr;
  }
  lastRxMs = millis();
  rxCount++;

  if (addr != RADIO_ADDR_GROUND || !payloadHandler) return;
  static char payload[256];
  size_t n = min((size_t)len, sizeof(payload) - 1);
  memcpy(payload, data, n);
  payload[n] = '\0';
  payloadHandler(payload);
}

static void handleModuleLine(const char *line) {
  if (line[0] == '\0') return;

  if (strncmp(line, "+RCV=", 5) == 0) {
    handleRcv(line);
    return;
  }
  if (strcmp(line, "+OK") == 0) {
    if (cfgState == CFG_AWAIT) {
      cfgIndex++;
      cfgTries = 0;
      cfgState = (cfgIndex >= CFG_COUNT) ? CFG_READY : CFG_START;
    } else if (inflight) {
      inflight = false;
      lastTxDoneMs = millis();
    }
    return;
  }
  if (strncmp(line, "+ERR=", 5) == 0) {
    txErrors++;
    if (cfgState == CFG_AWAIT) {
      cfgState = CFG_START;  // resend the same config step (bounded by cfgTries)
    } else if (inflight) {
      inflight = false;      // upper layers retry (ground resends, telemetry is periodic)
      lastTxDoneMs = millis();
    }
    return;
  }
  if (strncmp(line, "+READY", 6) == 0) {
    // Module (re)booted — settings may be stale, run the config again.
    cfgState = CFG_START;
    cfgIndex = 0;
    cfgTries = 0;
    inflight = false;
  }
}

// ---------- Pump ----------

static void pumpConfig() {
  unsigned long now = millis();
  switch (cfgState) {
    case CFG_START: {
      if (cfgTries >= 3) {
        cfgState = CFG_OFFLINE;
        offlineRetryAt = now + 3000;
        break;
      }
      char cmd[48];
      cfgCommand(cfgIndex, cmd, sizeof(cmd));
      moduleWrite(cmd);
      cfgSentAt = now;
      cfgTries++;
      cfgState = CFG_AWAIT;
      break;
    }
    case CFG_AWAIT:
      if (now - cfgSentAt > 600) cfgState = CFG_START;  // retry same step
      break;
    case CFG_OFFLINE:
      if ((long)(now - offlineRetryAt) >= 0) {  // periodic re-probe from the top
        cfgIndex = 0;
        cfgTries = 0;
        cfgState = CFG_START;
      }
      break;
    case CFG_READY:
      break;
  }
}

static void pumpTx() {
  if (cfgState != CFG_READY) return;
  unsigned long now = millis();

  if (inflight) {
    if (now - inflightAt > RADIO_TX_TIMEOUT_MS) {  // lost +OK — don't wedge
      inflight = false;
      txErrors++;
      lastTxDoneMs = now;
    }
    return;
  }
  if (now - lastTxDoneMs < RADIO_TX_GAP_MS) return;

  Slot *slot = nullptr;
  if (hiQ[hiTail].used) {
    slot = &hiQ[hiTail];
    hiTail = (hiTail + 1) % 8;
  } else if (loQ[loTail].used) {
    // Telemetry yields the air briefly after an uplink so the ground's
    // command/retry exchange finishes without collisions (LoRa is half-duplex).
    if (lastRxMs && now - lastRxMs < RADIO_RX_QUIET_MS) return;
    slot = &loQ[loTail];
    loTail = (loTail + 1) % 6;
  } else {
    return;
  }

  static char frame[256];
  snprintf(frame, sizeof(frame), "AT+SEND=%d,%d,%s", RADIO_ADDR_GROUND, (int)strlen(slot->text), slot->text);
  slot->used = false;
  moduleWrite(frame);
  inflight = true;
  inflightAt = now;
}

void radioPump() {
  while (RADIO_SERIAL.available() > 0) {
    char c = RADIO_SERIAL.read();
    if (c == '\n' || c == '\r') {
      if (rxLen > 0) {
        rxLine[rxLen] = '\0';
        handleModuleLine(rxLine);
        rxLen = 0;
      }
      continue;
    }
    if (rxLen < sizeof(rxLine) - 1) rxLine[rxLen++] = c;
  }
  pumpConfig();
  pumpTx();
}
