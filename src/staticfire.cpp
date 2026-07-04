#include "staticfire.h"
#include "config.h"
#include "sdlog.h"
#include <limits.h>

struct Step {
  uint32_t tMs;
  char axis;   // 'p' | 'y'
  int us;
};

struct Plan {
  Step steps[SF_MAX_STEPS];
  int count = 0;
};

static Plan plans[3];  // index by fire number (1, 2); slot 0 unused
static SfHooks hook;

// Runtime-tunable config (defaults from config.h, "sf set <key> <val>").
static unsigned long cfgBiasMs = SF_BIAS_MS;
static unsigned long cfgTailMs = SF_TAIL_MS;
static unsigned long cfgArmToMs = SF_ARM_TIMEOUT_MS;
static int cfgTrigMg = SF_TRIG_MG;
static int cfgTrigN = SF_TRIG_N;
static int cfgTrigMode = 1;  // 1 = accel auto-detect, 0 = manual "sf fire" only
static int centerP = PITCH_CENTER_US;
static int centerY = YAW_CENTER_US;

static SfState state = SF_IDLE;
static unsigned long stateSinceMs = 0;
static int armedFire = 0;
static unsigned long t0Ms = 0;
static bool haveT0 = false;
static int planIndex = 0;
static unsigned long planEndMs = 0;

// Gyro bias calibration (pre-ignition, stillness-gated).
static bool biasDone = false;
static float biasDps[3] = {0, 0, 0};
static unsigned long biasStartMs = 0;
static unsigned long biasN = 0;
static double biasSum[3];
static float biasMin[3], biasMax[3];
static unsigned long lastRestartEventMs = 0;

// Post-burn bias re-check (starts well after burnout, inside TAIL).
static const unsigned long POST_BIAS_START_MS = 5000;
static unsigned long postN = 0;
static double postSum[3];
static float postMin[3], postMax[3];
static bool postDisturbed = false;

static int trigMetricMg = 0;
static int trigHits = 0;

static void setState(SfState next) {
  state = next;
  stateSinceMs = millis();
}

static const char *STATE_NAMES[] = {"IDLE", "BIAS", "ARMED", "FIRING", "TAIL"};
SfState sfStateCode() { return state; }
const char *sfStateName() { return STATE_NAMES[state]; }
long sfTrelMs() { return haveT0 ? (long)(millis() - t0Ms) : LONG_MIN; }
bool sfBiasDone() { return biasDone; }
float sfBiasDps(int axis) { return biasDps[axis]; }
int sfTrigMetricMg() { return trigMetricMg; }
int sfFireNumber() { return armedFire; }
bool sfPlanLoaded(int fire) { return fire >= 1 && fire <= 2 && plans[fire].count > 0; }

// Event = one line to every consumer: SD (as a CSV event row), radio, USB.
static void sfEvent(const char *text) {
  if (sdlogIsOpen()) {
    char row[192];
    char trel[16] = "";
    if (haveT0) snprintf(trel, sizeof(trel), "%ld", sfTrelMs());
    snprintf(row, sizeof(row), "%lu,%s,%d,%s,,,,,,,,,,,,,,,", millis(), trel, (int)state, text);
    sdlogLine(row);
  }
  if (hook.emit) hook.emit(text);
}

static void centerServos() {
  if (!hook.setServo) return;
  hook.setServo('p', centerP);
  hook.setServo('y', centerY);
}

static void resetBiasWindow() {
  biasStartMs = millis();
  biasN = 0;
  for (int i = 0; i < 3; i++) {
    biasSum[i] = 0;
    biasMin[i] = 1e9f;
    biasMax[i] = -1e9f;
  }
}

void sfInit(SfHooks hooks) {
  hook = hooks;
  pinMode(LED_PIN, OUTPUT);
  if (EXT_LED_PIN >= 0) pinMode(EXT_LED_PIN, OUTPUT);
}

// ---------- Plan upload ----------
// Spec string: "<t_ms>:<axis>:<us>,..." sorted by t, e.g.
// "0:p:1605,1000:p:1536,1800:p:1605". The ground station resolves degrees to
// microseconds with its calibrated tables before uploading — the firmware
// never guesses the deg->us mapping.

static unsigned int planChecksum(const Plan &p) {
  unsigned int ck = 0;
  for (int i = 0; i < p.count; i++) {
    ck = (ck + p.steps[i].tMs * 31u + (unsigned)p.steps[i].us * 7u + (unsigned)p.steps[i].axis) & 0xFFFF;
  }
  return ck;
}

