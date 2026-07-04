// TVC characterization rig + static-fire ground station firmware (Teensy 4.1).
//
// Two command links, one dispatcher:
//   USB serial   — everything the bench web UI always used (p/y/r + streams)
//   RYLR998 LoRa — same commands wirelessly, plus telemetry/event downlink
//
// Reliability: a command may arrive wrapped as "!<seq> <cmd>". The reply goes
// back as "@<seq> ok ..." or "@<seq> err ...", and a retransmit of the same
// seq re-sends the cached reply WITHOUT re-executing — so the ground station
// can retry over a lossy link and idempotency is guaranteed per command.
//
// The static-fire sequences run entirely on this board (LoRa is far too slow
// to close a 100 Hz loop from the laptop): see staticfire.cpp. Full-rate IMU
// data goes to the built-in SD card; the radio carries ~5-10 Hz telemetry.

#include <Arduino.h>
#include <Wire.h>
#include <Servo.h>
#include <climits>
#include "SparkFun_ISM330DHCX.h"
#include "config.h"
#include "radio.h"
#include "sdlog.h"
#include "staticfire.h"

// ---------- Servo / TVC ----------
Servo pitchServo;
Servo yawServo;
int pitchCmdUs = PITCH_CENTER_US;
int yawCmdUs = YAW_CENTER_US;

// ---------- IMU ----------
SparkFun_ISM330DHCX imu;
sfe_ism_data_t accelData;
sfe_ism_data_t gyroData;
float angleX = 0.0;
float angleY = 0.0;
float angleZ = 0.0;
// Latest accelerometer-only tilt (drift-free absolute angle, used by static mode).
float accelX = 0.0;
float accelY = 0.0;
unsigned long lastMicros = 0;
unsigned long lastPrint = 0;
unsigned long printIntervalMs = 50;  // USB streaming period; runtime-settable via "r <ms>"
bool imuReady = false;
bool accelHighRange = false;  // 16 g during a fire (thrust + vibration), 4 g on the bench

// ---------- Battery ----------
int vbatMv = 0;
unsigned long lastVbatMs = 0;

// ---------- Telemetry ----------
bool telemEnabled = true;
uint16_t telemSeq = 0;
unsigned long lastTelemMs = 0;

// ---------- Command sources ----------
enum Source { SRC_USB = 0, SRC_RADIO = 1 };
char usbLine[200];
byte usbLineLength = 0;
// Retransmit cache for the "!seq" reliable layer, per source.
unsigned long lastSeq[2] = {0, 0};
char lastReply[2][200];

void handleLine(char *text, Source src);

float wrapDeg(float a) {
  a = fmodf(a + 180.0f, 360.0f);
  if (a < 0.0f) a += 360.0f;
  return a - 180.0f;
}

// ---------- Output routing ----------

static void sendTo(Source src, const char *text) {
  if (src == SRC_USB) Serial.println(text);
  else radioSend(text, true);  // replies are high-priority: the ground is waiting
}

// Events fan out everywhere: SD (staticfire adds the CSV row), radio, USB.
static void broadcastEvent(const char *text) {
  char line[224];
  snprintf(line, sizeof(line), "E,%lu,%s", millis(), text);
  Serial.println(line);
  if (radioReady()) radioSend(line, true);
}

static void applyServo(char axis, int us) {
  us = constrain(us, MIN_PULSE_US, MAX_PULSE_US);
  if (axis == 'p') {
    pitchServo.writeMicroseconds(us);
    pitchCmdUs = us;
  } else if (axis == 'y') {
    yawServo.writeMicroseconds(us);
    yawCmdUs = us;
  }
}

// ---------- Command execution ----------
// Every command fills `reply` ("ok ..." / "err ..." / query result).

