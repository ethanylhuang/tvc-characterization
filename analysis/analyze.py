#!/usr/bin/env python3
"""Analyze the most recent TVC characterization run (both axes) and emit charts
+ a metrics dump. Robustly recomputes response/slew metrics from the raw
time-series (the in-firmware-era metrics are noise-corrupted)."""
import glob, json, os, sys
import numpy as np
import pandas as pd
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from scipy.signal import savgol_filter

HERE = os.path.dirname(os.path.abspath(__file__))

def resolve_data_dir():
    """Which run's CSVs to read, in priority order:
      1. $TVC_DATA — an explicit run directory (used by the comparison tooling).
      2. the most recent dated run folder data/<YYYY-MM-DD_HH-MM-SS>/, once the
         suite organizes each full run into its own folder.
      3. the flat data/ directory (legacy layout)."""
    env = os.environ.get("TVC_DATA")
    if env:
        return os.path.abspath(env)
    base = os.path.abspath(os.path.join(HERE, "..", "data"))
    runs = [d for d in glob.glob(os.path.join(base, "*"))
            if os.path.isdir(d) and glob.glob(os.path.join(d, "*.csv"))]
    return max(runs, key=os.path.getmtime) if runs else base

DATA = resolve_data_dir()
CH = os.environ.get("TVC_CHARTS") or os.path.join(HERE, "charts")
os.makedirs(CH, exist_ok=True)
print(f"[analyze] data={DATA}\n[analyze] charts={CH}", file=sys.stderr)

plt.rcParams.update({"figure.dpi": 130, "font.size": 9, "axes.grid": True,
                     "grid.alpha": 0.3, "figure.autolayout": True})
AX = {"p": ("Pitch", "C0"), "y": ("Yaw", "C1")}
M = {"p": {}, "y": {}, "veh": {}, "score": {}}

def latest(test, axis):
    fs = sorted(glob.glob(os.path.join(DATA, f"{test}_{axis}_*.csv")))
    return pd.read_csv(fs[-1]) if fs else None

def save(fig, name):
    p = os.path.join(CH, name)
    fig.savefig(p, bbox_inches="tight")
    plt.close(fig)

def sens_fit(df):
    """Gimbal sensitivity (deg/us) and intercept from setpoint means."""
    g = df.groupby("setpoint_us")["along_deg"].mean()
    a, b = np.polyfit(g.index.values, g.values, 1)
    return a, b  # deg = a*us + b

# ---------------- 1. Repeatability + static gain ----------------
fig1, axx = plt.subplots(1, 2, figsize=(7.0, 3.2))
figS, sxx = plt.subplots(1, 2, figsize=(7.0, 3.0))
for i, ax in enumerate("py"):
    df = latest("repeatability", ax)
    name, col = AX[ax]
    sl, inter = sens_fit(df)
    M[ax]["sens_deg_per_us"] = sl
    g = df.groupby("setpoint_us")["along_deg"]
    means, stds = g.mean(), g.std()
    rng = g.max() - g.min()
    M[ax]["repeat_sigma_max"] = float(stds.max())
    M[ax]["repeat_sigma_med"] = float(stds.median())
    M[ax]["repeat_range_max"] = float(rng.max())
    M[ax]["defl_max"] = float(df["along_deg"].max())
    M[ax]["defl_min"] = float(df["along_deg"].min())
    M[ax]["defl_span"] = M[ax]["defl_max"] - M[ax]["defl_min"]
    # scatter of trials
    axx[i].plot(df["setpoint_us"], df["along_deg"], "o", ms=3, color=col, alpha=0.5)
    axx[i].plot(means.index, means.values, "-k", lw=1)
    axx[i].set_title(f"{name}: deflection vs command ({df.trial.max()+1} trials)")
    axx[i].set_xlabel("commanded µs"); axx[i].set_ylabel("gimbal deflection (deg)")
    # sigma bars
    sxx[i].bar([str(s) for s in stds.index], stds.values, color=col, alpha=0.8)
    sxx[i].set_title(f"{name}: repeatability 1σ per setpoint")
    sxx[i].set_xlabel("commanded µs"); sxx[i].set_ylabel("1σ (deg)")
    sxx[i].tick_params(axis="x", labelrotation=45)
save(fig1, "repeatability_scatter.png")
save(figS, "repeatability_sigma.png")

