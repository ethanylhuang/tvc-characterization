---
title: "TVC Mount Characterization & Flight-Feasibility Report"
subtitle: "Two-axis thrust-vector-control gimbal — pitch and yaw — final"
date: "2026-06-24"
geometry: margin=1in
---

# 1. Executive summary and recommendation

This report measures how well a two-axis thrust-vector-control (TVC) gimbal mount performs and answers one practical question: **is it good enough to fly a small rocket, and what should be improved first?** Six automated tests were run on each axis (pitch and yaw). Every test commands the servo directly in microseconds and watches the resulting tilt with an on-board motion sensor, so the numbers describe the *physical mount itself*, not any calibration table on top.

Two measurement bugs found during earlier rounds (a firmware angle-filter error and a flaw in the deadband test) have been **fixed**, and this report is built entirely from corrected data. As a result the speed (reaction-time) numbers — previously unmeasurable — are now solid.

## Recommendation: **GO, with two items to address.**

The mount is strong on every property that is hard to change, and the two soft spots are well understood and fixable:

- **Strong (wide margins):** pushing power, repeatability, axis independence, and swing speed.
- **Watch item 1 — backlash (~1° worst case):** the main mechanical limit on aiming precision. Reduce it before precision work.
- **Watch item 2 — yaw reaction speed and its rate sensor:** the yaw gimbal *moves* fast, but its rate gyro doesn't cleanly track yaw motion, which both limits how precisely we can confirm yaw reaction speed and would hurt a closed-loop controller that relies on that sensor. Worth investigating.

The scorecard puts everything against what a representative small rocket needs. Each bar is *measured ÷ required*; anything above the dashed line passes.

![**Feasibility scorecard.** Bars above the dashed line meet the requirement for a representative 1 kg / 30 N rocket. Pushing power, repeatability, cross-axis isolation, and slew pass widely. Pitch reaction speed now passes comfortably; yaw sits right at the line. Backlash is marginal.](charts/scorecard.png){width=95%}

| What | Pitch | Yaw | Status |
|---|---|---|---|
| Pushing power (control authority) | 13× needed | 11× (5× on short side) | strong |
| Repeatability | 0.04° | 0.05° | strong |
| Axis independence | 0.9% leak | 0.4% leak | strong |
| Swing speed (slew) | ~360 °/s | fast (>200 °/s) | strong |
| Reaction speed (bandwidth) | ~6.4 /s | ~3.9 /s | pitch good, yaw marginal |
| Backlash (aim precision) | 0.4–1.0° | 0.6–0.7° | marginal |

---

# 2. How to read this report

**The rig.** A small board (Teensy) drives two servos — one for pitch, one for yaw — that tilt a gimbal. A motion sensor (IMU) is bolted to the moving part and reports how far it has tilted.

**How "deflection" is measured.** The sensor reports tilt as two numbers (a forward/back tilt and a left/right tilt). When one gimbal axis moves, it tips the sensor in some fixed direction that depends on how the sensor is mounted. Each test first *discovers* that direction, then measures how far the sensor tipped along it. The result is a single **gimbal deflection angle** that doesn't depend on the exact sensor mounting. Whatever tilt shows up *across* that direction is leakage onto the other axis — which is what the cross-axis test measures.

