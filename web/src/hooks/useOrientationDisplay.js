import { useEffect } from "react";
import * as orientation from "../lib/orientation.js";

// Single requestAnimationFrame loop that smooths the orientation target and
// writes it straight to the DOM (cylinder transform + numeric readouts) via refs,
// so the 60 Hz update never re-renders React. The view rotation lives in a ref
// shared with the Stage's drag handlers.
export function useOrientationDisplay({ viewRef, modelRef, viewRotRef, readRefs }) {
  useEffect(() => {
    const current = { x: 0, y: 0, z: 0 };
    let raf = 0;

    const tick = () => {
      const target = orientation.getTarget();
      const k = orientation.getMode() === "static" ? 0.1 : 0.2;
      // Step along the shortest angular path and keep the result wrapped, so the
      // model never sweeps the long way when target/current land on opposite
      // sides of ±180 (target is already wrapped; heading/Z free-integrates).
      current.x = orientation.wrapDeg(current.x + orientation.wrapDeg(target.x - current.x) * k);
      current.y = orientation.wrapDeg(current.y + orientation.wrapDeg(target.y - current.y) * k);
      current.z = orientation.wrapDeg(current.z + orientation.wrapDeg(target.z - current.z) * k);

      const vr = viewRotRef.current;
      if (viewRef.current) {
        viewRef.current.style.transform = `rotateX(${vr.x}deg) rotateY(${vr.y}deg)`;
      }
      // Cylinder axis is vertical (CSS Y). Heading/yaw (Z) spins about it; the two
      // tilts (X, Y) lean it. Flip a sign here if a motion reads backwards.
      if (modelRef.current) {
        modelRef.current.style.transform =
          `rotateY(${current.z}deg) rotateX(${current.x}deg) rotateZ(${-current.y}deg)`;
      }
      // Pitch/Yaw readouts (X/Y tilt). Heading (Z) still drives the model's
      // roll spin above but is no longer shown.
      if (readRefs.x.current) readRefs.x.current.textContent = `${current.x.toFixed(2)}°`;
      if (readRefs.y.current) readRefs.y.current.textContent = `${current.y.toFixed(2)}°`;

      raf = requestAnimationFrame(tick);
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [viewRef, modelRef, viewRotRef, readRefs]);
}
