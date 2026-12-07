/**
 * The Assistant's progress while a question is answered, the way the web client shows it (Josh, 2026-12-06: "the
 * progress should replace in place, then disappear when the answer comes back"). At a terminal it is one line that
 * rewrites itself and is cleared before the answer prints. Piped or redirected, each status is its own line, so a log
 * keeps them all.
 */

/** Where progress is written: standard error, in practice. */
export interface ProgressStream {
  readonly isTTY?: boolean;
  readonly columns?: number;
  readonly write: (text: string) => unknown;
}

export interface ProgressLine {
  /** Shows a status, in place of the one before. */
  readonly show: (text: string) => void;
  /** Takes the status away, so what prints next starts on a clean line. Nothing to clear is a no-op. */
  readonly clear: () => void;
}

/** Back to the start of the line, and the line erased. */
const ERASE_LINE = '\r\u001b[2K';

/** One status line on a terminal; one line per status anywhere else. `mask` hides any secret before it is written. */
export const progressLine = (stream: ProgressStream, mask: (text: string) => string = text => text): ProgressLine => {
  if (stream.isTTY !== true) {
    return { show: text => stream.write(`${mask(`… ${text}`)}\n`), clear: () => {} };
  }
  // Whether a status is on screen: local to this line, never shared.
  const state = { shown: false };
  return {
    show: text => {
      // One column short of the window, so the line never wraps: a wrapped line cannot be erased in place.
      // 0 columns is a terminal that reports no size: unknown, not narrow (2026-12-06: a pseudo-terminal cut "Reading").
      const width = Math.max(10, (stream.columns || 80) - 1);
      const line = mask(`… ${text}`);
      stream.write(`${ERASE_LINE}${line.length > width ? `${line.slice(0, width - 1)}…` : line}`);
      state.shown = true;
    },
    clear: () => {
      if (!state.shown) return;
      stream.write(ERASE_LINE);
      state.shown = false;
    }
  };
};