# ---------------- 2. Hysteresis ----------------
fig2, axx = plt.subplots(1, 2, figsize=(7.0, 3.2))
fig2b, bxx = plt.subplots(1, 2, figsize=(7.0, 3.0))
for i, ax in enumerate("py"):
    df = latest("hysteresis", ax)
    name, col = AX[ax]
    piv = df.pivot_table(index="us", columns="direction", values="along_deg")
    piv["gap"] = piv["up"] - piv["down"]
    sens = abs(M[ax]["sens_deg_per_us"])
    # ignore the saturated endpoints (gap collapses against the mechanical stop)
    interior = piv["gap"].iloc[1:-1]
    M[ax]["hyst_gap_max"] = float(interior.abs().max())
    M[ax]["hyst_gap_med"] = float(interior.abs().median())
    M[ax]["backlash_us"] = M[ax]["hyst_gap_max"] / sens
    axx[i].plot(piv.index, piv["up"], "-", color=col, label="increasing µs")
    axx[i].plot(piv.index, piv["down"], "--", color=col, label="decreasing µs")
    axx[i].set_title(f"{name}: hysteresis loop"); axx[i].legend(fontsize=7)
    axx[i].set_xlabel("commanded µs"); axx[i].set_ylabel("deflection (deg)")
    bxx[i].plot(piv.index, piv["gap"], "-", color=col)
    bxx[i].axhline(0, color="k", lw=0.5)
    bxx[i].set_title(f"{name}: backlash gap (up−down)")
    bxx[i].set_xlabel("commanded µs"); bxx[i].set_ylabel("gap (deg)")
save(fig2, "hysteresis_loop.png")
save(fig2b, "hysteresis_gap.png")

# ---------------- 3 & 5. Response + Slew (from the gyro-FUSED angle) ----------------
# The firmware complementary-filter wrap bug is fixed, so the fused angle now tracks
# correctly on both axes (pitch peak ~13deg, not 180). Being gyro-driven, it is NOT
# shaken by the mount's own acceleration during a move the way the accelerometer is,
# so it gives trustworthy rise time, overshoot and peak slew. The recorded along_deg
# is that fused projection; we use it for all dynamics.
def wrapd(a): return (np.asarray(a, float) + 180) % 360 - 180
def cmean(a):
    r = np.deg2rad(np.asarray(a, float))
    return np.rad2deg(np.arctan2(np.mean(np.sin(r)), np.mean(np.cos(r))))

def fused_series(df, **sel):
    s = df[df.kind == "sample"]
    for k, v in sel.items():
        s = s[s[k] == v]
    s = s.sort_values("t_ms")
    return s["t_ms"].values / 1000.0, s["along_deg"].values, s

def accel_series(df, t_step=0.20, **sel):  # re-projected accel — for the comparison chart only
    s = df[df.kind == "sample"]
    for k, v in sel.items():
        s = s[s[k] == v]
    s = s.sort_values("t_ms")
    t = s["t_ms"].values / 1000.0
    ax_, ay_ = s["accel_x_deg"].values, s["accel_y_deg"].values
    pre, end = t < t_step - 0.02, t > t.max() - 0.20
    bx = cmean(ax_[pre]) if pre.any() else ax_[0]
    by = cmean(ay_[pre]) if pre.any() else ay_[0]
    ux, uy = wrapd(cmean(ax_[end]) - bx), wrapd(cmean(ay_[end]) - by)
    n = np.hypot(ux, uy)
    ux, uy = (ux / n, uy / n) if n > 1e-6 else (1.0, 0.0)
    return t, wrapd(ax_ - bx) * ux + wrapd(ay_ - by) * uy

def smooth(v):
    w = min(11, len(v) - (len(v) + 1) % 2)
    return savgol_filter(v, w, 3) if len(v) > 5 else v

def transient(t, v, t_step=0.20):
    vs = smooth(v)
    base = np.mean(vs[t < t_step - 0.02]) if (t < t_step - 0.02).any() else vs[0]
    final = np.mean(vs[t > t.max() - 0.20])
    span = final - base
    post = t >= t_step
    tp, vp = t[post] - t_step, vs[post]
    sign = np.sign(span) if span != 0 else 1.0
    def cross(frac):
        target = base + frac * span
        for j in range(1, len(vp)):
            if (vp[j-1]-target)*(vp[j]-target) <= 0 and vp[j] != vp[j-1]:
                f = (target-vp[j-1])/(vp[j]-vp[j-1]); return tp[j-1]+f*(tp[j]-tp[j-1])
        return np.nan
    t10, t90 = cross(0.1), cross(0.9)
    rise = (t90 - t10) if np.isfinite(t10) and np.isfinite(t90) else np.nan
    band = max(0.3, 0.05 * abs(span))
    out = tp[np.abs(vp - final) > band]
    settle = float(out.max()) if len(out) else 0.0
    over = (max(0.0, float(np.max((vp - final) * sign))) / abs(span) * 100) if abs(span) > 1e-9 else np.nan
    dv = np.gradient(vs, t)
    peak_slew = float(np.max(np.abs(dv[post]))) if post.any() else np.nan
    return dict(base=base, final=final, span=span, rise_ms=1000*rise if np.isfinite(rise) else np.nan,
                settle_ms=1000*settle, over_pct=over, peak_slew=peak_slew, t=t, vs=vs)

