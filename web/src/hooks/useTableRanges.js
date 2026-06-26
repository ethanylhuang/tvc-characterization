import { useEffect, useState } from "react";
import * as tables from "../lib/tables.js";

// Re-renders consumers when the lookup tables change (load or auto-tune), so the
// gimbal-angle inputs can update their min/max bounds.
export function useTableRanges() {
  const [ranges, setRanges] = useState(() => tables.getRanges());
  useEffect(() => tables.onChange(() => setRanges(tables.getRanges())), []);
  return ranges;
}
