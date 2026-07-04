// Connection status line + transport buttons. USB talks straight to the
// Teensy; Radio talks through the laptop-side RYLR998 (pick ITS serial port).
export function ConnectionBar({ status, error, connected, transport, connect, disconnect }) {
  return (
    <>
      <div className={`status${error ? " error" : ""}`}>{status}</div>
      <div className="row">
        <button onClick={() => connect("usb")} disabled={connected}>
          {connected && transport === "usb" ? "USB ✓" : "Connect USB"}
        </button>
        <button onClick={() => connect("radio")} disabled={connected}>
          {connected && transport === "radio" ? "Radio ✓" : "Connect radio"}
        </button>
        <button className="secondary" onClick={() => disconnect()} disabled={!connected}>
          Disconnect
        </button>
      </div>
    </>
  );
}