static void execute(char *cmd, char *reply, size_t replyLen) {
  char *save = nullptr;
  char *word = strtok_r(cmd, " ", &save);
  if (!word) { snprintf(reply, replyLen, "err empty"); return; }
  char err[64] = "";

  // Single-axis pulse: locked out while a static-fire owns the servos, so a
  // stray bench command can't wiggle the gimbal during bias cal or the burn.
  if ((strcmp(word, "p") == 0 || strcmp(word, "y") == 0)) {
    char axis = word[0];
    char *val = strtok_r(nullptr, " ", &save);
    if (!val) { snprintf(reply, replyLen, "err usage: %c <us>", axis); return; }
    if (sfStateCode() != SF_IDLE) { snprintf(reply, replyLen, "err servos locked (%s)", sfStateName()); return; }
    applyServo(axis, atoi(val));
    snprintf(reply, replyLen, "ok %c %d", axis, axis == 'p' ? pitchCmdUs : yawCmdUs);
    return;
  }

  if (strcmp(word, "r") == 0) {
    char *val = strtok_r(nullptr, " ", &save);
    if (!val) { snprintf(reply, replyLen, "err usage: r <ms>"); return; }
    printIntervalMs = (unsigned long)constrain(atoi(val), 5, 1000);
    snprintf(reply, replyLen, "ok r %lu", printIntervalMs);
    return;
  }

  if (strcmp(word, "ping") == 0) {
    snprintf(reply, replyLen, "pong %lu %s %s", millis(), sfStateName(), FW_VERSION);
    return;
  }

  if (strcmp(word, "vbat") == 0) {
    snprintf(reply, replyLen, "vbat %d", vbatMv);
    return;
  }

  // Session telemetry log: full-rate IMU/servo rows to tlm_###.csv while IDLE
  // (bench characterization, field checkout). Arming closes it automatically —
  // the fire log takes over the single open-file slot.
  if (strcmp(word, "tlog") == 0) {
    char *val = strtok_r(nullptr, " ", &save);
    bool want = !val || atoi(val) != 0;
    if (want) {
      if (sfStateCode() != SF_IDLE) { snprintf(reply, replyLen, "err busy (%s)", sfStateName()); return; }
      if (sdlogIsOpen()) { snprintf(reply, replyLen, "err log already open %s", sdlogName()); return; }
      if (!sdlogOpenSession()) { snprintf(reply, replyLen, "err sd open failed"); return; }
      snprintf(reply, replyLen, "ok tlog %s", sdlogName());
    } else {
      if (!sdlogIsSession()) { snprintf(reply, replyLen, "err no session log open"); return; }
      sdlogClose();
      snprintf(reply, replyLen, "ok tlog closed %s bytes=%lu dropped=%lu",
               sdlogName(), sdlogBytes(), sdlogDropped());
    }
    return;
  }

  if (strcmp(word, "telem") == 0) {
    char *val = strtok_r(nullptr, " ", &save);
    telemEnabled = !val || atoi(val) != 0;
    snprintf(reply, replyLen, "ok telem %d", telemEnabled ? 1 : 0);
    return;
  }

  if (strcmp(word, "sf") == 0) {
    char *sub = strtok_r(nullptr, " ", &save);
    if (!sub) { snprintf(reply, replyLen, "err usage: sf plan|center|set|get|arm|fire|disarm|abort|status"); return; }

    if (strcmp(sub, "plan") == 0) {
      char *n = strtok_r(nullptr, " ", &save);
      char *spec = strtok_r(nullptr, " ", &save);
      if (!n || !spec) { snprintf(reply, replyLen, "err usage: sf plan <1|2> <t:axis:us,...>"); return; }
      if (!sfPlanParse(atoi(n), spec, err, sizeof(err))) { snprintf(reply, replyLen, "err %s", err); return; }
      char sum[64];
      sfPlanSummary(atoi(n), sum, sizeof(sum));
      snprintf(reply, replyLen, "ok %s", sum);
      return;
    }
    if (strcmp(sub, "center") == 0) {
      char *pv = strtok_r(nullptr, " ", &save);
      char *yv = strtok_r(nullptr, " ", &save);
      if (!pv || !yv) { snprintf(reply, replyLen, "err usage: sf center <p_us> <y_us>"); return; }
      if (sfStateCode() != SF_IDLE) { snprintf(reply, replyLen, "err not idle"); return; }
      sfSetCenter(atoi(pv), atoi(yv));
      snprintf(reply, replyLen, "ok center %d %d", atoi(pv), atoi(yv));
      return;
    }
    if (strcmp(sub, "set") == 0) {
      char *key = strtok_r(nullptr, " ", &save);
      char *val = strtok_r(nullptr, " ", &save);
      if (!key || !val) { snprintf(reply, replyLen, "err usage: sf set <key> <val>"); return; }
      if (!sfSet(key, atol(val), err, sizeof(err))) { snprintf(reply, replyLen, "err %s", err); return; }
      snprintf(reply, replyLen, "ok %s=%s", key, val);
      return;
    }
    if (strcmp(sub, "get") == 0) {
      char sum[192];
      sfCfgSummary(sum, sizeof(sum));
      snprintf(reply, replyLen, "ok %s", sum);
      return;
    }
    if (strcmp(sub, "arm") == 0) {
      char *n = strtok_r(nullptr, " ", &save);
      if (!n) { snprintf(reply, replyLen, "err usage: sf arm <1|2>"); return; }
      if (!sfArm(atoi(n), imuReady, err, sizeof(err))) { snprintf(reply, replyLen, "err %s", err); return; }
      // Thrust + combustion vibration would clip the bench-friendly 4 g range.
      if (imuReady) { imu.setAccelFullScale(ISM_16g); accelHighRange = true; }
      snprintf(reply, replyLen, "ok arming fire=%s log=%s", n, sdlogName());
      return;
    }
    if (strcmp(sub, "fire") == 0) {
      if (!sfFire(err, sizeof(err))) { snprintf(reply, replyLen, "err %s", err); return; }
      snprintf(reply, replyLen, "ok fire manual");
      return;
    }
    if (strcmp(sub, "disarm") == 0) {
      if (!sfDisarm(err, sizeof(err))) { snprintf(reply, replyLen, "err %s", err); return; }
      snprintf(reply, replyLen, "ok disarmed");
      return;
    }
    if (strcmp(sub, "abort") == 0) {
      sfAbort("operator");
      snprintf(reply, replyLen, "ok abort");
      return;
    }
    if (strcmp(sub, "status") == 0) {
      char trel[16] = "-";
      if (sfTrelMs() != LONG_MIN) snprintf(trel, sizeof(trel), "%ld", sfTrelMs());
      snprintf(reply, replyLen,
               "status %s trel=%s imu=%d sd=%d log=%s bytes=%lu drop=%lu bias=%d trig=%dmg vbat=%d rssi=%d",
               sfStateName(), trel, imuReady ? 1 : 0, sdlogCardOk() ? 1 : 0,
               sdlogIsOpen() ? sdlogName() : "-", sdlogBytes(), sdlogDropped(),
               sfBiasDone() ? 1 : 0, sfTrigMetricMg(), vbatMv, radioLastRssi());
      return;
    }
    snprintf(reply, replyLen, "err unknown sf %s", sub);
    return;
  }

  if (strcmp(word, "log") == 0) {
    char *sub = strtok_r(nullptr, " ", &save);
    char *name = strtok_r(nullptr, " ", &save);
    if (!sub) { snprintf(reply, replyLen, "err usage: log ls|cat|rm"); return; }
    if (strcmp(sub, "ls") == 0) {
      sdlogList(Serial);
      snprintf(reply, replyLen, "ok ls");
      return;
    }
    if (strcmp(sub, "cat") == 0 && name) {
      // A multi-MB dump stalls the loop for seconds — never while armed/firing.
      if (sfStateCode() != SF_IDLE) { snprintf(reply, replyLen, "err busy (%s)", sfStateName()); return; }
      Serial.print("----BEGIN ");
      Serial.print(name);
      Serial.println("----");
      bool ok = sdlogCat(name, Serial);
      Serial.println("----END----");
      snprintf(reply, replyLen, ok ? "ok cat %s" : "err cat %s", name);
      return;
    }
    if (strcmp(sub, "rm") == 0 && name) {
      if (sfStateCode() != SF_IDLE) { snprintf(reply, replyLen, "err busy (%s)", sfStateName()); return; }
      snprintf(reply, replyLen, sdlogRemove(name) ? "ok rm %s" : "err rm %s", name);
      return;
    }
    snprintf(reply, replyLen, "err usage: log ls|cat <name>|rm <name>");
    return;
  }

  snprintf(reply, replyLen, "err unknown cmd %s", word);
}