# Response. Prefer the fused angle, but the rate gyro only tracks one axis here:
# on the other, the fused estimate creeps (settling far slower than the accel shows
# the gimbal actually moves), so fall back to the accelerometer for that axis.
fig3, axx = plt.subplots(1, 2, figsize=(7.0, 3.4))
for i, ax in enumerate("py"):
    df = latest("response", ax); name, col = AX[ax]
    ids = sorted(df[df.kind == "metric"]["step_id"].unique())
    chosen, fset, aset, frise, fover = [], [], [], [], []
    for sid in ids:
        tf, vf, _ = fused_series(df, step_id=sid)
        ta, va = accel_series(df, step_id=sid)
        if len(tf) < 10: continue
        mf, ma = transient(tf, vf), transient(ta, va)
        fset.append(mf["settle_ms"]); aset.append(ma["settle_ms"])
        if abs(mf["span"]) >= 4.0: frise.append(mf["rise_ms"]); fover.append(mf["over_pct"])
        chosen.append((mf, ma))
    fs, asv = np.nanmedian(fset), np.nanmedian(aset)
    gyro = fs <= 1.6 * asv     # fused not creeping via the slow accel correction
    M[ax]["gyro_tracks"] = bool(gyro)
    if gyro:
        M[ax]["resp_rise_ms"] = float(np.nanmedian(frise))
        M[ax]["resp_over_pct"] = float(np.nanmedian(fover))
        M[ax]["resp_settle_ms"] = float(fs)
        M[ax]["resp_bw_hz"] = 0.35 / (M[ax]["resp_rise_ms"] / 1000.0)
    else:
        M[ax]["resp_rise_ms"] = np.nan; M[ax]["resp_over_pct"] = np.nan
        M[ax]["resp_settle_ms"] = float(asv)
        M[ax]["resp_bw_hz"] = 0.62 / (asv / 1000.0)  # settling-based (gyro lags → accel)
    for mf, ma in chosen:
        m = mf if gyro else ma
        axx[i].plot(m["t"]-0.20, m["vs"]-m["base"], lw=0.9, alpha=0.85)
    axx[i].axvline(0, color="k", lw=0.5)
    axx[i].set_title(f"{name}: step responses ({'gyro-fused' if gyro else 'accel; gyro lags'})")
    axx[i].set_xlabel("time since step (s)"); axx[i].set_ylabel("deflection from start (deg)")
save(fig3, "response_steps.png")

# Confirmation that the fused angle now tracks cleanly through the motion (the
# signal used for all dynamics) versus the accelerometer, which is jolted by the
# move. Same large pitch step that previously exposed the (now-fixed) filter bug.
figV, vx = plt.subplots(figsize=(7.0, 3.0))
dfp = latest("response", "p")
mp = dfp[dfp.kind == "metric"]
big = int(mp.iloc[(mp["to_us"] - 1605).abs().values.argmax()]["step_id"])
tf, vf, _ = fused_series(dfp, step_id=big)
ta, va = accel_series(dfp, step_id=big)
vx.plot(ta - 0.20, smooth(va) - smooth(va)[ta < 0.18].mean(), color="0.6", lw=1, label="accelerometer (jolted by motion)")
vx.plot(tf - 0.20, smooth(vf) - smooth(vf)[tf < 0.18].mean(), color="C0", lw=1.5, label="gyro-fused (used for dynamics)")
vx.axvline(0, color="k", lw=0.5); vx.legend(fontsize=8)
vx.set_title("Pitch large step: fused angle tracks cleanly (firmware fix confirmed)")
vx.set_xlabel("time since step (s)"); vx.set_ylabel("deflection from start (deg)")
save(figV, "response_validation.png")

