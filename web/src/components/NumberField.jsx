import { useEffect, useState } from "react";

// A numeric input that commits only on Enter. Editing marks it "pending" (amber)
// until committed, and it re-syncs when the committed value changes externally
// (e.g. "Center both" or a raw-µs write-back).
export function NumberField({ label, value, onCommit, suffix, ...inputProps }) {
  const [buffer, setBuffer] = useState(value);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    setBuffer(value);
    setPending(false);
  }, [value]);

  const handleKeyDown = (event) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    setPending(false);
    onCommit(buffer);
  };

  return (
    <div className="field">
      <label>{label}</label>
      <input
        type="number"
        className={pending ? "pending" : ""}
        value={buffer}
        onChange={(event) => { setBuffer(event.target.value); setPending(true); }}
        onKeyDown={handleKeyDown}
        {...inputProps}
      />
      {suffix}
    </div>
  );
}
