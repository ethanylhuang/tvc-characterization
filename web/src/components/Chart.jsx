// Thin imperative wrapper over plotly.js. We call Plotly.react directly (rather
// than pull in react-plotly.js) to keep deps minimal and avoid React-19 peer
// issues. Plotly's defaults already provide zoom, pan, box-zoom, hover readout
// of the exact data point, and click-to-toggle legend entries — exactly the
// controls we want, with no extra config.
import { useEffect, useRef } from "react";
import Plotly from "plotly.js-basic-dist-min";

const CONFIG = {
  responsive: true,
  displaylogo: false,
  scrollZoom: true,
  // Drop the camera/select buttons we don't need; keep zoom/pan/autoscale/reset.
  modeBarButtonsToRemove: ["select2d", "lasso2d", "toImage"],
};

export function Chart({ data, layout }) {
  const ref = useRef(null);

  useEffect(() => {
    if (ref.current) Plotly.react(ref.current, data, layout, CONFIG);
  }, [data, layout]);

  useEffect(() => {
    const el = ref.current;
    return () => { if (el) Plotly.purge(el); };
  }, []);

  return <div className="chart" ref={ref} />;
}