bool sfPlanParse(int fire, const char *spec, char *err, size_t errLen) {
  if (fire < 1 || fire > 2) { snprintf(err, errLen, "fire must be 1 or 2"); return false; }
  if (state != SF_IDLE) { snprintf(err, errLen, "not idle"); return false; }

  Plan next;
  const char *s = spec;
  while (*s) {
    if (next.count >= SF_MAX_STEPS) { snprintf(err, errLen, "max %d steps", SF_MAX_STEPS); return false; }
    unsigned long t;
    char axis;
    int us, consumed = 0;
    if (sscanf(s, "%lu:%c:%d%n", &t, &axis, &us, &consumed) != 3 || consumed == 0) {
      snprintf(err, errLen, "bad step at '%.12s'", s);
      return false;
    }
    if (axis != 'p' && axis != 'y') { snprintf(err, errLen, "axis must be p|y"); return false; }
    if (us < MIN_PULSE_US || us > MAX_PULSE_US) { snprintf(err, errLen, "us out of range"); return false; }
    if (t > 60000) { snprintf(err, errLen, "t > 60s"); return false; }
    if (next.count > 0 && t < next.steps[next.count - 1].tMs) {
      snprintf(err, errLen, "steps not sorted");
      return false;
    }
    next.steps[next.count++] = {t, axis, us};
    s += consumed;
    if (*s == ',') s++;
    else if (*s != '\0') { snprintf(err, errLen, "bad separator"); return false; }
  }
  if (next.count == 0) { snprintf(err, errLen, "empty plan"); return false; }
  plans[fire] = next;
  return true;
}

void sfPlanSummary(int fire, char *out, size_t n) {
  if (!sfPlanLoaded(fire)) {
    snprintf(out, n, "plan%d empty", fire);
    return;
  }
  const Plan &p = plans[fire];
  snprintf(out, n, "plan%d steps=%d end=%lu ck=%u", fire, p.count,
           (unsigned long)p.steps[p.count - 1].tMs, planChecksum(p));
}

// ---------- Config ----------

bool sfSet(const char *key, long v, char *err, size_t errLen) {
  if (strcmp(key, "bias_ms") == 0 && v >= 1000 && v <= 60000) cfgBiasMs = v;
  else if (strcmp(key, "tail_ms") == 0 && v >= 3000 && v <= 60000) cfgTailMs = v;
  else if (strcmp(key, "arm_to_ms") == 0 && v >= 10000 && v <= 3600000) cfgArmToMs = v;
  else if (strcmp(key, "trig_mg") == 0 && v >= 50 && v <= 2000) cfgTrigMg = v;
  else if (strcmp(key, "trig_n") == 0 && v >= 1 && v <= 20) cfgTrigN = v;
  else if (strcmp(key, "trig_mode") == 0 && (v == 0 || v == 1)) cfgTrigMode = v;
  else { snprintf(err, errLen, "unknown key or value out of range"); return false; }
  return true;
}

void sfSetCenter(int pitchUs, int yawUs) {
  centerP = constrain(pitchUs, MIN_PULSE_US, MAX_PULSE_US);
  centerY = constrain(yawUs, MIN_PULSE_US, MAX_PULSE_US);
}

void sfCfgSummary(char *out, size_t n) {
  char p1[48], p2[48];
  sfPlanSummary(1, p1, sizeof(p1));
  sfPlanSummary(2, p2, sizeof(p2));
  snprintf(out, n,
           "bias_ms=%lu tail_ms=%lu arm_to_ms=%lu trig_mg=%d trig_n=%d trig_mode=%d center=%d/%d %s %s",
           cfgBiasMs, cfgTailMs, cfgArmToMs, cfgTrigMg, cfgTrigN, cfgTrigMode, centerP, centerY, p1, p2);
}

// ---------- Lifecycle ----------

bool sfArm(int fire, bool imuOk, char *err, size_t errLen) {
  if (state != SF_IDLE) { snprintf(err, errLen, "not idle (%s)", sfStateName()); return false; }
  if (!imuOk) { snprintf(err, errLen, "imu not ready"); return false; }
  if (!sfPlanLoaded(fire)) { snprintf(err, errLen, "no plan %d uploaded", fire); return false; }
  // A running "tlog" session log yields to the fire log.
  if (sdlogIsSession()) {
    sdlogClose();
    if (hook.emit) hook.emit("tlog closed for arm");
  }
  if (!sdlogOpen(fire)) { snprintf(err, errLen, "sd log open failed"); return false; }

  armedFire = fire;
  haveT0 = false;
  t0Ms = 0;
  planIndex = 0;
  planEndMs = plans[fire].steps[plans[fire].count - 1].tMs;
  biasDone = false;
  trigHits = 0;
  postN = 0;
  postDisturbed = false;

  centerServos();
  setState(SF_BIAS);
  resetBiasWindow();

  char meta[224];
  snprintf(meta, sizeof(meta), "meta fw=%s fire=%d log=%s", FW_VERSION, fire, sdlogName());
  sfEvent(meta);
  // The cfg summary contains no commas, so it drops straight into the event column.
  char cfg[176];
  sfCfgSummary(cfg, sizeof(cfg));
  snprintf(meta, sizeof(meta), "meta %s", cfg);
  sfEvent(meta);
  char msg[64];
  snprintf(msg, sizeof(msg), "arm fire=%d log=%s bias_start", fire, sdlogName());
  sfEvent(msg);
  return true;
}