// The SD dump commands write megabytes straight to Serial — over the radio
// they would take hours at 240 B/packet, so they are USB-only.
static bool usbOnly(const char *cmd) {
  return strncmp(cmd, "log ", 4) == 0 || strcmp(cmd, "log") == 0;
}

void handleLine(char *text, Source src) {
  // Reliable wrapper: "!<seq> <cmd>" -> "@<seq> <reply>", replay-safe.
  if (text[0] == '!') {
    char *save = nullptr;
    char *seqTok = strtok_r(text + 1, " ", &save);
    char *rest = strtok_r(nullptr, "", &save);
    if (!seqTok || !rest) return;
    unsigned long seq = strtoul(seqTok, nullptr, 10);

    if (seq == lastSeq[src] && lastReply[src][0]) {
      sendTo(src, lastReply[src]);  // retransmit: replay the reply, don't re-execute
      return;
    }
    // Any other seq — lower included — is new work. The link is FIFO (one
    // radio channel / one USB stream), so a late duplicate of an older seq
    // can only arrive while it still equals lastSeq (replayed above); a lower
    // seq here means the web app reloaded and its counter restarted at 1.
    // Dropping those bricked radio commands until the next Teensy reboot.

    char reply[200];
    if (src == SRC_RADIO && usbOnly(rest)) {
      snprintf(reply, sizeof(reply), "err usb only");
    } else {
      execute(rest, reply, sizeof(reply));
    }
    lastSeq[src] = seq;
    snprintf(lastReply[src], sizeof(lastReply[src]), "@%lu %s", seq, reply);
    sendTo(src, lastReply[src]);
    return;
  }

  // Bare command (legacy web UI / hand-typed). p/y/r stay silent on success
  // so the original 3-command protocol behaves exactly as before over USB.
  char first = text[0];
  bool legacyQuiet = (first == 'p' || first == 'y' || first == 'r') && text[1] == ' ';
  char reply[200];
  if (src == SRC_RADIO && usbOnly(text)) snprintf(reply, sizeof(reply), "err usb only");
  else execute(text, reply, sizeof(reply));
  if (legacyQuiet && strncmp(reply, "ok", 2) == 0) return;
  sendTo(src, reply);
}