**Two angle signals.** The sensor gives a raw accelerometer tilt (accurate when still, but jolted by the mount's own motion during a fast move) and a gyro-blended "fused" tilt (smooth through motion, when the gyro is working). This report uses whichever is correct for each measurement, and says which.

**Commands are in microseconds (µs).** Servos are positioned by a pulse width. We sweep that directly rather than through a degrees-to-µs table, so the tests measure the real hardware.

**"Margin" means measured ÷ required** — above 1.0 passes.

The next sections cover each test: **what it does**, **why it matters for flight**, **what data it records**, and **what we found**.

---

# 3. Range and pushing power

**What it does.** Commands each axis to five evenly spaced positions across its full travel and records where the gimbal ends up.

**Why it matters.** The farther the gimbal deflects the thrust, the harder it can steer the rocket. This sets the ceiling on control authority.

**What it records.** Commanded pulse (µs) versus measured deflection (degrees), eight times at each position.

**What we found.** The response is straight and clean across the whole range, with no flat or sticky spots:

![**Deflection vs command.** Eight repeats at each of five commands (dots) with the average (black line). Smooth and straight — the gimbal behaves predictably everywhere.](charts/repeatability_scatter.png){width=95%}

| Axis | One way | Other way | Total travel | Sensitivity |
|---|---|---|---|---|
| Pitch | +13.1° | −10.1° | 23.2° | 0.041°/µs |
| Yaw | +11.4° | −5.0° | 16.4° | 0.032°/µs |

Pitch has noticeably more travel than yaw, and **yaw is lopsided** — +11.4° one way but only −5.0° the other, because it hits a hard stop early on the negative side. A controller that assumes equal travel would only safely use about ±5° of yaw, so that is the number to design around.

---

# 4. Repeatability (consistency)

**What it does.** Commands each position eight times, always approaching from center, and measures how tightly the landings cluster.

**Why it matters.** The controller assumes a command actually puts the gimbal where it asked. If the same command lands differently each time, the rocket's aim drifts. This is the foundation everything rests on.

**What it records.** The spread of the eight landings at each position (standard deviation and full range).

**What we found.** The mount's best result — typical scatter of about **0.025°**, worst case under **0.05°**:

![**Consistency at each position.** Bars show the typical scatter (1 standard deviation) of eight landings. Everything is well under a tenth of a degree.](charts/repeatability_sigma.png){width=95%}

| Axis | Typical scatter | Worst scatter |
|---|---|---|
| Pitch | 0.026° | 0.042° |
| Yaw | 0.025° | 0.051° |

Tell the gimbal to go somewhere and it gets there within a few hundredths of a degree. The rocket's trim won't wander during flight.

---

# 5. Backlash (mechanical slop)

**What it does.** Sweeps each axis slowly from one end to the other, then back, and compares the two passes at every point.

**Why it matters.** Play in the linkage means the gimbal lags when the servo reverses, so the same command can land in two slightly different spots depending on which way you were moving. In flight this becomes a small unavoidable wobble (a limit cycle) and sets the floor on aiming precision.

**What it records.** Deflection on the way up versus the way down at every position; the gap is the backlash.

**What we found.** A clear, roughly constant gap between up- and down-sweeps — the fingerprint of mechanical play (flex would grow toward the ends; this doesn't):

![**Hysteresis loops.** Solid line up-sweep, dashed line down-sweep. The gap is the backlash; it's a bit wider on yaw.](charts/hysteresis_loop.png){width=95%}

![**Backlash gap across travel.** Roughly constant at 0.4–0.7°, closing only at the mechanical stops — characteristic of linkage play.](charts/hysteresis_gap.png){width=95%}

| Axis | Typical backlash | Worst backlash |
|---|---|---|
| Pitch | 0.38° | 0.96° |
| Yaw | 0.60° | 0.70° |

This is the mount's main mechanical weakness — about half a degree of slop, up to ~1° at worst. Workable for a demonstrator, but the single biggest thing to tighten for precision.

---

# 6. Deadband (smallest usable command)

**What it does.** From a settled position, nudges the servo by progressively larger tiny amounts (1, 2, 3 µs …) and finds the smallest nudge that produces motion above the sensor noise. *(This test was corrected since the previous report: it now approaches each position from one consistent direction so backlash can't masquerade as deadband — see Section 11.)*

**Why it matters.** This is the finest correction the gimbal can make. A large smallest-step means the controller can only steer coarsely, adding to in-flight wobble.

**What it records.** For each nudge size, how far the gimbal moved versus the measured noise (motion must exceed three times the noise to count).

**What we found.** A clean result on both axes — the gimbal resolves about **4 µs (~0.13–0.17°)** everywhere in its usable range:

![**Motion vs nudge size.** A line crossing the dashed noise threshold marks the smallest usable command. Both axes now resolve a few µs consistently. The two high-yaw positions that stay flat are the gimbal jammed against its stop (real saturation, not a test artifact).](charts/deadband.png){width=95%}

- **Pitch:** ~4 µs (0.17°) at all five positions.
- **Yaw:** ~4 µs (0.13°) at four of five; the fifth is up against the mechanical stop, where no command can move it further.

So the servo's true resolution is good — about a seventh of a degree. In practice the smallest *effective* step is set by backlash (Section 5), not resolution.

---

# 7. Reaction speed (response time)

**What it does.** Snaps each axis from center to a new position in one step and records the entire motion at ~100 samples/second, for several step sizes both directions.

**Why it matters.** A rocket balanced on its thrust is like balancing a broom on your palm — corrections must come *faster than it tips*. If the gimbal reacts too slowly, the controller can't keep up. This is the make-or-break property for stabilization.

**What it records.** The full tilt-versus-time trace of each step: how fast it rises, whether it overshoots, and how long it takes to settle.

**What we found — pitch is fast and clean.** The clearest way to see it is to watch the gimbal chase a changing setpoint. In the plot below, the red line is the commanded position — instant, discrete jumps — and the blue line is where the gimbal actually went. It catches each step within a fraction of a second, with only a small ripple, and holds steady on target.

![**Commanded setpoint vs actual response (pitch).** The red staircase is what the gimbal was told to do; the blue line is what it did. It tracks each jump closely with a brief rise and minimal overshoot — exactly the behavior a flight controller needs.](charts/response_tracking.png){width=95%}

Breaking the individual steps out and lining them up shows the same thing for every step size and direction:

![**Step responses.** Left (pitch) is the gyro-fused angle, which now tracks the motion cleanly: each step rises in about 0.05 s and holds with essentially no overshoot. Right (yaw) is from the accelerometer because the yaw rate gyro lags (Section 11) — the settled values are correct, but the spiky first 0.2 s is sensor shake from the motion, so yaw speed is read from when it settles.](charts/response_steps.png){width=95%}

| Axis | Rise time | Settling time | Overshoot | Reaction speed |
|---|---|---|---|---|
| Pitch | ~55 ms | ~0.10 s | ~0% | ~6.4 /s |
| Yaw | (not cleanly measurable) | ~0.16 s | — | ~3.9 /s |

"Reaction speed" is roughly how many corrections per second the gimbal can make — higher is snappier. A rule of thumb for a small TVC rocket is **about four per second or better**. **Pitch, at ~6.4, passes comfortably. Yaw, at ~3.9, sits right at the line** — the gimbal itself is fast (it settles in 0.16 s), but its rate sensor lags, so we can only bound it from the settling time rather than measure it crisply. This is a clear improvement over the previous (corrupted) round, which couldn't measure reaction speed at all.

The chart below confirms why we can now trust the pitch numbers: after the firmware fix, the fused angle (blue) rises smoothly to 13° and holds, while the raw accelerometer (grey) is thrown around by the motion. This is the same step that previously sent the fused angle off to ±180°.

![**Firmware fix confirmed.** The gyro-fused angle (blue) now tracks the move cleanly; the accelerometer (grey) is jolted by the motion. We use the clean blue signal for pitch dynamics.](charts/response_validation.png){width=95%}

---

# 8. Maximum swing speed (slew rate)

**What it does.** Snaps each axis across its entire range, end to end, several times each direction, and measures how fast it sweeps.

**Why it matters.** During an aggressive correction or a gust, the gimbal must swing quickly. Too slow and it can't keep up with large commands.

**What it records.** The full end-to-end motion at high speed; from it we take the peak sweep rate.

**What we found.** The mount swings far faster than flight requires:

![**Full-range slew.** One end-to-end sweep each direction. The gimbal covers its whole travel in roughly a tenth of a second.](charts/slew_transient.png){width=95%}

Pitch peaks around **360 °/s** (clean, from the fused angle); yaw is comparably fast (well over 200 °/s). A representative rocket needs only about **75 °/s**, so swing speed passes with several times the margin on both axes. Raw speed is not a limiting factor.

---

# 9. Axis independence (cross-axis coupling)

**What it does.** Holds one axis at center, sweeps the other across its full range, and watches whether the held axis gets dragged along.

**Why it matters.** If moving pitch also nudges yaw, the controller must fight a coupling between its channels. Clean separation lets each axis be controlled on its own.

**What it records.** As one axis is swept, how much deflection leaks onto the held axis.

**What we found.** Tiny leakage — well under 1%:

![**Cross-axis leakage.** The colored line is the swept axis; the grey line is the unwanted motion on the held axis, which stays near zero throughout.](charts/coupling.png){width=95%}

| Swept axis | Full swing | Leak onto other | Coupling |
|---|---|---|---|
| Pitch | 12.8° | 0.12° | 0.9% |
| Yaw | 11.0° | 0.04° | 0.4% |

Excellent: the two axes can be treated as independent, which keeps the flight controller simple.

---

# 10. Putting it together: is it good enough to fly?

Here is the reasoning from first principles, in plain terms, for a **representative small rocket**: about 1 kg, a motor pushing ~30 N (three times its weight), the gimbal ~0.3 m below the center of mass. *Substitute your actual rocket's numbers and the same logic applies.*

**Pushing power — passes easily.** A deflected thrust creates a turning force: thrust × distance-to-center-of-mass × how far the gimbal swings. The worst routine disturbance — a 1° crooked motor — is overcome more than ten times over by the gimbal's 10–13° of travel. Even yaw's smaller usable range (±5°) gives about five times the needed authority.

**Reaction speed — pitch passes, yaw marginal.** Balancing the rocket needs roughly four gimbal corrections per second. Pitch delivers ~6.4 (comfortable). Yaw's gimbal is fast (settles in 0.16 s) but its rate sensor lags, so its reaction speed lands right at ~3.9 — adequate but with no margin, and not as cleanly confirmed as pitch.

**Swing speed — passes easily.** Needs ~75 °/s; delivers 200–360 °/s.

**Aim precision — mostly.** About half a degree of backlash (up to ~1° worst) means the aim will wobble by roughly that much no matter how good the controller is — fine for a demonstrator, marginal for precision. The servo's own resolution (~0.15°) and repeatability (~0.05°) are far better, so backlash is the limit.

| Requirement | Needs | Pitch | Yaw | Verdict |
|---|---|---|---|---|
| Pushing power | comfortable margin | 13× | 11× (5× short side) | **Pass** |
| Repeatability | within ~0.2° | 0.04° | 0.05° | **Pass** |
| Axis independence | under ~5% | 0.9% | 0.4% | **Pass** |
| Swing speed | ~75 °/s | ~360 °/s | >200 °/s | **Pass** |
| Reaction speed | ~4 /s | ~6.4 | ~3.9 | **Pass / marginal** |
| Aim precision (backlash) | within ~1° | 0.4–1.0° | 0.6–0.7° | **Marginal** |

**Bottom line: flight-feasible.** Nothing disqualifies the mount, and the hard-to-change properties — pushing power, consistency, axis separation, swing speed — are all strong. The two items to address before relying on it are **backlash** (~1°) and **yaw reaction speed / its rate sensor**. Neither is a structural blocker.

---

# 11. Confidence and caveats

**Two bugs were found and fixed during characterization** — the data in this report is from the corrected setup:

- *Firmware angle filter (fixed).* The fused-angle calculation didn't account for the ±180° wrap-around point, and the pitch axis sits exactly there, so its fused angle used to run off during motion. Now corrected — confirmed by the clean tracking in Section 7.
- *Deadband test method (fixed).* The test used to reverse direction between nudges, letting backlash hide the small steps. It now approaches from one consistent direction, giving the clean resolution in Section 6.

**One open finding — the yaw rate gyro.** On yaw, the rate gyro does not cleanly track the gimbal's motion: the fused angle creeps to its final value over about a second while the accelerometer shows the gimbal physically settles in ~0.16 s. We therefore measured yaw reaction speed from the accelerometer. This matters in two ways: (1) yaw reaction speed is bounded rather than crisply measured, and (2) a closed-loop controller using the fused angle as yaw feedback would see a laggy signal. The likely cause is a sensor-axis/mounting mismatch (the yaw rotation showing up on a different gyro channel than expected) — worth investigating before closing a yaw control loop.

**Other caveats.** This is a single run, so it captures consistency within a session but not drift between sessions or with temperature. And the flight requirements in Section 10 use representative vehicle numbers — plug in your actual mass, thrust, and geometry to firm them up.

---

# 12. Recommended next actions (in priority order)

1. **Reduce backlash.** About half a degree of linkage slop (up to ~1°) is the main limit on aiming precision. Tighten linkage fits, add spring pre-load or anti-backlash gearing, and stiffen the servo-to-gimbal coupling. Target under 0.3°. Yaw first, since its slop eats a larger share of its smaller range.

2. **Investigate the yaw rate gyro.** Confirm which physical gyro axis the yaw gimbal motion actually appears on, and align the fused-angle calculation (or the sensor mounting) to it. This crisply confirms yaw reaction speed and is essential if yaw will be closed-loop-controlled from this sensor.

3. **Even out the yaw range.** Yaw reaches +11° but only −5°. Re-center the linkage geometry so travel is symmetric, recovering the lost authority and matching pitch's range.

4. **Confirm reaction speed against the real airframe.** The ~4-per-second requirement is a rule of thumb. Once you have the rocket's actual mass, thrust, and geometry, recompute the requirement (Section 10) and compare; if yaw is still tight, consider a faster digital servo or lighter moving parts.

5. **Repeat for reliability statistics.** Run the full suite a few times across power cycles and temperatures to capture session-to-session drift.

6. **Close the loop.** Bench a PD attitude controller on the gimbal (or an air-bearing test) to directly measure the in-flight wobble against the predictions here — the final confirmation before flight.