static void triggerIgnition(const char *source) {
  haveT0 = true;
  t0Ms = millis();
  planIndex = 0;
  setState(SF_FIRING);
  char msg[64];
  snprintf(msg, sizeof(msg), "ignition metric=%dmg src=%s", trigMetricMg, source);
  sfEvent(msg);
}

bool sfFire(char *err, size_t errLen) {
  if (state == SF_ARMED) {
    triggerIgnition("manual");
    return true;
  }
  if (state == SF_BIAS) {
    sfEvent("warn manual fire before bias done");
    triggerIgnition("manual");
    return true;
  }
  snprintf(err, errLen, "not armed (%s)", sfStateName());
  return false;
}

static void closeLogAndIdle(const char *finalEvent) {
  sfEvent(finalEvent);
  unsigned long dropped = sdlogDropped();
  sdlogClose();
  if (hook.emit) {
    char msg[96];
    snprintf(msg, sizeof(msg), "log_closed %s bytes=%lu dropped=%lu", sdlogName(), sdlogBytes(), dropped);
    hook.emit(msg);  // radio/USB only — the file is already closed
  }
  haveT0 = false;  // stop t_rel from ticking forever in the post-fire IDLE
  setState(SF_IDLE);
}

bool sfDisarm(char *err, size_t errLen) {
  if (state != SF_BIAS && state != SF_ARMED) {
    snprintf(err, errLen, "no (state %s) - use abort", sfStateName());
    return false;
  }
  centerServos();
  closeLogAndIdle("disarm");
  return true;
}

void sfAbort(const char *reason) {
  centerServos();
  if (state == SF_IDLE) {
    if (hook.emit) hook.emit("abort (already idle) - servos centered");
    return;
  }
  char msg[96];
  snprintf(msg, sizeof(msg), "abort %s", reason && reason[0] ? reason : "operator");
  closeLogAndIdle(msg);
  armedFire = 0;
}

// ---------- Per-sample update ----------

static void accumulateBias(float gx, float gy, float gz) {
  const float g[3] = {gx, gy, gz};
  for (int i = 0; i < 3; i++) {
    biasSum[i] += g[i];
    biasMin[i] = min(biasMin[i], g[i]);
    biasMax[i] = max(biasMax[i], g[i]);
  }
  biasN++;

  // Stillness gate: any axis spreading more than ±SF_STILL_DPS across the
  // window means someone touched the stand — start the average over.
  for (int i = 0; i < 3; i++) {
    if (biasMax[i] - biasMin[i] > 2 * SF_STILL_DPS) {
      if (millis() - lastRestartEventMs > 1000) {
        lastRestartEventMs = millis();
        sfEvent("bias_restart movement detected");
      }
      resetBiasWindow();
      return;
    }
  }

  if (millis() - biasStartMs >= cfgBiasMs && biasN >= cfgBiasMs / 20) {
    for (int i = 0; i < 3; i++) biasDps[i] = (float)(biasSum[i] / biasN);
    biasDone = true;
    char msg[96];
    snprintf(msg, sizeof(msg), "bias_done %.4f %.4f %.4f dps n=%lu", biasDps[0], biasDps[1], biasDps[2], biasN);
    sfEvent(msg);
    setState(SF_ARMED);
    sfEvent("armed waiting for ignition");
  }
}

static void accumulatePostBias(float gx, float gy, float gz) {
  if (postDisturbed) return;
  const float g[3] = {gx, gy, gz};
  for (int i = 0; i < 3; i++) {
    if (postN == 0) {
      postSum[i] = 0;
      postMin[i] = postMax[i] = g[i];
    }
    postSum[i] += g[i];
    postMin[i] = min(postMin[i], g[i]);
    postMax[i] = max(postMax[i], g[i]);
  }
  postN++;
  for (int i = 0; i < 3; i++) {
    // Unlike the pre-fire window this doesn't restart — a smoldering motor or
    // wind gust just marks the re-check unusable rather than looping forever.
    if (postMax[i] - postMin[i] > 2 * SF_STILL_DPS) {
      postDisturbed = true;
      return;
    }
  }
}

