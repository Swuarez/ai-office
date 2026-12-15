import { useState, type RefObject } from "react";

export default function AskBar({
  onSubmit,
  busy = false,
  inputRef,
}: {
  onSubmit: (text: string) => void;
  busy?: boolean;
  inputRef?: RefObject<HTMLInputElement | null>;
}) {
  const [text, setText] = useState("");
  return (
    <form
      className="askbar"
      aria-busy={busy}
      onSubmit={(e) => {
        e.preventDefault();
        const value = text.trim();
        if (!value || busy) return;
        setText("");
        onSubmit(value);
      }}
    >
      <span className="lang">
        <svg className="ic" style={{ width: 14, height: 14 }} viewBox="0 0 24 24"><path d="M4 10v4M8 7v10M12 4v16M16 7v10M20 10v4" /></svg>
        Ask
      </span>
      <input
        ref={inputRef}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder="Describe a task…"
        aria-label="Create a task in the current room"
        disabled={busy}
      />
      <button type="submit" className="micbtn" title="Create task" aria-label="Create task" disabled={busy}>
        <svg className="ic" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14" /></svg>
      </button>
    </form>
  );
}
