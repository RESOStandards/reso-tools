/**
 * The Assistant's Markdown as a terminal shows it (Josh, 2026-12-06: "I wonder if we can't render the markdown as
 * something more CLI friendly?"). It covers what the Assistant writes: headings, paragraphs, bullet and numbered
 * lists, block quotes, fenced code, rules, tables, bold, italics, inline code and links. Anything else passes through
 * as written, so nothing in an answer is lost, except what a terminal would act on instead of showing: escape sequences
 * and control characters (`withoutTerminalControls`).
 *
 * Styles are ANSI codes only when `color` is on: a terminal that shows them, never a pipe, a file or NO_COLOR. Without
 * them the layout is the same in plain text: tables aligned, lists bulleted, paragraphs wrapped to `width`.
 */

export interface TerminalOptions {
  /** ANSI styles. */
  readonly color: boolean;
  /** The width to wrap to, in columns. */
  readonly width: number;
}

/** The widest a paragraph runs, however wide the terminal: long lines are hard to read. */
export const MAX_TERMINAL_WIDTH = 100;
const MIN_TERMINAL_WIDTH = 40;

/** The options for standard output: styles only in a terminal and never with NO_COLOR, wrapped to its width. */
export const stdoutTerminal = (
  stdout: { readonly isTTY?: boolean; readonly columns?: number } = process.stdout,
  env: Readonly<Record<string, string | undefined>> = process.env
): TerminalOptions => ({
  color: stdout.isTTY === true && (env.NO_COLOR ?? '') === '',
  // A terminal that reports no size reports 0 columns (a pseudo-terminal, some CI runners): that is unknown, not narrow.
  width: Math.max(MIN_TERMINAL_WIDTH, Math.min(stdout.columns || MAX_TERMINAL_WIDTH, MAX_TERMINAL_WIDTH))
});

// biome-ignore lint/suspicious/noControlCharactersInRegex: an ANSI style is an escape character followed by its code
const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * The escape sequences a terminal acts on: CSI (`ESC [`, its parameters, a final byte), OSC (`ESC ]` up to BEL or
 * ST, `ESC` and a backslash: a window title, a clipboard write, a hyperlink), the string commands DCS, SOS, PM and APC
 * (`ESC P`, `X`, `^`, `_` up to ST) and the two-character escapes. A string command with no end is read as a
 * two-character escape: its opening goes and the rest stays as text, so nothing after it is hidden.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the escape sequences a terminal acts on
const ESCAPE_SEQUENCE = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[PX^_][^\u001b]*\u001b\\|[ -/]*[0-~])/g;

/** Control characters but the newline and the tab: C0, DEL and C1 (which some terminals read as escapes). */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the control characters a terminal acts on
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;

/**
 * Text as a terminal shows it and does not act on it: escape sequences and control characters removed, a carriage
 * return read as a newline, newlines and tabs kept. For text from a server (the Assistant's answers, its progress and
 * its errors), which could otherwise retitle the window, clear the screen, write to the clipboard or overwrite a line.
 */
export const withoutTerminalControls = (text: string): string =>
  text.replace(/\r\n?/g, '\n').replace(ESCAPE_SEQUENCE, '').replace(CONTROL, '');

/** How many columns a text takes, styles not counted. */
export const visibleLength = (text: string): number => text.replace(ANSI, '').length;

interface Styles {
  readonly bold: (text: string) => string;
  readonly italic: (text: string) => string;
  readonly dim: (text: string) => string;
  readonly code: (text: string) => string;
  readonly underline: (text: string) => string;
}

const ansi =
  (on: number, off: number) =>
  (text: string): string =>
    `\u001b[${on}m${text}\u001b[${off}m`;
const same = (text: string): string => text;

const stylesFor = (color: boolean): Styles =>
  color
    ? { bold: ansi(1, 22), italic: ansi(3, 23), dim: ansi(2, 22), code: ansi(36, 39), underline: ansi(4, 24) }
    : { bold: same, italic: same, dim: same, code: same, underline: same };

// ── Inline ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * A link as a terminal can use it: the address alone when the text is the address, the text and the address when they
 * differ, and the text alone for a relative link, which names a page of the Assistant's and is no address to open.
 */
const linkText = (label: string, url: string, st: Styles): string => {
  if (!/^(https?:|mailto:)/i.test(url)) return label;
  const bare = (s: string): string => s.replace(/^(https?:\/\/|mailto:)/i, '').replace(/\/$/, '');
  return bare(label) === bare(url) ? st.underline(url) : `${label} (${st.underline(url)})`;
};

