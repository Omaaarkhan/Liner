import { forwardRef } from "react";
import type { QualityMode } from "@audio-ripper/shared";
import { FORMAT_OPTIONS } from "../lib/jobs";
import { LinkIcon, ScissorsIcon } from "./Icons";
import { SegmentedControl } from "./SegmentedControl";

interface ToolbarProps {
  url: string;
  onUrlChange: (url: string) => void;
  format: QualityMode;
  onFormatChange: (format: QualityMode) => void;
  trim: boolean;
  onTrimChange: (trim: boolean) => void;
  onSubmit: () => void;
  pasteShortcut: string;
}

export const Toolbar = forwardRef<HTMLInputElement, ToolbarProps>(function Toolbar(
  { url, onUrlChange, format, onFormatChange, trim, onTrimChange, onSubmit, pasteShortcut },
  inputRef
) {
  return (
    // noValidate: the app explains what is wrong with a link itself, and fills in a missing https://.
    <form
      className="toolbar"
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <label className="url-field">
        <LinkIcon className="url-icon" />
        <span className="visually-hidden">Link</span>
        <input
          ref={inputRef}
          id="url"
          type="text"
          inputMode="url"
          value={url}
          spellCheck={false}
          autoComplete="off"
          placeholder="Paste a YouTube or SoundCloud link"
          onChange={(event) => onUrlChange(event.target.value)}
        />
        {!url ? <kbd className="url-hint">{pasteShortcut}</kbd> : null}
      </label>

      <SegmentedControl label="Format" options={FORMAT_OPTIONS} value={format} onChange={onFormatChange} />

      <button
        type="button"
        className={`toggle${trim ? " is-on" : ""}`}
        aria-pressed={trim}
        aria-label="Trim"
        title={trim ? "Trim is on: downloads wait for you to pick the part to keep" : "Trim: pick the part to keep before saving"}
        onClick={() => onTrimChange(!trim)}
      >
        <ScissorsIcon />
        <span className="toggle-label">Trim</span>
      </button>

      <button type="submit" className="button primary" disabled={!url.trim()}>
        Download
      </button>
    </form>
  );
});
