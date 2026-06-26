import { useMemo, useRef } from "react";

const R = 55;
const H = 200;
const SEG = 36;
const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

// The cylinder geometry is static, so compute the segment/cap styles once.
function useCylinderPieces() {
  return useMemo(() => {
    const segW = (2 * Math.PI * R / SEG) + 1.2;
    const segs = [];
    for (let i = 0; i < SEG; i++) {
      const a = (360 / SEG) * i;
      const shade = clamp(Math.round(150 + 70 * Math.cos((a * Math.PI) / 180)), 70, 215);
      segs.push({
        key: `s${i}`,
        style: {
          width: `${segW}px`,
          height: `${H}px`,
          background: `rgb(${shade}, ${shade}, ${shade})`,
          transform: `translate(-50%, -50%) rotateY(${a}deg) translateZ(${R}px)`,
        },
      });
    }
    const caps = [
      { key: "top", bg: "#d4d4d4", z: H / 2 },
      { key: "bot", bg: "#9a9a9a", z: -H / 2 },
    ].map((c) => ({
      key: c.key,
      style: {
        width: `${2 * R}px`,
        height: `${2 * R}px`,
        background: c.bg,
        transform: `translate(-50%, -50%) rotateX(90deg) translateZ(${c.z}px)`,
      },
    }));
    return { segs, caps };
  }, []);
}

// 3D viewport. The cylinder transform + readouts are driven imperatively by the
// display loop via viewRef/modelRef; pointer drag mutates the shared viewRotRef.
export function Stage({ viewRef, modelRef, viewRotRef }) {
  const { segs, caps } = useCylinderPieces();
  const dragging = useRef(false);
  const last = useRef({ x: 0, y: 0 });

  const onPointerDown = (event) => {
    dragging.current = true;
    last.current = { x: event.clientX, y: event.clientY };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const onPointerMove = (event) => {
    if (!dragging.current) return;
    const vr = viewRotRef.current;
    vr.y += (event.clientX - last.current.x) * 0.4;
    vr.x = clamp(vr.x - (event.clientY - last.current.y) * 0.4, -89, 89);
    last.current = { x: event.clientX, y: event.clientY };
  };
  const stop = () => { dragging.current = false; };

  return (
    <section
      className="stage"
      aria-label="3D IMU display"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={stop}
      onPointerCancel={stop}
    >
      <div className="scene">
        <div className="view" ref={viewRef}>
          <div className="model" ref={modelRef}>
            {segs.map((s) => <div key={s.key} className="seg" style={s.style} />)}
            {caps.map((c) => <div key={c.key} className="cap" style={c.style} />)}
          </div>
        </div>
      </div>
    </section>
  );
}
