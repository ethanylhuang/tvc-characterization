// Minimal canvas strip chart for live telemetry. Deliberately not Plotly:
// this page redraws ~10x/s on a field laptop, so it stays dependency-free and
// cheap. The parent re-renders on each telemetry tick; the effect below runs
// every render on purpose (the history array is mutated in place, so its
// identity can't drive a dep array).
import { useEffect, useRef } from "react";

export function StripChart({ title, unit = "", series, data, windowS = 60, height = 150, yMin = null, yMax = null, hline = null }) {
  const ref = useRef(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    const dpr = window.devicePixelRatio || 1;
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!w || !h) return;
    if (canvas.width !== Math.round(w * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    const ctx = canvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const now = performance.now();
    const t0 = now - windowS * 1000;
    let start = data.length;
    for (let i = data.length - 1; i >= 0; i--) {
      if (data[i].t < t0) break;
      start = i;
    }
    const pts = data.slice(start);

    let lo = yMin;
    let hi = yMax;
    if (lo == null || hi == null) {
      let mn = Infinity;
      let mx = -Infinity;
      for (const d of pts) {
        for (const s of series) {
          const v = d[s.key];
          if (v != null && Number.isFinite(v)) {
            mn = Math.min(mn, v);
            mx = Math.max(mx, v);
          }
        }
      }
      if (hline != null) {
        mn = Math.min(mn, hline);
        mx = Math.max(mx, hline);
      }
      if (!Number.isFinite(mn)) { mn = 0; mx = 1; }
      if (mx - mn < 1e-6) { mn -= 1; mx += 1; }
      const pad = (mx - mn) * 0.12;
      lo = yMin ?? mn - pad;
      hi = yMax ?? mx + pad;
    }

    const L = 44;
    const X = (t) => L + ((t - t0) / (windowS * 1000)) * (w - L - 6);
    const Y = (v) => h - 16 - ((v - lo) / (hi - lo)) * (h - 26);

    // Grid: 4 horizontal lines with value labels, ticks every windowS/4.
    ctx.font = "10px ui-monospace, Menlo, monospace";
    ctx.strokeStyle = "#eee";
    ctx.fillStyle = "#999";
    ctx.lineWidth = 1;
    for (let i = 0; i <= 4; i++) {
      const v = lo + ((hi - lo) * i) / 4;
      const y = Y(v);
      ctx.beginPath();
      ctx.moveTo(L, y);
      ctx.lineTo(w - 6, y);
      ctx.stroke();
      ctx.fillText(v.toFixed(Math.abs(hi - lo) >= 20 ? 0 : 1), 2, y + 3);
    }
    for (let i = 1; i < 4; i++) {
      const x = L + ((w - L - 6) * i) / 4;
      ctx.fillText(`-${(windowS * (4 - i)) / 4}s`, x - 8, h - 4);
    }

    if (hline != null) {
      ctx.strokeStyle = "#d08400";
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(L, Y(hline));
      ctx.lineTo(w - 6, Y(hline));
      ctx.stroke();
      ctx.setLineDash([]);
    }

    for (const s of series) {
      ctx.strokeStyle = s.color;
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      let started = false;
      for (const d of pts) {
        const v = d[s.key];
        if (v == null || !Number.isFinite(v)) continue;
        const x = X(d.t);
        const y = Y(v);
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    }
  });

  const last = data.length ? data[data.length - 1] : null;
  return (
    <div className="strip">
      <div className="strip-head">
        <span>{title}</span>
        <span className="strip-legend">
          {series.map((s) => (
            <span key={s.key} style={{ color: s.color }}>
              {s.label} {last && Number.isFinite(last[s.key]) ? last[s.key].toFixed(1) : "—"}{unit}
            </span>
          ))}
        </span>
      </div>
      <canvas ref={ref} style={{ width: "100%", height }} />
    </div>
  );
}
