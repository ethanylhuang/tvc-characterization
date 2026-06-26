// Connection status line + connect/disconnect buttons.
export function ConnectionBar({ status, error, connected, connect, disconnect }) {
  return (
    <>
      <div className={`status${error ? " error" : ""}`}>{status}</div>
      <div className="row">
        <button onClick={() => connect()} disabled={connected}>Connect</button>
        <button className="secondary" onClick={() => disconnect()} disabled={!connected}>
          Disconnect
        </button>
      </div>
    </>
  );
}