/** Bold and italics. An underscore inside a word (snake_case) stays as it is. */
const emphasis = (text: string, st: Styles): string =>
  text
    .replace(/\*\*([^*]+)\*\*/g, (_m, b: string) => st.bold(b))
    .replace(/(^|[^\w])__([^_]+)__(?=[^\w]|$)/g, (_m, pre: string, b: string) => `${pre}${st.bold(b)}`)
    .replace(/(^|[^*\w])\*([^*\s](?:[^*]*[^*\s])?)\*(?=[^*\w]|$)/g, (_m, pre: string, i: string) => `${pre}${st.italic(i)}`)
    .replace(/(^|[^\w])_([^_\s](?:[^_]*[^_\s])?)_(?=[^\w]|$)/g, (_m, pre: string, i: string) => `${pre}${st.italic(i)}`);

const LINK = /^\[([^\]]+)\]\(([^)\s]+)\)$/;

/** Text with links: a link's address is never read for emphasis, so an underscore in it stays. */
const withLinks = (text: string, st: Styles): string =>
  text
    .split(/(\[[^\]]+\]\([^)\s]+\))/)
    .map(part => {
      const m = LINK.exec(part);
      return m ? linkText(emphasis(m[1] ?? '', st), m[2] ?? '', st) : emphasis(part, st);
    })
    .join('');

/** One line's inline Markdown. A code span is shown as written, styled as code, and never read for emphasis. */
const renderInline = (text: string, st: Styles): string =>
  text
    .split(/(`[^`]+`)/)
    .map(part => (/^`[^`]+`$/.test(part) ? st.code(part.slice(1, -1)) : withLinks(part, st)))
    .join('');

// ── Wrapping ────────────────────────────────────────────────────────────────────────────────────────

/** The code that turns each style off, and the styles each off code ends. */
const CLOSE: Readonly<Record<string, string>> = { '1': '22', '2': '22', '3': '23', '4': '24', '36': '39' };
const ENDS: Readonly<Record<string, ReadonlyArray<string>>> = { '22': ['1', '2'], '23': ['3'], '24': ['4'], '39': ['36'] };

/**
 * Lines that each close the styles still open at their end and reopen them on the next, so a phrase in bold that
 * wraps stays bold and nothing bleeds past its own line: into the padding, or into the next column of a table.
 */
const balanceStyles = (lines: ReadonlyArray<string>): ReadonlyArray<string> =>
  lines.reduce<{ readonly out: ReadonlyArray<string>; readonly open: ReadonlyArray<string> }>(
    (acc, line) => {
      // biome-ignore lint/suspicious/noControlCharactersInRegex: an ANSI style is an escape character followed by its code
      const active = [...line.matchAll(/\u001b\[(\d+)m/g)].reduce<ReadonlyArray<string>>((on, m) => {
        const code = m[1] ?? '';
        const ends = ENDS[code];
        if (ends) return on.filter(c => !ends.includes(c));
        return CLOSE[code] ? [...on.filter(c => c !== code), code] : on;
      }, acc.open);
      const reopened = acc.open.map(c => `\u001b[${c}m`).join('') + line;
      const closed = [...active]
        .reverse()
        .map(c => `\u001b[${CLOSE[c]}m`)
        .join('');
      return { out: [...acc.out, reopened + closed], open: active };
    },
    { out: [], open: [] }
  ).out;

/** Words wrapped to `width`, the first line after `first` and the rest after `rest`. A word longer than the line (an
 *  address) gets a line of its own and is never broken. */
export const wrap = (text: string, width: number, first = '', rest = first): ReadonlyArray<string> => {
  const words = text.split(/\s+/).filter(w => w.length > 0);
  if (words.length === 0) return [first.trimEnd()];
  const lines = words.reduce<string[]>(
    (lines, word) => {
      const at = lines.length - 1;
      const current = lines[at] ?? '';
      const prefix = at === 0 ? first : rest;
      const isEmpty = visibleLength(current) === visibleLength(prefix);
      if (isEmpty) {
        lines[at] = `${current}${word}`;
      } else if (visibleLength(current) + 1 + visibleLength(word) <= width) {
        lines[at] = `${current} ${word}`;
      } else {
        lines.push(`${rest}${word}`);
      }
      return lines;
    },
    [first]
  );
  return balanceStyles(lines);
};

// ── Tables ──────────────────────────────────────────────────────────────────────────────────────────

const isTableRule = (line: string): boolean => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line);

