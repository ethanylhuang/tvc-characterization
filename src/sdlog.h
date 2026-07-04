// SD flight logging (Teensy 4.1 built-in slot, SDIO).
//
// Lines are queued into a RAM ring buffer and drained in bounded chunks from
// loop(), so a slow SD moment never stalls the control loop; the ring absorbs
// ~4 s of data. sync() is only allowed outside the burn window (the caller
// gates it) because a FAT sync can block for tens of ms.

#pragma once
#include <Arduino.h>

bool sdlogInit();                    // mount the card, scan the next log index
bool sdlogCardOk();
bool sdlogOpen(int fireNumber);      // create + pre-allocate sfN_###.csv, write header
bool sdlogOpenSession();             // same, but tlm_###.csv ("tlog" bench/idle logging)
bool sdlogIsOpen();
bool sdlogIsSession();               // open file is a tlm_ session log (not a fire)
void sdlogLine(const char *line);    // queue one CSV line (newline appended)
void sdlogPump(bool allowSync);      // drain ring -> card; periodic sync if allowed
void sdlogClose();                   // drain fully, truncate preallocation, close

const char *sdlogName();             // current/last file name
unsigned long sdlogBytes();          // bytes written to the current/last file
unsigned long sdlogDropped();        // ring-overflow bytes lost (should stay 0)

// USB maintenance helpers (used by "log ls" / "log cat" / "log rm").
void sdlogList(Stream &out);
bool sdlogCat(const char *name, Stream &out);
bool sdlogRemove(const char *name);