static void onRadioPayload(const char *payload) {
  char buf[256];
  strncpy(buf, payload, sizeof(buf) - 1);
  buf[sizeof(buf) - 1] = '\0';
  handleLine(buf, SRC_RADIO);
}

void readSerial(char c) {
  if (c == '\r' || c == '\n') {
    if (usbLineLength > 0) {
      usbLine[usbLineLength] = '\0';
      handleLine(usbLine, SRC_USB);
      usbLineLength = 0;
    }
    return;
  }
  if (usbLineLength < sizeof(usbLine) - 1) {
    usbLine[usbLineLength++] = c;
  }
}

// ---------- Telemetry ----------

static void sendTelemetry() {
  if (!telemEnabled) return;
  unsigned long period = TELEM_IDLE_MS;
  SfState s = sfStateCode();
  if (s == SF_BIAS || s == SF_ARMED) period = TELEM_PREP_MS;
  else if (s == SF_FIRING || s == SF_TAIL) period = TELEM_HOT_MS;

  unsigned long now = millis();
  if (now - lastTelemMs < period) return;
  lastTelemMs = now;

  char trel[16] = "";
  if (sfTrelMs() != LONG_MIN) snprintf(trel, sizeof(trel), "%ld", sfTrelMs());

  int flags = (imuReady ? 1 : 0) | (sdlogCardOk() ? 2 : 0) | (sdlogIsOpen() ? 4 : 0) |
              (sfBiasDone() ? 8 : 0) | (sfPlanLoaded(sfFireNumber() ? sfFireNumber() : 1) ? 16 : 0) |
              (sdlogDropped() > 0 ? 32 : 0);

  char pkt[160];
  snprintf(pkt, sizeof(pkt), "T,%u,%lu,%d,%s,%.2f,%.2f,%.1f,%d,%d,%d,%d,%d,%d",
           telemSeq++, now, (int)sfStateCode(), trel,
           angleX, angleY, angleZ, sfTrigMetricMg(),
           pitchCmdUs, yawCmdUs, vbatMv, flags, radioLastRssi());
  if (radioReady()) radioSend(pkt, false);
  // Also over USB, so the Ground Station page can be rehearsed on the bench
  // (and pio monitor shows the same picture the operator sees).
  Serial.println(pkt);
}

static void updateVbat() {
  if (VBAT_PIN < 0) return;
  unsigned long now = millis();
  if (now - lastVbatMs < 100) return;
  lastVbatMs = now;
  int raw = analogRead(VBAT_PIN);
  int mv = (int)(raw * (3300.0f / 4095.0f) * VBAT_RATIO);
  vbatMv = vbatMv == 0 ? mv : (vbatMv * 7 + mv) / 8;  // light smoothing
}

// ---------- Setup / loop ----------