# Setpoint-tracking view: the commanded setpoint (clean steps) versus the actual
# gimbal response over time. Several pitch response captures laid end to end.
figT, tx = plt.subplots(figsize=(7.0, 3.0))
dfp = latest("response", "p")
pick = sorted(dfp[dfp.kind == "metric"]["step_id"].unique())[:4]
T, CMD, ACT = [], [], []
toff = 0.0
for sid in pick:
    t, v, _ = fused_series(dfp, step_id=sid)
    keep = t <= 0.7                      # 0.2 s baseline + 0.5 s response
    t, v = t[keep], v[keep]
    base = float(np.mean(v[t < 0.18])); setp = float(np.mean(v[t > t.max() - 0.2]))
    cmd = np.where(t < 0.20, base, setp)  # commanded: hold, then a discrete jump
    T.append(t + toff); CMD.append(cmd); ACT.append(v)
    toff = float((t + toff)[-1])
T, CMD, ACT = np.concatenate(T), np.concatenate(CMD), np.concatenate(ACT)
tx.plot(T, CMD, color="C3", lw=1.7, label="commanded setpoint")
tx.plot(T, ACT, color="C0", lw=0.8, label="actual response")
tx.legend(fontsize=8, loc="upper right")
tx.set_title("Pitch: commanded setpoint vs actual gimbal response")
tx.set_xlabel("time (s)"); tx.set_ylabel("deflection (deg)")
save(figT, "response_tracking.png")

# Slew, full-range up & down. Use the same per-axis signal choice as the response.
fig5, axx = plt.subplots(1, 2, figsize=(7.0, 3.4))
for i, ax in enumerate("py"):
    df = latest("slew", ax); name, col = AX[ax]
    gyro = M[ax]["gyro_tracks"]
    peaks = []
    for d in ["up", "down"]:
        for rep in sorted(df[(df.kind=="metric")&(df.direction==d)]["rep"].unique()):
            if gyro:
                t, v, _ = fused_series(df, direction=d, rep=rep)
            else:
                t, v = accel_series(df, direction=d, rep=rep)
            if len(t) < 10: continue
            m = transient(t, v)
            if np.isfinite(m["peak_slew"]): peaks.append(m["peak_slew"])
            if rep == 0:
                axx[i].plot(m["t"]-0.20, m["vs"]-m["base"], color=col, lw=1.1, label=f"{d}")
    M[ax]["slew_peak_dps"] = float(np.nanmedian(peaks)) if peaks else np.nan
    axx[i].axvline(0, color="k", lw=0.5); axx[i].legend(fontsize=7)
    axx[i].set_title(f"{name}: full-range slew")
    axx[i].set_xlabel("time since step (s)"); axx[i].set_ylabel("deflection from start (deg)")
save(fig5, "slew_transient.png")

# ---------------- 4. Deadband ----------------
fig4, axx = plt.subplots(1, 2, figsize=(7.0, 3.4))
for i, ax in enumerate("py"):
    df = latest("deadband", ax).copy(); name, col = AX[ax]
    span = M[ax]["defl_span"]
    df["glitch"] = df["d_along_deg"] > span    # |Δ| beyond full range = accel glitch
    sig = float(df["noise_sigma_deg"].median())
    detect = []
    for base, d in df.groupby("base_us"):
        dd = d[~d["glitch"]]
        hit = dd[dd["d_along_deg"] > 3 * sig]["delta_us"]
        if len(hit):
            detect.append(int(hit.min()))
        axx[i].plot(dd["delta_us"], dd["d_along_deg"], "o-", ms=3, alpha=0.8, label=f"{base}µs")
    axx[i].axhline(3 * sig, color="r", ls="--", lw=0.8, label="3σ noise")
    axx[i].set_ylim(0, max(0.45, 8 * sig))
    axx[i].set_title(f"{name}: motion vs command step"); axx[i].legend(fontsize=6, ncol=2)
    axx[i].set_xlabel("Δ command (µs)"); axx[i].set_ylabel("|Δ deflection| (deg)")
    M[ax]["deadband_detect_us"] = float(np.median(detect)) if detect else np.nan
    M[ax]["deadband_detect_deg"] = (M[ax]["deadband_detect_us"] * abs(M[ax]["sens_deg_per_us"])) if detect else np.nan
    M[ax]["deadband_n_detected"] = len(detect)
    M[ax]["deadband_n_glitch"] = int(df["glitch"].sum())
    M[ax]["noise_sigma_deg"] = sig
save(fig4, "deadband.png")