/** A table row's cells, the outer pipes dropped. An escaped pipe (`\|`) stays inside its cell. */
const cellsOf = (line: string): ReadonlyArray<string> =>
  line
    .trim()
    .replace(/^\|/, '')
    .replace(/(?<!\\)\|$/, '')
    .split(/(?<!\\)\|/)
    .map(c => c.trim().replace(/\\\|/g, '|'));

const COLUMN_GAP = 2;
const MIN_COLUMN = 8;

/**
 * Columns as wide as their widest cell, the widest narrowed one column at a time until the table fits the width (no
 * column below eight, or its own width when that is less). A table with more columns than fit runs wider.
 */
const fitColumns = (natural: ReadonlyArray<number>, width: number): ReadonlyArray<number> => {
  const available = width - COLUMN_GAP * (natural.length - 1);
  const floor = natural.map(n => Math.min(n, MIN_COLUMN));
  const widths = [...natural];
  const total = (): number => widths.reduce((a, b) => a + b, 0);
  while (total() > available) {
    const widest = widths.reduce((best, w, i) => (w - floor[i] > widths[best] - floor[best] ? i : best), 0);
    if (widths[widest] <= floor[widest]) break;
    widths[widest] -= 1;
  }
  return widths;
};

const padTo = (text: string, width: number): string => text + ' '.repeat(Math.max(0, width - visibleLength(text)));

/** A Markdown table as aligned columns under a rule, each cell wrapped within its column. When a row takes more than
 *  one line, a blank line separates the rows, so each reads as one. */
