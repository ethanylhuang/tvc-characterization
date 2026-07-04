// Static-fire controller: owns the arm/fire lifecycle, the SD log file, the
// uploaded step plans, and the sync LED.
//
// Lifecycle (one "sf arm <n>" drives the whole pre-ignition sequence):
//
//   IDLE --sf arm--> BIAS   log file pre-created, servos centered, gyro bias
//                           averages over a stillness-gated window (restarts
//                           if the stand is disturbed)
//        --auto----> ARMED  waiting for ignition; countdown can proceed.
//                           t0 comes from the accelerometer (|a| deviating
//                           from 1 g for N consecutive samples) — the igniter
//                           delay does not need to be guessed. "sf fire" is
//                           the manual fallback.
//        --detect--> FIRING t0 latched, LED solid for the camera sync flash,
//                           plan steps execute on millis() relative to t0
//        --plan end-> TAIL  centered, still logging (post-burn bias re-check)
//        --tail end-> IDLE  log closed
//
// "sf abort" from anywhere: center, close the log, back to IDLE.

#pragma once
#include <Arduino.h>

enum SfState { SF_IDLE = 0, SF_BIAS = 1, SF_ARMED = 2, SF_FIRING = 3, SF_TAIL = 4 };

struct SfHooks {
  void (*setServo)(char axis, int us);   // 'p' or 'y', raw microseconds
  void (*emit)(const char *text);        // broadcast an event (radio + USB)
};

void sfInit(SfHooks hooks);

// Command surface (called from the dispatcher). Each returns true on success
// and otherwise writes a short reason into err.
bool sfPlanParse(int fire, const char *spec, char *err, size_t errLen);
bool sfArm(int fire, bool imuOk, char *err, size_t errLen);
bool sfFire(char *err, size_t errLen);      // manual t0
bool sfDisarm(char *err, size_t errLen);    // graceful, only before ignition
void sfAbort(const char *reason);           // always safe, from any state
bool sfSet(const char *key, long value, char *err, size_t errLen);
void sfSetCenter(int pitchUs, int yawUs);
void sfCfgSummary(char *out, size_t n);     // "cfg k=v ..." for verification
void sfPlanSummary(int fire, char *out, size_t n);

// Per-IMU-frame update: bias accumulation, ignition detection, CSV sample row.
// accel in g, gyro in deg/s (raw, uncorrected), angles in deg.
void sfImuSample(float axG, float ayG, float azG,
                 float gxDps, float gyDps, float gzDps,
                 float fusedX, float fusedY, float fusedZ,
                 float tiltX, float tiltY,
                 int pCmdUs, int yCmdUs, int vbatMv);

// Time-driven update: plan steps, timeouts, LED pattern, log pump. Call every loop.
void sfTick();

SfState sfStateCode();
const char *sfStateName();
long sfTrelMs();            // ms since t0, LONG_MIN when no t0 yet
bool sfBiasDone();
float sfBiasDps(int axis);  // 0..2 -> x,y,z (valid once sfBiasDone())
int sfTrigMetricMg();       // latest |{|a|}-1g| in milli-g (trigger input)
int sfFireNumber();         // armed/last fire number, 0 = none
bool sfPlanLoaded(int fire);
