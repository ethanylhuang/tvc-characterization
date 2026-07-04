import { useEffect, useState } from "react";
import * as link from "../lib/link.js";

// Subscribes to the link manager (USB serial or LoRa radio) and exposes
// connection state + actions. Kept the old name/shape so every consumer of
// { connected, connect, disconnect } works unchanged.
export function useSerial() {
  const [status, setStatus] = useState("Disconnected");
  const [error, setError] = useState(false);
  const [connected, setConnected] = useState(false);
  const [transport, setTransport] = useState(null);

  useEffect(() => {
    const offStatus = link.on("status", (text, isError = false) => {
      setStatus(text);
      setError(!!isError);
    });
    const offConn = link.on("connection", (on) => setConnected(on));
    const offTrans = link.on("transport", (t) => setTransport(t));
    return () => {
      offStatus();
      offConn();
      offTrans();
    };
  }, []);

  return {
    status,
    error,
    connected,
    transport,
    connect: link.connect, // connect("usb") / connect("radio")
    disconnect: link.disconnect,
  };
}