void sfImuSample(float axG, float ayG, float azG,
                 float gxDps, float gyDps, float gzDps,
                 float fusedX, float fusedY, float fusedZ,
                 float tiltX, float tiltY,
                 int pCmdUs, int yCmdUs, int vbatMv) {
  // Trigger metric runs in every state so the ground station can sanity-check
  // the threshold against live data before arming.
  float magMg = sqrtf(axG * axG + ayG * ayG + azG * azG) * 1000.0f;
  trigMetricMg = (int)fabsf(magMg - 1000.0f);

  if (state == SF_BIAS) {
    accumulateBias(gxDps, gyDps, gzDps);
  } else if (state == SF_ARMED && cfgTrigMode == 1) {
    if (trigMetricMg >= cfgTrigMg) {
      if (++trigHits >= cfgTrigN) triggerIgnition("accel");
    } else {
      trigHits = 0;
    }
  } else if (state == SF_TAIL && haveT0 && (unsigned long)sfTrelMs() >= POST_BIAS_START_MS) {
    accumulatePostBias(gxDps, gyDps, gzDps);
  }

  if (!sdlogIsOpen()) return;
  char trel[16] = "";
  if (haveT0) snprintf(trel, sizeof(trel), "%ld", sfTrelMs());
  char row[224];
  snprintf(row, sizeof(row),
           "%lu,%s,%d,,%.4f,%.4f,%.4f,%.3f,%.3f,%.3f,%.2f,%.2f,%.2f,%.2f,%.2f,%d,%d,%d,%d",
           millis(), trel, (int)state,
           axG, ayG, azG, gxDps, gyDps, gzDps,
           fusedX, fusedY, fusedZ, tiltX, tiltY,
           pCmdUs, yCmdUs, vbatMv, trigMetricMg);
  sdlogLine(row);
}

// ---------- Time-driven update ----------

static void updateLed() {
  unsigned long ms = millis();
  bool on = false;
  switch (state) {
    case SF_IDLE:   on = (ms % 2000) < 60; break;                       // heartbeat blip
    case SF_BIAS:   on = (ms % 1000) < 60 || ((ms % 1000) >= 140 && (ms % 1000) < 200); break;  // double blink
    case SF_ARMED:  on = (ms % 200) < 100; break;                       // fast 5 Hz
    case SF_FIRING: on = (unsigned long)sfTrelMs() < LED_SYNC_MS; break; // camera sync: solid, then dark
    case SF_TAIL:   on = (ms % 1000) < 500; break;
  }
  digitalWrite(LED_PIN, on);
  if (EXT_LED_PIN >= 0) digitalWrite(EXT_LED_PIN, on);
}

void sfTick() {
  unsigned long now = millis();

  if (state == SF_ARMED && now - stateSinceMs > cfgArmToMs) {
    centerServos();
    closeLogAndIdle("arm_timeout auto disarm");
  }

  if (state == SF_FIRING) {
    const Plan &p = plans[armedFire];
    long trel = sfTrelMs();
    while (planIndex < p.count && trel >= (long)p.steps[planIndex].tMs) {
      const Step &st = p.steps[planIndex];
      if (hook.setServo) hook.setServo(st.axis, st.us);
      char msg[48];
      snprintf(msg, sizeof(msg), "step %d %c %d at %lu", planIndex, st.axis, st.us, (unsigned long)st.tMs);
      sfEvent(msg);
      planIndex++;
    }
    if (planIndex >= p.count) {
      setState(SF_TAIL);
      sfEvent("plan_done holding through burnout");
    }
  }

  if (state == SF_TAIL && haveT0 && (unsigned long)sfTrelMs() >= cfgTailMs) {
    if (!postDisturbed && postN >= 200) {
      char msg[112];
      snprintf(msg, sizeof(msg), "post_bias %.4f %.4f %.4f dps n=%lu delta %.4f %.4f %.4f",
               (float)(postSum[0] / postN), (float)(postSum[1] / postN), (float)(postSum[2] / postN), postN,
               (float)(postSum[0] / postN) - biasDps[0],
               (float)(postSum[1] / postN) - biasDps[1],
               (float)(postSum[2] / postN) - biasDps[2]);
      sfEvent(msg);
    } else {
      sfEvent("post_bias skipped (movement or short tail)");
    }
    closeLogAndIdle("tail_done");
  }

  // Sync during the burn can stall the card for tens of ms — defer it until
  // well past the last plan step; the ring buffer carries the difference.
  bool burnWindow = state == SF_FIRING ||
                    (state == SF_TAIL && haveT0 && sfTrelMs() < (long)(planEndMs + 1500));
  sdlogPump(!burnWindow);

  updateLed();
}