void setup() {
  Serial.begin(115200);
  while (!Serial && millis() < 2000) {}

  pitchServo.attach(PITCH_PIN, MIN_PULSE_US, MAX_PULSE_US);
  yawServo.attach(YAW_PIN, MIN_PULSE_US, MAX_PULSE_US);
  applyServo('p', PITCH_CENTER_US);
  applyServo('y', YAW_CENTER_US);

#if defined(TEENSYDUINO)
  Wire.setSDA(SDA_PIN);
  Wire.setSCL(SCL_PIN);
  Wire.begin();
#else
  Wire.begin();
#endif
  Wire.setClock(400000);

  if (imu.begin(Wire, ISM330DHCX_ADDRESS_HIGH) ||
      imu.begin(Wire, ISM330DHCX_ADDRESS_LOW)) {
    imu.deviceReset();
    unsigned long resetStart = millis();
    while (!imu.getDeviceReset() && millis() - resetStart < 100) delay(1);

    if (imu.getDeviceReset()) {
      imu.setDeviceConfig();
      imu.setBlockDataUpdate();
      imu.setAccelDataRate(ISM_XL_ODR_104Hz);
      imu.setAccelFullScale(ISM_4g);
      imu.setGyroDataRate(ISM_GY_ODR_104Hz);
      imu.setGyroFullScale(ISM_500dps);
      imuReady = true;
    }
  }

  if (VBAT_PIN >= 0) {
    analogReadResolution(12);
    analogReadAveraging(8);
  }

  SfHooks hooks;
  hooks.setServo = applyServo;
  hooks.emit = broadcastEvent;
  sfInit(hooks);

  sdlogInit();  // ok to fail here (no card yet) — sf arm re-probes
  radioBegin(onRadioPayload);
}

void loop() {
  while (Serial.available() > 0) {
    readSerial(Serial.read());
  }
  radioPump();

  if (imuReady && imu.checkStatus()) {
    imu.getAccel(&accelData);
    imu.getGyro(&gyroData);

    float accelAngleX = atan2(accelData.yData, accelData.zData) * 57.2957795;
    float accelAngleY = atan2(-accelData.xData,
                              sqrt(accelData.yData * accelData.yData +
                                   accelData.zData * accelData.zData)) *
                        57.2957795;
    accelX = accelAngleX;
    accelY = accelAngleY;

    unsigned long now = micros();
    if (lastMicros == 0) {
      angleX = accelAngleX;
      angleY = accelAngleY;
      lastMicros = now;
    }

    float dt = (now - lastMicros) / 1000000.0;
    lastMicros = now;

    // Bias-corrected rates once the pre-fire calibration has run — this is
    // what makes the fused angle trustworthy through the burn.
    float gx = gyroData.xData / 1000.0f;
    float gy = gyroData.yData / 1000.0f;
    float gz = gyroData.zData / 1000.0f;
    if (sfBiasDone()) {
      gx -= sfBiasDps(0);
      gy -= sfBiasDps(1);
      gz -= sfBiasDps(2);
    }

    // Complementary filter: integrate the gyro, then correct toward the
    // accelerometer along the SHORTEST angular path (wrapping the difference).
    // During FIRING/TAIL the accelerometer reads thrust + combustion vibration,
    // not gravity, so its authority drops 10x and the gyro carries the angle.
    SfState s = sfStateCode();
    float accelGain = (s == SF_FIRING || s == SF_TAIL) ? 0.002f : 0.02f;
    float predX = angleX + gx * dt;
    angleX = wrapDeg(predX + accelGain * wrapDeg(accelAngleX - predX));
    float predY = angleY + gy * dt;
    angleY = wrapDeg(predY + accelGain * wrapDeg(accelAngleY - predY));
    angleZ = wrapDeg(angleZ + gz * dt);

    // Full-rate feed to the static-fire controller (bias cal, ignition
    // detection, SD sample row). Gyro raw so the log stays unprocessed.
    sfImuSample(accelData.xData / 1000.0f, accelData.yData / 1000.0f, accelData.zData / 1000.0f,
                gyroData.xData / 1000.0f, gyroData.yData / 1000.0f, gyroData.zData / 1000.0f,
                angleX, angleY, angleZ, accelX, accelY,
                pitchCmdUs, yawCmdUs, vbatMv);
  }

  sfTick();
  updateVbat();
  sendTelemetry();

  // Restore the bench accelerometer range once a fire cycle fully ends.
  if (accelHighRange && sfStateCode() == SF_IDLE) {
    if (imuReady) imu.setAccelFullScale(ISM_4g);
    accelHighRange = false;
  }

  unsigned long ms = millis();
  if (ms - lastPrint >= printIntervalMs) {
    lastPrint = ms;
    // "ms <n> " timestamp prefix on each line so the host can time-stamp samples.
    Serial.print("ms ");
    Serial.print(ms);
    Serial.print(" angle deg X: ");
    Serial.print(angleX, 2);
    Serial.print(" Y: ");
    Serial.print(angleY, 2);
    Serial.print(" Z: ");
    Serial.println(angleZ, 2);
    // Accelerometer-only tilt (X, Y); the web uses this in static mode.
    Serial.print("ms ");
    Serial.print(ms);
    Serial.print(" accel deg X: ");
    Serial.print(accelX, 2);
    Serial.print(" Y: ");
    Serial.println(accelY, 2);
  }
}
