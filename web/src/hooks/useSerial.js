import { useEffect, useState } from "react";
import * as serial from "../lib/serial.js";

// Subscribes to the serial manager and exposes connection state + actions.
export function useSerial() {
  const [status, setStatus] = useState("Disconnected");
  const [error, setError] = useState(false);
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    const offStatus = serial.on("status", (text, isError = false) => {
      setStatus(text);
      setError(!!isError);
    });
    const offConn = serial.on("connection", (on) => setConnected(on));
    return () => {
      offStatus();
      offConn();
    };
  }, []);

  return {
    status,
    error,
    connected,
    connect: serial.connect,
    disconnect: serial.disconnect,
  };
}
