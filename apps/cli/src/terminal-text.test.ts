import { expect, it, vi } from 'vitest';
import { renderMarkdown } from './markdown.js';
import {
  createTerminalPainter,
  stringDisplayWidth,
  stripAnsi,
  truncateDisplay,
  truncateDisplayPath,
  truncateMiddle,
  wrapTextByWidth,
} from './terminal-text.js';
import { selectRows } from './terminal-selection.js';

it('keeps visible text between separately terminated OSC sequences', () => {
  const start = '\x1b]0;First title\x1b\\';
  const stop = '\x1b]0;Second title\x1b\\';
  const text = `${start}中 ${stop}x`;

  expect(stripAnsi(text)).toBe('中 x');
  expect(stringDisplayWidth(text)).toBe(4);
  expect(stripAnsi(truncateDisplay(text, 3))).toBe('中 ');
  const softWraps = new Set<number>();
  expect(wrapTextByWidth(text, 3, softWraps).map(stripAnsi)).toEqual(['中 ', 'x']);
  expect([...softWraps]).toEqual([1]);
});

it('keeps color on the first wide character without emitting an empty wrapped row', () => {
  const text = '\x1b[33m中\x1b[0m';
  expect(wrapTextByWidth(text, 1)).toEqual([text]);
});

it('measures, truncates, and wraps a joined emoji as one display character', () => {
  const emoji = '👩🏽‍💻';
  const colored = '\x1b[33m👩🏽\x1b[0m‍💻';
  const text = `a${colored}b`;
  const softWraps = new Set<number>();

  expect.soft(stringDisplayWidth(text)).toBe(4);
  expect.soft(stringDisplayWidth('1️⃣')).toBe(2);
  expect.soft(stripAnsi(truncateDisplay(text, 3))).toBe(`a${emoji}`);
  expect.soft(truncateMiddle(`${emoji}abcdefgh1234`, 9)).toBe(`${emoji}...1234`);
  expect.soft(truncateMiddle('abcdef', 4)).toBe('a...');
  expect.soft(truncateDisplayPath(`${emoji}abcdef/leaf`, 10)).toBe(`${emoji}ab…/leaf`);
  expect.soft(wrapTextByWidth(text, 3, softWraps)).toEqual([`a${colored}`, 'b']);
  expect.soft([...softWraps]).toEqual([1]);
});

it.each([1, 2, 3, 4, 9])('wraps mixed-width plain and styled rows identically at width %i', (width) => {
  const text = '中│a·文\n\n山x\n';
  const plainSoft = new Set<number>();
  const styledSoft = new Set<number>();
  const plain = wrapTextByWidth(text, width, plainSoft);
  const styled = wrapTextByWidth(text.replace(/[^\n]+/g, '\x1b[33m$&\x1b[0m'), width, styledSoft);
  expect(plain).toEqual(styled.map(stripAnsi));
  expect([...plainSoft]).toEqual([...styledSoft]);
});

it('selects a joined emoji using the same display columns as the renderer', () => {
  const text = 'a👩🏽‍💻b';
  const rows = [{ text, indent: 0, soft: false, columns: 4 }];
  expect(selectRows(rows, { x: 2, y: 1 }, { x: 3, y: 1 }).text).toBe('👩🏽‍💻');
});

it.each([false, true])('keeps a Markdown grapheme across style boundaries with color %s', (color) => {
  const softWraps = new Set<number>();
  const lines = renderMarkdown('a**👩🏽**‍💻b  \ncd', 3, color, softWraps);

  expect.soft(lines.map(stripAnsi)).toEqual(['a👩🏽‍💻', 'b', 'cd']);
  expect.soft([...softWraps]).toEqual([1]);
  expect.soft(lines[0]).toBe(color ? 'a\x1b[1m👩🏽\x1b[0m‍💻' : 'a👩🏽‍💻');
  const rows = lines.map((text, index) => ({ text, indent: 0, soft: softWraps.has(index), columns: 3 }));
  expect(selectRows(rows, { x: 1, y: 1 }, { x: 2, y: lines.length }).text).toBe('a👩🏽‍💻b\ncd');
});

it('follows TTY and NO_COLOR at paint time while respecting a frame override', () => {
  const descriptor = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const automatic = createTerminalPainter();
  try {
    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true });
    vi.stubEnv('NO_COLOR', '1');
    expect(automatic.colored).toBe(false);
    expect(automatic.yellow('中')).toBe('中');
    expect(createTerminalPainter(true).yellow('中')).toBe('\x1b[33m中\x1b[0m');

    vi.stubEnv('NO_COLOR', '');
    expect(automatic.colored).toBe(true);
    expect(automatic.yellow('中')).toBe('\x1b[33m中\x1b[0m');
    expect(createTerminalPainter(false).yellow('中')).toBe('中');

    Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: false });
    expect(automatic.colored).toBe(false);
    expect(automatic.yellow('中')).toBe('中');
  } finally {
    vi.unstubAllEnvs();
    if (descriptor) Object.defineProperty(process.stdout, 'isTTY', descriptor);
    else Reflect.deleteProperty(process.stdout, 'isTTY');
  }
});
