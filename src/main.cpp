#include <Arduino.h>
#include <Wire.h>
#include <Servo.h>
#include "SparkFun_ISM330DHCX.h"

// ---------- Servo / TVC ----------
// Wiring: pitch servo on pin 5, yaw servo on pin 6.
const int PITCH_PIN = 5;
const int YAW_PIN = 6;
const int MIN_PULSE_US = 555;
const int MAX_PULSE_US = 2600;
// Microseconds that give 0 deg gimbal deflection (from the lookup tables).
const int PITCH_CENTER_US = 1605;
const int YAW_CENTER_US = 1640;

Servo pitchServo;
Servo yawServo;

// ---------- IMU ----------
const int SDA_PIN = 18;
const int SCL_PIN = 19;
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
unsigned long printIntervalMs = 50;  // streaming period (ms); runtime-settable via "r <ms>"
bool imuReady = false;

// ---------- Serial command buffer ----------
char line[32];
byte lineLength = 0;

// Forward declarations (a .cpp does not auto-generate prototypes like a .ino).
void readSerial(char c);
void handleCommand(char *text);

// Normalize an angle to (-180, 180]. atan2 returns angles on that branch, so the
// complementary filter must take the shortest path across the ±180 seam.
float wrapDeg(float a) {
  a = fmodf(a + 180.0f, 360.0f);
  if (a < 0.0f) a += 360.0f;
  return a - 180.0f;
}

void setup() {
  Serial.begin(115200);
  while (!Serial && millis() < 2000) {}

  pitchServo.attach(PITCH_PIN, MIN_PULSE_US, MAX_PULSE_US);
  yawServo.attach(YAW_PIN, MIN_PULSE_US, MAX_PULSE_US);
  pitchServo.writeMicroseconds(PITCH_CENTER_US);
  yawServo.writeMicroseconds(YAW_CENTER_US);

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
}

void loop() {
  while (Serial.available() > 0) {
    readSerial(Serial.read());
  }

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

    // Complementary filter: integrate the gyro, then correct 2% toward the
    // accelerometer along the SHORTEST angular path (wrapping the difference),
    // and keep the result wrapped. The old plain blend (0.98*gyro + 0.02*accel)
    // pulled the wrong way for any axis sitting near the atan2 ±180 seam — which
    // is where pitch lives — making its fused angle run off during motion.
    float predX = angleX + (gyroData.xData / 1000.0) * dt;
    angleX = wrapDeg(predX + 0.02 * wrapDeg(accelAngleX - predX));
    float predY = angleY + (gyroData.yData / 1000.0) * dt;
    angleY = wrapDeg(predY + 0.02 * wrapDeg(accelAngleY - predY));
    angleZ = wrapDeg(angleZ + (gyroData.zData / 1000.0) * dt);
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

void readSerial(char c) {
  if (c == '\r' || c == '\n') {
    if (lineLength > 0) {
      line[lineLength] = '\0';
      handleCommand(line);
      lineLength = 0;
    }
    return;
  }

  if (lineLength < sizeof(line) - 1) {
    line[lineLength++] = c;
  }
}

// Commands: "p <us>" set pitch pulse, "y <us>" set yaw pulse, "r <ms>" set the
// serial streaming period. The web UI converts a commanded gimbal angle into us.
void handleCommand(char *text) {
  char cmd[8];
  int val;
  if (sscanf(text, "%7s %d", cmd, &val) != 2) return;

  // Constrain per-branch: servo pulses clamp to the pulse range, but "r <ms>"
  // has its own range, so the clamp can't be shared before dispatch.
  if (strcmp(cmd, "p") == 0) {
    pitchServo.writeMicroseconds(constrain(val, MIN_PULSE_US, MAX_PULSE_US));
  } else if (strcmp(cmd, "y") == 0) {
    yawServo.writeMicroseconds(constrain(val, MIN_PULSE_US, MAX_PULSE_US));
  } else if (strcmp(cmd, "r") == 0) {
    printIntervalMs = (unsigned long) constrain(val, 5, 1000);
  }
}
