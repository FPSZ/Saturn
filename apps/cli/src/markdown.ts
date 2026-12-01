import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import {
  paintSgr,
  stringDisplayWidth,
  stripAnsi,
  wrapDisplayRanges,
  wrapTextByWidth,
} from './terminal-text.js';

interface Node {
  type: string;
  value?: string;
  alt?: string | null | undefined;
  lang?: string | null | undefined;
  checked?: boolean | null | undefined;
  start?: number | null | undefined;
  ordered?: boolean | null | undefined;
  children?: readonly Node[];
}

type Span = { text: string; style: string };
type Line = Span[];
const syntax = { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] };
const clean = (text: string) => stripAnsi(text).replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

function inline(node: Node, style = ''): Line {
  switch (node.type) {
    case 'strong':
    case 'emphasis':
    case 'delete':
    case 'link':
    case 'linkReference': {
      const code = { strong: '1', emphasis: '3', delete: '9', link: '4;36', linkReference: '4;36' }[
        node.type
      ];
      return node.children?.flatMap((child) => inline(child, style ? style + ';' + code : code)) ?? [];
    }
    case 'inlineCode':
      return [{ text: node.value ?? '', style: '33' }];
    case 'break':
      return [{ text: '\n', style }];
    case 'image':
    case 'imageReference':
      return [{ text: node.alt ?? '', style: '2' }];
    default:
      return node.children?.flatMap((child) => inline(child, style)) ?? [{ text: node.value ?? '', style }];
  }
}

const span = (text: string, style = ''): Span => ({ text, style });

function blocks(node: Node, width: number): Line[] {
  switch (node.type) {
    case 'heading':
      return [inline(node, '1;36')];
    case 'paragraph':
      return [inline(node)];
    case 'code':
      return [
        ...(node.lang ? [[span(node.lang, '2;33')]] : []),
        ...(node.value ?? '').split('\n').map((line) => [span(line, '33')]),
      ];
    case 'blockquote':
      return (node.children ?? []).flatMap((child) =>
        blocks(child, width).map((line) => [span('│ ', '36'), ...line]),
      );
    case 'list':
      return (node.children ?? []).flatMap((item, index) => {
        const prefix =
          typeof item.checked === 'boolean'
            ? item.checked
              ? '☑ '
              : '☐ '
            : node.ordered
              ? String((node.start ?? 1) + index) + '. '
              : '• ';
        return (item.children ?? [])
          .flatMap((child) => blocks(child, width))
          .map((line, row) => [span(row === 0 ? prefix : ' '.repeat(prefix.length), '36'), ...line]);
      });
    case 'table': {
      const rows = (node.children ?? []).map((row) =>
        (row.children ?? []).map((cell) =>
          inline(cell)
            .map(({ text }) => clean(text))
            .join('')
            .replace(/\n/g, ' '),
        ),
      );
      const count = Math.max(1, ...rows.map((row) => row.length));
      if (width < count * 5) return rows.map((row, i) => [span(row.join(' │ '), i === 0 ? '1;36' : '')]);
      const available = Math.floor((width - (count - 1) * 3) / count);
      const widths = Array.from({ length: count }, (_, col) =>
        Math.min(available, Math.max(2, ...rows.map((row) => stringDisplayWidth(row[col] ?? '')))),
      );
      return rows.flatMap((row, i) => {
        const cells = widths.map((cellWidth, col) => wrapTextByWidth(row[col] ?? '', cellWidth));
        return Array.from({ length: Math.max(...cells.map((cell) => cell.length)) }, (_, y) => [
          span(
            cells
              .map((cell, col) => {
                const value = cell[y] ?? '';
                return value + ' '.repeat(Math.max(0, widths[col]! - stringDisplayWidth(value)));
              })
              .join(' │ '),
            i === 0 ? '1;36' : '',
          ),
        ]);
      });
    }
    case 'definition':
      return [];
    case 'thematicBreak':
      return [[span('─'.repeat(Math.min(12, width)), '2')]];
    default:
      return [inline(node)];
  }
}

function appendStyledRows(
  line: Line,
  width: number,
  color: boolean,
  rows: string[],
  softWraps?: Set<number>,
): void {
  const spans = line.map(({ text, style }) => ({ text: clean(text), style }));
  const visible = spans.map(({ text }) => text).join('');
  let spanIndex = 0;
  let spanStart = 0;
  for (const { start, end, soft } of wrapDisplayRanges(visible, width)) {
    let row = '';
    for (; spanIndex < spans.length && spanStart < end; spanIndex++) {
      const { text, style } = spans[spanIndex]!;
      const fragment = text.slice(Math.max(0, start - spanStart), end - spanStart);
      if (fragment) row += style ? paintSgr(style, fragment, color) : fragment;
      const spanEnd = spanStart + text.length;
      if (spanEnd > end) break;
      spanStart = spanEnd;
    }
    if (soft) softWraps?.add(rows.length);
    rows.push(row);
  }
}

export function renderMarkdown(
  text: string,
  width: number,
  color: boolean,
  softWraps?: Set<number>,
): string[] {
  const root = fromMarkdown(text, syntax);
  const result: string[] = [];
  for (const child of root.children) {
    const lines = blocks(child, width);
    if (lines.length && result.length) result.push('');
    for (const line of lines) appendStyledRows(line, width, color, result, softWraps);
  }
  return result;
}
