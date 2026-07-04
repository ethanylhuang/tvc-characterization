#include "sdlog.h"
#include "config.h"
#include <SdFat.h>

// FIFO_SDIO drives the built-in slot with DMA and lets writes overlap card
// busy time — the fastest option SdFat offers on a Teensy 4.1.
static SdFs sd;
static FsFile logFile;
static bool cardOk = false;
static bool fileOpen = false;
static char fileName[32] = "";
static unsigned long bytesWritten = 0;
static unsigned long droppedBytes = 0;
static unsigned long lastSyncMs = 0;
static int nextIndex = 1;

// Ring buffer in OCRAM (RAM2) — keeps the 64 KB out of the tightly-coupled
// memory the control loop runs from. Single-threaded producer/consumer.
DMAMEM static char ring[64 * 1024];
static size_t head = 0;  // write position
static size_t tail = 0;  // read position
static size_t used = 0;

// CSV schema. Event rows repeat the sensor columns (harmless) and put a
// space/semicolon-separated tag in "event" — event text must never contain
// commas or the CSV breaks.
static const char HEADER[] =
    "t_ms,t_rel_ms,state,event,"
    "ax_g,ay_g,az_g,gx_dps,gy_dps,gz_dps,"
    "fused_x_deg,fused_y_deg,fused_z_deg,accel_x_deg,accel_y_deg,"
    "p_cmd_us,y_cmd_us,vbat_mv,trig_mg";

static void ringPut(const char *data, size_t n) {
  if (n > sizeof(ring) - used) {
    droppedBytes += n;  // whole line or nothing, so rows stay parseable
    return;
  }
  for (size_t i = 0; i < n; i++) {
    ring[head] = data[i];
    head = (head + 1) % sizeof(ring);
  }
  used += n;
}

bool sdlogInit() {
  cardOk = sd.begin(SdioConfig(FIFO_SDIO));
  if (!cardOk) return false;

  // Continue numbering after the highest existing sf<N>_<index>.csv or
  // tlm_<index>.csv — one shared index keeps every log name unique.
  FsFile root = sd.open("/");
  FsFile entry;
  char name[48];
  while (entry.openNext(&root, O_RDONLY)) {
    if (!entry.isDir() && entry.getName(name, sizeof(name))) {
      int fire = 0, idx = 0;
      if ((sscanf(name, "sf%d_%d.csv", &fire, &idx) == 2 ||
           sscanf(name, "tlm_%d.csv", &idx) == 1) && idx >= nextIndex) {
        nextIndex = idx + 1;
      }
    }
    entry.close();
  }
  root.close();
  return true;
}

bool sdlogCardOk() { return cardOk; }
bool sdlogIsOpen() { return fileOpen; }
const char *sdlogName() { return fileName; }
unsigned long sdlogBytes() { return bytesWritten; }
unsigned long sdlogDropped() { return droppedBytes; }

static bool openCurrent() {
  logFile = sd.open(fileName, O_WRITE | O_CREAT | O_TRUNC);
  if (!logFile) { cardOk = sd.begin(SdioConfig(FIFO_SDIO)); return false; }
  nextIndex++;

  // Pre-allocating a contiguous region makes mid-burn writes constant-time
  // (no FAT chain extension). Best-effort: a fragmented card still logs.
  logFile.preAllocate(LOG_PREALLOC_BYTES);

  head = tail = used = 0;
  bytesWritten = 0;
  droppedBytes = 0;
  lastSyncMs = millis();
  fileOpen = true;
  sdlogLine(HEADER);
  return true;
}

bool sdlogOpen(int fireNumber) {
  if (fileOpen) return false;
  if (!cardOk && !sdlogInit()) return false;
  snprintf(fileName, sizeof(fileName), "sf%d_%03d.csv", fireNumber, nextIndex);
  return openCurrent();
}

bool sdlogOpenSession() {
  if (fileOpen) return false;
  if (!cardOk && !sdlogInit()) return false;
  snprintf(fileName, sizeof(fileName), "tlm_%03d.csv", nextIndex);
  return openCurrent();
}

bool sdlogIsSession() { return fileOpen && strncmp(fileName, "tlm", 3) == 0; }

void sdlogLine(const char *line) {
  if (!fileOpen) return;
  ringPut(line, strlen(line));
  ringPut("\n", 1);
}

void sdlogPump(bool allowSync) {
  if (!fileOpen) return;

  // Bounded drain: at most 4 KB per call so one pump can't stall the loop.
  size_t budget = 4096;
  while (used > 0 && budget > 0) {
    size_t chunk = min(used, budget);
    chunk = min(chunk, sizeof(ring) - tail);  // stop at the wrap point
    size_t wrote = logFile.write(&ring[tail], chunk);
    tail = (tail + wrote) % sizeof(ring);
    used -= wrote;
    budget -= wrote;
    bytesWritten += wrote;
    if (wrote < chunk) break;  // card busy — try again next loop
  }

  if (allowSync && millis() - lastSyncMs >= LOG_SYNC_MS) {
    lastSyncMs = millis();
    logFile.sync();
  }
}

void sdlogClose() {
  if (!fileOpen) return;
  while (used > 0) sdlogPump(false);
  logFile.truncate();  // trim the unused preallocation
  logFile.close();
  fileOpen = false;
}

void sdlogList(Stream &out) {
  if (!cardOk && !sdlogInit()) { out.println("err sd not available"); return; }
  FsFile root = sd.open("/");
  FsFile entry;
  char name[48];
  while (entry.openNext(&root, O_RDONLY)) {
    if (!entry.isDir() && entry.getName(name, sizeof(name))) {
      out.print("log ");
      out.print(name);
      out.print(" ");
      out.println((unsigned long)entry.fileSize());
    }
    entry.close();
  }
  root.close();
}

bool sdlogCat(const char *name, Stream &out) {
  if (fileOpen && strcmp(name, fileName) == 0) return false;  // in use
  FsFile f = sd.open(name, O_RDONLY);
  if (!f) return false;
  char buf[512];
  int n;
  while ((n = f.read(buf, sizeof(buf))) > 0) out.write(buf, n);
  f.close();
  return true;
}

bool sdlogRemove(const char *name) {
  if (fileOpen && strcmp(name, fileName) == 0) return false;
  return sd.remove(name);
}
