import { useEffect, useState } from "react";
import * as tables from "../lib/tables.js";

// Re-renders consumers when the servo trim changes (load, manual edit, or
// autotrim), so the trim fields reflect the shared persisted value.
export function useTrim() {
  const [trim, setTrim] = useState(() => ({ p: tables.getTrim("p"), y: tables.getTrim("y") }));
  useEffect(() => tables.onTrimChange(() => setTrim({ p: tables.getTrim("p"), y: tables.getTrim("y") })), []);
  return trim;
}
