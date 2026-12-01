import { RuntimeError } from '@saturn-universe/core';

interface Hunk {
  readonly anchor: string | undefined;
  readonly before: string[];
  readonly after: string[];
  eof: boolean;
}

export interface FilePatch {
  readonly path: string;
  readonly operation: 'add' | 'update';
  readonly added: string[];
  readonly hunks: Hunk[];
}

const invalid = (message: string) => new RuntimeError('INVALID_PATCH', message);

export function parseTextPatch(input: string): FilePatch[] {
  if (Buffer.byteLength(input) > 256 * 1024) throw invalid('Patch exceeds 256 KiB');
  const lines = input.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n');
  if (lines.shift() !== '*** Begin Patch' || lines.pop() !== '*** End Patch')
    throw invalid('Start with *** Begin Patch and end with *** End Patch');
  const files: FilePatch[] = [];
  let current: FilePatch | undefined;
  let hunk: Hunk | undefined;
  for (const line of lines) {
    const header = /^\*\*\* (Add|Update) File: (.+)$/.exec(line);
    if (header) {
      current = { path: header[2]!, operation: header[1] === 'Add' ? 'add' : 'update', added: [], hunks: [] };
      files.push(current);
      hunk = undefined;
      continue;
    }
    if (!current) throw invalid('Expected a file header');
    if (current.operation === 'add' && line.startsWith('+')) {
      current.added.push(line.slice(1));
      continue;
    }
    if (current.operation === 'update') {
      if (line === '@@' || line.startsWith('@@ ')) {
        hunk = { anchor: line.slice(3) || undefined, before: [], after: [], eof: false };
        current.hunks.push(hunk);
        continue;
      }
      if (hunk && !hunk.eof && line === '*** End of File') {
        hunk.eof = true;
        continue;
      }
      const prefix = line[0];
      if (hunk && !hunk.eof && (prefix === ' ' || prefix === '-' || prefix === '+')) {
        if (prefix !== '+') hunk.before.push(line.slice(1));
        if (prefix !== '-') hunk.after.push(line.slice(1));
        continue;
      }
    }
    throw invalid('Use @@ to start an update hunk and prefix its lines with space, + or -');
  }
  if (!files.length || files.length > 32) throw invalid('Patch must contain 1 to 32 files');
  if (
    files.some(
      (file) =>
        file.operation === 'update' && (!file.hunks.length || file.hunks.some((item) => !item.before.length)),
    )
  )
    throw invalid('Include at least one original context line in every update hunk');
  return files;
}

export function applyTextPatch(patch: FilePatch, original: string): string {
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const finalNewline = original.endsWith('\n');
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  let lines = original
    .slice(bom.length)
    .replace(/\r?\n$/, '')
    .split(/\r?\n/);
  let cursor = 0;
  for (const [index, hunk] of patch.hunks.entries()) {
    const start = hunk.anchor === undefined ? cursor : lines.indexOf(hunk.anchor, cursor);
    if (start < 0 || (hunk.anchor !== undefined && lines.indexOf(hunk.anchor, start + 1) >= 0))
      throw new RuntimeError('PATCH_CONTEXT_MISMATCH', 'Hunk anchor must match exactly once');
    let match = -1;
    const limit = lines.length - hunk.before.length;
    for (let row = hunk.eof ? limit : start; row >= start && row <= limit; row++) {
      if (!hunk.before.every((line, offset) => lines[row + offset] === line)) continue;
      if (match >= 0)
        throw new RuntimeError(
          'PATCH_AMBIGUOUS',
          'Hunk ' + (index + 1) + ' matches multiple locations in ' + patch.path,
        );
      match = row;
    }
    if (match < 0)
      throw new RuntimeError(
        'PATCH_CONTEXT_MISMATCH',
        'Hunk ' + (index + 1) + ' did not match in ' + patch.path,
      );
    lines = lines.slice(0, match).concat(hunk.after, lines.slice(match + hunk.before.length));
    cursor = match + hunk.after.length;
  }
  return bom + (lines.length ? lines.join(eol) + (finalNewline ? eol : '') : '');
}
