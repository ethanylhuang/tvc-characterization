#!/usr/bin/env python3
"""Old-vs-new overlay charts between two characterization runs.
Reads two run directories (baseline, new) and writes comparison PNGs next to the
per-run charts. Run dirs are passed as $TVC_BASE and $TVC_NEW (each a directory of
characterization CSVs); charts go to $TVC_CHARTS or analysis/charts.

Optional:
  $TVC_BASE_LABEL / $TVC_NEW_LABEL — legend labels (default: the horn-swap run's).
  $TVC_REF_JSON — a reference run known only from its published numbers (no CSVs),
    e.g. '{"label":"original (report 1)","p":{"bl_med":0.38,"bl_worst":0.96,
    "repeat_worst":0.042},"y":{"bl_med":0.60,"bl_worst":0.70,"repeat_worst":0.051}}'.
    Adds a third bar group to the summary and a dashed line on the backlash chart."""
import glob, json, os, sys
import numpy as np
import pandas as pd
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt

HERE = os.path.dirname(os.path.abspath(__file__))
BASE = os.path.abspath(os.environ["TVC_BASE"])
NEW = os.path.abspath(os.environ["TVC_NEW"])
BASE_LBL = os.environ.get("TVC_BASE_LABEL", "baseline (old horn)")
NEW_LBL = os.environ.get("TVC_NEW_LABEL", "new (metal horn)")
REF = json.loads(os.environ["TVC_REF_JSON"]) if os.environ.get("TVC_REF_JSON") else None
CH = os.environ.get("TVC_CHARTS") or os.path.join(HERE, "charts")
os.makedirs(CH, exist_ok=True)
plt.rcParams.update({"figure.dpi": 130, "font.size": 9, "axes.grid": True,
                     "grid.alpha": 0.3, "figure.autolayout": True})

AX = {"p": "Pitch", "y": "Yaw"}
RC, BC, NC = "0.75", "0.45", "C3"  # reference light grey, baseline grey, new red


def f(d, t, a):
    g = sorted(glob.glob(os.path.join(d, f"{t}_{a}_*.csv")))
    return pd.read_csv(g[-1]) if g else None


def save(fig, name):
    fig.savefig(os.path.join(CH, name), bbox_inches="tight")
    plt.close(fig)
    print("wrote", name)

# --- 1. Deflection vs command: sensitivity + range (both swept ranges shown) ---
fig, axx = plt.subplots(1, 2, figsize=(7.2, 3.2))
for i, a in enumerate("py"):
    for lbl, d, c, ls in [(BASE_LBL, BASE, BC, "--"), (NEW_LBL, NEW, NC, "-")]:
        df = f(d, "repeatability", a)
        g = df.groupby("setpoint_us")["along_deg"].mean()
        sl = np.polyfit(g.index.values, g.values, 1)[0]
        axx[i].plot(g.index, g.values, ls, color=c, marker="o", ms=3, label=f"{lbl}: {abs(sl):.3f}°/µs")
    axx[i].axhline(0, color="k", lw=0.5)
    axx[i].set_title(f"{AX[a]}: deflection vs command")
    axx[i].set_xlabel("commanded µs"); axx[i].set_ylabel("gimbal deflection (deg)")
    axx[i].legend(fontsize=7)
save(fig, "compare_curve.png")

# --- 2. Backlash gap (up - down) vs command: the slop result ---
fig, axx = plt.subplots(1, 2, figsize=(7.2, 3.2))
for i, a in enumerate("py"):
    for lbl, d, c, ls in [(BASE_LBL, BASE, BC, "--"), (NEW_LBL, NEW, NC, "-")]:
        df = f(d, "hysteresis", a)
        piv = df.pivot_table(index="us", columns="direction", values="along_deg")
        gap = (piv["up"] - piv["down"]).abs()
        med = gap.iloc[1:-1].median()
        axx[i].plot(piv.index, gap, ls, color=c, lw=1.2, label=f"{lbl}: med {med:.2f}°")
    if REF:
        axx[i].axhline(REF[a]["bl_med"], color=RC, ls=":", lw=1.6,
                       label=f"{REF['label']}: med {REF[a]['bl_med']:.2f}°")
    axx[i].axhline(0, color="k", lw=0.5)
    axx[i].set_title(f"{AX[a]}: backlash gap (|up − down|)")
    axx[i].set_xlabel("commanded µs"); axx[i].set_ylabel("hysteresis gap (deg)")
    axx[i].legend(fontsize=7)
save(fig, "compare_backlash.png")

# --- 3. Before/after summary bars: the precision metrics ---
def metrics(d):
    out = {}
    for a in "py":
        r = f(d, "repeatability", a).groupby("setpoint_us")["along_deg"]
        h = f(d, "hysteresis", a).pivot_table(index="us", columns="direction", values="along_deg")
        gap = (h["up"] - h["down"]).abs().iloc[1:-1]
        out[a] = {"repeat_worst": r.std().max(), "bl_med": gap.median(), "bl_worst": gap.max()}
    return out

mb, mn = metrics(BASE), metrics(NEW)
runs = [(BASE_LBL, mb, BC), (NEW_LBL, mn, NC)]
if REF:
    runs.insert(0, (REF["label"], {a: REF[a] for a in "py"}, RC))
fig, axx = plt.subplots(1, 2, figsize=(7.2, 3.2))
labels = ["backlash\nmedian", "backlash\nworst", "repeat\nworst σ"]
keys = ["bl_med", "bl_worst", "repeat_worst"]
w = 0.8 / len(runs)
for i, a in enumerate("py"):
    x = np.arange(len(keys))
    for j, (lbl, m, c) in enumerate(runs):
        off = (j - (len(runs) - 1) / 2) * w
        axx[i].bar(x + off, [m[a][k] for k in keys], w, color=c, label=lbl)
        for k_i, k in enumerate(keys):
            axx[i].text(x[k_i] + off, m[a][k], f"{m[a][k]:.2f}", ha="center", va="bottom", fontsize=6)
    axx[i].set_xticks(x); axx[i].set_xticklabels(labels, fontsize=8)
    axx[i].set_title(f"{AX[a]}: aim-precision metrics (deg)")
    axx[i].set_ylabel("degrees"); axx[i].legend(fontsize=6)
save(fig, "compare_summary.png")
