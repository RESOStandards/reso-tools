import { describe, expect, it } from 'vitest';
import { progressLine } from '../../src/cli/progress-line.js';

const ERASE = '\r\u001b[2K';
const recorder = (isTTY: boolean, columns = 80) => {
  const written: string[] = [];
  return { stream: { isTTY, columns, write: (text: string) => written.push(text) }, written };
};

describe('progress at a terminal', () => {
  it('rewrites one line in place and clears it once', () => {
    const { stream, written } = recorder(true);
    const line = progressLine(stream);
    line.show('Reading your question');
    line.show('Looking the element up in the Data Dictionary');
    line.clear();
    line.clear();
    expect(written).toEqual([`${ERASE}… Reading your question`, `${ERASE}… Looking the element up in the Data Dictionary`, ERASE]);
    expect(written.join('')).not.toContain('\n');
  });

  it('cuts a long status to the window, so it never wraps', () => {
    const { stream, written } = recorder(true, 30);
    progressLine(stream).show('Researching across RESO sources and the industry aggregates');
    const shown = (written[0] ?? '').replace(ERASE, '');
    expect(shown.length).toBe(29); // one column short of the window, the ellipsis included
    expect(shown.endsWith('…')).toBe(true);
  });

  it('treats a terminal that reports 0 columns as unknown, not narrow', () => {
    const { stream, written } = recorder(true, 0);
    progressLine(stream).show('Looking the element up in the Data Dictionary');
    expect(written[0]).toBe(`${ERASE}… Looking the element up in the Data Dictionary`);
  });

  it('clears nothing when nothing was shown', () => {
    const { stream, written } = recorder(true);
    progressLine(stream).clear();
    expect(written).toEqual([]);
  });

  it('hides a secret before it is written', () => {
    const { stream, written } = recorder(true);
    progressLine(stream, text => text.replace('SENTINEL', '***')).show('SENTINEL');
    expect(written[0]).toBe(`${ERASE}… ***`);
  });
});

describe('progress piped or redirected', () => {
  it('keeps each status as a line of its own, and clearing writes nothing', () => {
    const { stream, written } = recorder(false);
    const line = progressLine(stream);
    line.show('Reading your question');
    line.show('Looking the element up');
    line.clear();
    expect(written).toEqual(['… Reading your question\n', '… Looking the element up\n']);
  });
});