const tableLines = (lines: ReadonlyArray<string>, opts: TerminalOptions, st: Styles): ReadonlyArray<string> => {
  const rows = lines.filter(l => !isTableRule(l)).map(l => cellsOf(l).map(c => renderInline(c, st)));
  const columns = Math.max(...rows.map(r => r.length));
  const full = rows.map(r => [...r, ...Array.from({ length: columns - r.length }, () => '')]);
  const natural = Array.from({ length: columns }, (_, i) => Math.max(1, ...full.map(r => visibleLength(r[i] ?? ''))));
  const widths = fitColumns(natural, opts.width);
  const [head, ...body] = full;
  const wrapped = body.map(r => r.map((c, i) => wrap(c, widths[i] ?? 1)));
  const spaced = wrapped.some(r => r.some(c => c.length > 1));
  const line = (cells: ReadonlyArray<string>): string =>
    cells
      .map((c, i) => padTo(c, widths[i] ?? 0))
      .join(' '.repeat(COLUMN_GAP))
      .trimEnd();
  const rowLines = (cells: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<string> =>
    Array.from({ length: Math.max(...cells.map(c => c.length)) }, (_, k) => line(cells.map(c => c[k] ?? '')));
  const headLines = rowLines((head ?? []).map((c, i) => wrap(st.bold(c), widths[i] ?? 1)));
  const rule = line(widths.map(w => st.dim('─'.repeat(w))));
  return [...headLines, rule, ...wrapped.flatMap((r, k) => (spaced && k > 0 ? ['', ...rowLines(r)] : rowLines(r)))];
};

// ── Blocks ──────────────────────────────────────────────────────────────────────────────────────────

type Block =
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'table'; readonly lines: ReadonlyArray<string> }
  | { readonly kind: 'list'; readonly items: ReadonlyArray<{ readonly indent: number; readonly marker: string; readonly text: string }> }
  | { readonly kind: 'quote'; readonly text: string }
  | { readonly kind: 'code'; readonly lines: ReadonlyArray<string> }
  | { readonly kind: 'rule' }
  | { readonly kind: 'paragraph'; readonly text: string };

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const LIST_ITEM = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const FENCE = /^\s*(```|~~~)/;

const startsBlock = (line: string, next: string | undefined): boolean =>
  HEADING.test(line) ||
  LIST_ITEM.test(line) ||
  QUOTE.test(line) ||
  RULE.test(line) ||
  FENCE.test(line) ||
  (line.trim().startsWith('|') && next !== undefined && isTableRule(next));

/** The Markdown's blocks, in order. Blank lines end a block; a list's indented lines continue its last item. A parser
 *  that walks the lines once: its index and the blocks it collects are local and never leave this function. */
const blocksOf = (markdown: string): ReadonlyArray<Block> => {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    const next = lines[i + 1];
    if (line.trim() === '') {
      i += 1;
    } else if (FENCE.test(line)) {
      const fence = (FENCE.exec(line)?.[1] ?? '```').slice(0, 3);
      const end = lines.findIndex((l, k) => k > i && l.trim().startsWith(fence));
      const stop = end < 0 ? lines.length : end;
      blocks.push({ kind: 'code', lines: lines.slice(i + 1, stop) });
      i = stop + 1;
    } else if (HEADING.test(line)) {
      const m = HEADING.exec(line);
      blocks.push({ kind: 'heading', level: m?.[1]?.length ?? 1, text: m?.[2] ?? line });
      i += 1;
    } else if (RULE.test(line) && !LIST_ITEM.test(line)) {
      blocks.push({ kind: 'rule' });
      i += 1;
    } else if (line.trim().startsWith('|') && next !== undefined && isTableRule(next)) {
      const end = lines.findIndex((l, k) => k > i && !l.trim().startsWith('|'));
      const stop = end < 0 ? lines.length : end;
      blocks.push({ kind: 'table', lines: lines.slice(i, stop) });
      i = stop;
    } else if (LIST_ITEM.test(line)) {
      const items: { indent: number; marker: string; text: string }[] = [];
      while (i < lines.length) {
        const l = lines[i] ?? '';
        const m = LIST_ITEM.exec(l);
        if (m) {
          items.push({ indent: Math.floor((m[1] ?? '').replace(/\t/g, '  ').length / 2), marker: m[2] ?? '-', text: m[3] ?? '' });
          i += 1;
        } else if (l.trim() !== '' && /^\s+/.test(l) && items.length > 0) {
          const last = items[items.length - 1];
          if (last) last.text = `${last.text} ${l.trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      blocks.push({ kind: 'list', items });
    } else if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? '')) {
        quoted.push(QUOTE.exec(lines[i] ?? '')?.[1] ?? '');
        i += 1;
      }
      blocks.push({ kind: 'quote', text: quoted.join(' ') });
    } else {
      const text: string[] = [];
      while (i < lines.length && (lines[i] ?? '').trim() !== '' && (text.length === 0 || !startsBlock(lines[i] ?? '', lines[i + 1]))) {
        text.push((lines[i] ?? '').trim());
        i += 1;
      }
      blocks.push({ kind: 'paragraph', text: text.join(' ') });
    }
  }
  return blocks;
};

const renderBlock = (block: Block, opts: TerminalOptions, st: Styles): ReadonlyArray<string> => {
  switch (block.kind) {
    case 'heading': {
      const text = renderInline(block.text, st);
      return wrap(block.level <= 2 ? st.underline(st.bold(text)) : st.bold(text), opts.width);
    }
    case 'table':
      return tableLines(block.lines, opts, st);
    case 'list':
      return block.items.flatMap(item => {
        const pad = '  '.repeat(item.indent);
        const marker = /^\d/.test(item.marker) ? `${item.marker} ` : '• ';
        return wrap(renderInline(item.text, st), opts.width, `${pad}${marker}`, `${pad}${' '.repeat(marker.length)}`);
      });
    case 'quote':
      return wrap(renderInline(block.text, st), opts.width, st.dim('│ '), st.dim('│ '));
    case 'code':
      return block.lines.map(l => `  ${st.code(l)}`);
    case 'rule':
      return [st.dim('─'.repeat(Math.min(opts.width, 40)))];
    case 'paragraph':
      return wrap(renderInline(block.text, st), opts.width);
  }
};

/** A paragraph that ends in a colon ("Sources:") introduces the list after it, so the two sit together. */
const introduces = (block: Block | undefined, next: Block): boolean =>
  block?.kind === 'paragraph' && next.kind === 'list' && block.text.replace(/[*_]/g, '').trim().endsWith(':');

/** Markdown as a terminal shows it: one blank line between blocks, every line within `width` but an address. */
export const renderMarkdownForTerminal = (markdown: string, opts: TerminalOptions): string => {
  const st = stylesFor(opts.color);
  const blocks = blocksOf(withoutTerminalControls(markdown));
  return blocks.map((b, i) => (i === 0 ? '' : introduces(blocks[i - 1], b) ? '\n' : '\n\n') + renderBlock(b, opts, st).join('\n')).join('');
};
