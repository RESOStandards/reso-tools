import { describe, expect, it } from 'vitest';
import { renderAnswer } from '../../src/cli/ask-command.js';
import { MAX_TERMINAL_WIDTH, renderMarkdownForTerminal, stdoutTerminal, visibleLength, wrap } from '../../src/cli/terminal-markdown.js';

const PLAIN = { color: false, width: 80 } as const;
const COLOR = { color: true, width: 80 } as const;
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching the ANSI styles the renderer writes
const stripAnsi = (text: string): string => text.replace(/\u001b\[[0-9;]*m/g, '');

/** The Assistant's answer to "List the StandardStatus values with their definitions in a table." (its field card). */
const FIELD_CARD = [
  '**StandardStatus** (Property): The status of the listing as it reflects the state of the contract between the listing agent and seller, or an agreement with a buyer (e.g., Active, Active Under Contract, Canceled, Closed, Expired, Pending, Withdrawn). This is a single-select field.',
  '',
  'Enumeration StandardStatus (Locked with Enumerations), single-select, 11 standard values. In DD 2.0 and 2.1. [dd.reso.org/DD2.1/Property/StandardStatus/](https://dd.reso.org/DD2.1/Property/StandardStatus/)',
  '',
  '| Value | Definition |',
  '|---|---|',
  '| Active | The listing is on market and an offer has not been accepted. |',
  '| Active Under Contract | An offer has been accepted but the listing is still on market. |',
  '| Closed | The purchase contract has been fulfilled or the lease agreement has been executed and the listing is off market. |',
  '| Hold | A contract exists between the seller and the listing participant. The listing is off market with the intent to return to market, but showings may be restricted. Withdrawn is a similar status but may convey the intent not to go back on market. |',
  '',
  'Related: DevelopmentStatus, DocumentStatus, MlsStatus.',
  '',
  'Want the local variants, what Confluence says about it, or a full research pass?'
].join('\n');

/** Whether every style a line turns on is turned off by its end, so nothing bleeds into the next column or line. */
const balanced = (line: string): boolean => {
  const ends: Record<string, string[]> = { '22': ['1', '2'], '23': ['3'], '24': ['4'], '39': ['36'] };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: matching the ANSI styles the renderer writes
  const open = [...line.matchAll(/\u001b\[(\d+)m/g)].reduce<string[]>((on, m) => {
    const code = m[1] ?? '';
    return ends[code] ? on.filter(c => !(ends[code] ?? []).includes(c)) : on.concat(code);
  }, []);
  return open.length === 0;
};

describe('the Assistant field card in a terminal', () => {
  const out = renderMarkdownForTerminal(FIELD_CARD, PLAIN);
  const lines = out.split('\n');

  it('leaves no Markdown syntax behind', () => {
    expect(out).not.toContain('**');
    expect(out).not.toMatch(/^\|/m);
    expect(out).not.toContain('](');
    expect(out).not.toContain('|---');
  });

  it('keeps every word of the answer', () => {
    const words = (s: string): string[] =>
      s
        .replace(/[*|[\]()]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length > 0 && !/^-+$/.test(w));
    const shown = new Set(words(out));
    // A link whose text is its address shows the full address, which holds the text.
    expect(words(FIELD_CARD).filter(w => !shown.has(w) && ![...shown].some(s => s.includes(w)))).toEqual([]);
  });

  it('draws the table as aligned columns under a rule, wrapped to the width', () => {
    expect(lines.some(l => /^Value\s+Definition$/.test(l))).toBe(true);
    expect(lines.some(l => /^─+\s+─+$/.test(l))).toBe(true);
    const definitionColumn = lines.find(l => l.startsWith('Active  '))?.indexOf('The listing');
    expect(lines.find(l => l.startsWith('Hold'))?.indexOf('A contract')).toBe(definitionColumn);
    expect(lines.every(l => visibleLength(l) <= PLAIN.width)).toBe(true);
  });

  it('shows the link as its address, since the text is the address', () => {
    expect(out).toContain('https://dd.reso.org/DD2.1/Property/StandardStatus/');
    expect(out).not.toContain('dd.reso.org/DD2.1/Property/StandardStatus/ (');
  });

  it('lays out the same with colors on, and every line closes its own styles', () => {
    const colored = renderMarkdownForTerminal(FIELD_CARD, COLOR);
    expect(colored).toContain('\u001b[1mStandardStatus\u001b[22m');
    expect(stripAnsi(colored)).toBe(out);
    expect(colored.split('\n').every(balanced)).toBe(true);
  });
});

describe('inline Markdown', () => {
  const one = (md: string): string => renderMarkdownForTerminal(md, PLAIN);

  it('turns emphasis into plain text, leaving an underscore inside a word alone', () => {
    expect(one('**bold** and *italic* and __strong__ and _em_')).toBe('bold and italic and strong and em');
    expect(one('Use Property_Status_Field and 2 * 3 * 4')).toBe('Use Property_Status_Field and 2 * 3 * 4');
  });

  it('shows a link with its address, a bare address as itself and a relative link as its text', () => {
    expect(one('[the guide](https://tools.reso.org/guides/)')).toBe('the guide (https://tools.reso.org/guides/)');
    expect(one('[tools.reso.org](https://tools.reso.org/)')).toBe('https://tools.reso.org/');
    expect(one('[DD guidance](guides/dd-transport-guidance.md)')).toBe('DD guidance');
    expect(one('[a page](https://example.org/a_b_c_)')).toBe('a page (https://example.org/a_b_c_)');
  });

  it('shows code as written, never read for emphasis', () => {
    expect(one('Use `$filter=**x**` here')).toBe('Use $filter=**x** here');
    expect(renderMarkdownForTerminal('Use `$top`', COLOR)).toBe('Use \u001b[36m$top\u001b[39m');
  });
});

describe('emphasis around code', () => {
  const NOTE = '_Not found: `ExteriorColor`, `HouseColor`._';
  const plain = (md: string): string => renderMarkdownForTerminal(md, PLAIN);
  const styled = (md: string): string => renderMarkdownForTerminal(md, COLOR);
  const ITALIC = ['\u001b[3m', '\u001b[23m'] as const;
  const BOLD = ['\u001b[1m', '\u001b[22m'] as const;
  const code = (text: string): string => `\u001b[36m${text}\u001b[39m`;

  it('reads italics that enclose code spans, leaving no underscore behind', () => {
    expect(plain(NOTE)).toBe('Not found: ExteriorColor, HouseColor.');
    expect(plain('*Not found: `ExteriorColor`.*')).toBe('Not found: ExteriorColor.');
  });

  it('styles the note as italic and each code span inside it as code', () => {
    expect(styled(NOTE)).toBe(`${ITALIC[0]}Not found: ${code('ExteriorColor')}, ${code('HouseColor')}.${ITALIC[1]}`);
  });

  it('reads bold that encloses a code span, and emphasis that is only a code span', () => {
    expect(styled('**Use `$top` here**')).toBe(`${BOLD[0]}Use ${code('$top')} here${BOLD[1]}`);
    expect(styled('_`ListPrice`_')).toBe(`${ITALIC[0]}${code('ListPrice')}${ITALIC[1]}`);
  });

  it('still never reads the inside of a code span for emphasis', () => {
    expect(plain('_See `a_b` and `**c**`._')).toBe('See a_b and **c**.');
    expect(plain('Use `_x_` and `y_z`')).toBe('Use _x_ and y_z');
  });

  it('reads emphasis beside a code span as it did, and leaves unmatched markers alone', () => {
    expect(plain('`x` _em_ and *it* `y`')).toBe('x em and it y');
    expect(plain('`x`_em_')).toBe('xem');
    expect(plain('snake_`x`_case')).toBe('snake_x_case');
    expect(plain('2 * `a` * 3')).toBe('2 * a * 3');
  });

  it('keeps the style on each line when the note wraps', () => {
    const lines = renderMarkdownForTerminal(`_Not found: ${'`ExteriorColor`, '.repeat(8)}\`HouseColor\`._`, {
      color: true,
      width: 40
    }).split('\n');
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.every(line => line.startsWith(ITALIC[0]) && balanced(line))).toBe(true);
    expect(stripAnsi(lines.join(' '))).not.toContain('_');
  });

  it('shows a line that already holds a marker character, with its code spans', () => {
    expect(plain('a \uE0000\uE001 `b` c')).toBe('a \uE0000\uE001 b c');
  });
});

describe('blocks', () => {
  it('bullets a list, keeps numbers and joins an indented line to its item', () => {
    expect(renderMarkdownForTerminal('- one\n- two\n  continued\n  - nested', PLAIN)).toBe('• one\n• two continued\n  • nested');
    expect(renderMarkdownForTerminal('1. first\n2. second', PLAIN)).toBe('1. first\n2. second');
  });

  it('shows a heading as its text, a quote with a bar and code as written', () => {
    expect(renderMarkdownForTerminal('## Short answer\nIt is 2.1.', PLAIN)).toBe('Short answer\n\nIt is 2.1.');
    expect(renderMarkdownForTerminal('> quoted', PLAIN)).toBe('│ quoted');
    expect(renderMarkdownForTerminal('```\n$filter=A eq 1\n```', PLAIN)).toBe('  $filter=A eq 1');
  });

  it('wraps a paragraph to the width and never breaks an address', () => {
    const long = `${'word '.repeat(40)}https://dd.reso.org/DD2.1/Property/StandardStatus/ end`;
    const lines = renderMarkdownForTerminal(long, { color: false, width: 40 }).split('\n');
    expect(lines.filter(l => !l.includes('https')).every(l => l.length <= 40)).toBe(true);
    expect(lines).toContain('https://dd.reso.org/DD2.1/Property/StandardStatus/');
  });

  it('wraps table cells within their columns and spaces rows that wrap', () => {
    const table = [
      '| Value | Definition | Off market? |',
      '|---|---|---|',
      '| Hold | A contract exists between the seller and the listing participant. The listing is off market. | Yes |',
      '| Active | On market. | No |'
    ].join('\n');
    const lines = renderMarkdownForTerminal(table, { color: false, width: 50 }).split('\n');
    expect(lines.every(l => l.length <= 50)).toBe(true);
    expect(lines).toContain('');
    expect(lines.find(l => l.startsWith('Hold'))).toMatch(/Yes$/);
  });

  it('keeps an escaped pipe inside its cell', () => {
    expect(renderMarkdownForTerminal('| A | B |\n|---|---|\n| x \\| y | z |', PLAIN).split('\n')[2]).toBe('x | y  z');
  });
});

describe('wrap', () => {
  it('carries a style across lines without letting it bleed', () => {
    const lines = wrap('\u001b[1mone two three four\u001b[22m', 9);
    expect(lines.map(stripAnsi)).toEqual(['one two', 'three', 'four']);
    expect(lines.every(balanced)).toBe(true);
    expect(lines[1]).toBe('\u001b[1mthree\u001b[22m');
  });
});

describe('an answer for a terminal', () => {
  const answer = {
    answer: '## Short answer\nThe Data Dictionary 2.1 is the current version.',
    citations: [{ id: 'a', title: 'Data Dictionary versions', ref: 'references/dd-versions.md' }],
    sectionReviews: [{ heading: 'Short answer', status: 'not-confirmed', statements: ['It was ratified in 2025.'] }]
  } as const;

  it('puts each label right above its list', () => {
    expect(renderAnswer(answer, { terminal: PLAIN })).toBe(
      [
        'Short answer',
        '',
        'The Data Dictionary 2.1 is the current version.',
        '',
        'A reviewer could not confirm:',
        '• Short answer: It was ratified in 2025.',
        '',
        'Sources:',
        '• Data Dictionary versions (references/dd-versions.md)'
      ].join('\n')
    );
  });

  it('names a source once when its reference is its title, as the shell prints it', () => {
    const repeated = { ...answer, citations: [{ id: 'a', title: 'local-fields-and-extensions', ref: 'Local-Fields-And-Extensions ' }] };
    expect(renderAnswer(repeated, { terminal: PLAIN }).split('\n').slice(-2)).toEqual(['Sources:', '• local-fields-and-extensions']);
  });

  it('is the Markdown as written without a terminal', () => {
    expect(renderAnswer(answer)).toContain('## Short answer');
  });
});

describe('the options for standard output', () => {
  it('styles only a terminal, never with NO_COLOR', () => {
    expect(stdoutTerminal({ isTTY: true, columns: 80 }, {}).color).toBe(true);
    expect(stdoutTerminal({ isTTY: false, columns: 80 }, {}).color).toBe(false);
    expect(stdoutTerminal({ isTTY: true, columns: 80 }, { NO_COLOR: '1' }).color).toBe(false);
  });

  it('wraps to the terminal, within limits', () => {
    expect(stdoutTerminal({ isTTY: true, columns: 60 }, {}).width).toBe(60);
    expect(stdoutTerminal({ isTTY: true, columns: 300 }, {}).width).toBe(MAX_TERMINAL_WIDTH);
    expect(stdoutTerminal({ isTTY: true, columns: 20 }, {}).width).toBe(40);
    expect(stdoutTerminal({}, {}).width).toBe(MAX_TERMINAL_WIDTH);
    expect(stdoutTerminal({ isTTY: true, columns: 0 }, {}).width).toBe(MAX_TERMINAL_WIDTH); // a terminal that reports no size
  });
});
