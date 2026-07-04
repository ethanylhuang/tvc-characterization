// RYLR998 LoRa link (REYAX AT-command module on a hardware serial port).
//
// Everything is non-blocking: radioPump() drives a config state machine
// (probe -> configure -> ready, re-run automatically if the module reboots),
// parses incoming +RCV frames, and paces the TX queue — the module accepts
// one AT+SEND at a time and answers +OK/+ERR, so sends must be serialized.

#pragma once
#include <Arduino.h>

void radioBegin(void (*onPayload)(const char *line));
void radioPump();

// Queue an ASCII payload (no CR/LF inside) to the ground station.
// highPrio (ACKs, events) skips ahead of telemetry and is never dropped;
// normal-priority packets drop-oldest when the queue is full.
bool radioSend(const char *payload, bool highPrio = false);

bool radioReady();          // module answered the full config sequence
int radioLastRssi();        // of the last uplink we received (dBm)
int radioLastSnr();
unsigned long radioRxCount();
unsigned long radioTxErrors();
unsigned long radioMsSinceRx();