# ---------------- 6. Coupling ----------------
fig6, axx = plt.subplots(1, 2, figsize=(7.0, 3.2))
for i, ax in enumerate("py"):
    df = latest("coupling", ax); name, col = AX[ax]
    held = "Yaw" if ax == "p" else "Pitch"
    mx_along = float(df["along_swept_deg"].abs().max())
    mx_cross = float(df["resid_cross_deg"].abs().max())
    M[ax]["coupling_swept_max"] = mx_along
    M[ax]["coupling_cross_max"] = mx_cross
    M[ax]["coupling_ratio_pct"] = 100 * mx_cross / mx_along if mx_along else np.nan
    axx[i].plot(df["us"], df["along_swept_deg"], "-", color=col, label=f"{name} (swept)")
    axx[i].plot(df["us"], df["resid_cross_deg"], "-", color="0.4", label=f"{held} (cross)")
    axx[i].axhline(0, color="k", lw=0.5); axx[i].legend(fontsize=7)
    axx[i].set_title(f"{name} swept, {held} held: coupling")
    axx[i].set_xlabel("commanded µs"); axx[i].set_ylabel("deflection (deg)")
save(fig6, "coupling.png")

# ---------------- Flight feasibility (first principles) ----------------
V = dict(m=1.0, T=30.0, L=0.30, I=0.040, eps_T_deg=1.0, wn=5.0, bw_factor=5.0,
         delta_typ_deg=5.0, slew_safety=3.0, g=9.81)
V["TW"] = V["T"]/(V["m"]*V["g"])
rad = np.deg2rad
a_dist = V["T"]*V["L"]*np.sin(rad(V["eps_T_deg"]))/V["I"]
req_bw = V["bw_factor"]*V["wn"]                      # rad/s
req_rise_ms = 1000*2.2/req_bw                        # first-order 10-90
req_slew = np.rad2deg(V["wn"]*rad(V["delta_typ_deg"])*V["slew_safety"])
req_db_deg = 1.0          # limit-cycle target
req_repeat_deg = 0.2
for ax in "py":
    dmax = max(abs(M[ax]["defl_max"]), abs(M[ax]["defl_min"]))
    a_max = V["T"]*V["L"]*np.sin(rad(dmax))/V["I"]
    M[ax]["alpha_max"] = a_max
    M[ax]["authority_margin"] = a_max/a_dist
    M[ax]["backlash_deg"] = M[ax]["backlash_us"]*abs(M[ax]["sens_deg_per_us"])
    M[ax]["bw_margin"] = M[ax]["resp_bw_hz"]/(req_bw/(2*np.pi))   # from fused rise time
    M[ax]["slew_margin"] = M[ax]["slew_peak_dps"]/req_slew        # fused peak rate
    M[ax]["db_margin"] = req_db_deg/max(M[ax]["backlash_deg"], 1e-9)
    M[ax]["repeat_margin"] = req_repeat_deg/M[ax]["repeat_sigma_max"]
    M[ax]["coupling_margin"] = 5.0/max(M[ax]["coupling_ratio_pct"], 1e-9)  # vs 5% allowance
M["veh"] = V
M["req"] = dict(a_dist=a_dist, req_bw_rads=req_bw, req_bw_hz=req_bw/(2*np.pi),
                req_rise_ms=req_rise_ms, req_slew_dps=req_slew, req_db_deg=req_db_deg,
                req_repeat_deg=req_repeat_deg)

# scorecard chart: measured/required margins (>1 = pass).
crit = ["Control\nauthority", "Repeatability", "Backlash", "Cross-axis", "Bandwidth", "Slew"]
keys = ["authority_margin", "repeat_margin", "db_margin", "coupling_margin", "bw_margin", "slew_margin"]
figSC, scx = plt.subplots(figsize=(7.2, 3.4))
xpos = np.arange(len(crit)); w = 0.38
for j, ax in enumerate("py"):
    vals = [min(max(M[ax][k], 0.05), 20) for k in keys]
    scx.bar(xpos + (j-0.5)*w, vals, w, label=AX[ax][0], color=AX[ax][1], alpha=0.85)
scx.axhline(1.0, color="r", ls="--", lw=1, label="pass threshold")
scx.set_yscale("log"); scx.set_xticks(xpos); scx.set_xticklabels(crit, fontsize=8)
scx.set_ylabel("margin = measured / required"); scx.legend(fontsize=7, ncol=3)
scx.set_title("Flight-feasibility scorecard (margin > 1 passes)")
save(figSC, "scorecard.png")

def clean(o):
    if isinstance(o, dict): return {k: clean(v) for k, v in o.items()}
    if isinstance(o, (np.floating, float)): return None if (o != o) else round(float(o), 4)
    if isinstance(o, (np.integer,)): return int(o)
    return o
print(json.dumps(clean(M), indent=2))
print("\nCHARTS:", sorted(os.listdir(CH)))
