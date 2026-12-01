import { clearScreenDown, cursorTo, emitKeypressEvents, moveCursor, type Key } from 'node:readline';
import { AuthError } from './cli-diagnostics.js';
import {
  createTerminalPainter,
  stringDisplayWidth,
  truncateDisplay,
  truncateMiddle,
} from './terminal-text.js';

export interface ChoiceItem {
  readonly label: string;
  readonly detail?: string;
  readonly search?: string;
}

export interface ChoicePrompt {
  question(label: string, secret?: boolean): Promise<string>;
  choose?(title: string, items: readonly ChoiceItem[]): Promise<number>;
  chooseMany?(title: string, items: readonly ChoiceItem[]): Promise<readonly number[]>;
}

interface ChoiceRow extends ChoiceItem {
  readonly index: number;
}

const empty = '没有匹配的模型。';

function rowsFor(items: readonly ChoiceItem[], query: string): ChoiceRow[] {
  const needle = query.trim().toLowerCase();
  return items.flatMap((item, index) =>
    !needle || `${item.label} ${item.search ?? ''}`.toLowerCase().includes(needle)
      ? [{ ...item, index }]
      : [],
  );
}

function titleFor(title: string, page: number, pages: number, width: number) {
  const counter = pages > 1 ? `  ·  ${page + 1}/${pages} 页` : '';
  const available = width - stringDisplayWidth(counter);
  return available > 0 ? truncateDisplay(title, available) + counter : truncateDisplay(counter.trim(), width);
}

function paintMatch(value: string, query: string, painter: ReturnType<typeof createTerminalPainter>) {
  const needle = query.trim().toLowerCase();
  const at = needle ? value.toLowerCase().indexOf(needle) : -1;
  return at < 0
    ? value
    : value.slice(0, at) +
        painter.gold(value.slice(at, at + needle.length)) +
        value.slice(at + needle.length);
}

function renderRow(
  row: ChoiceRow,
  active: boolean,
  query: string,
  width: number,
  painter: ReturnType<typeof createTerminalPainter>,
  checked?: boolean,
): string {
  const mark = checked === undefined ? '' : checked ? '[x] ' : '[ ] ';
  const prefix = `${active ? '>' : ' '} ${mark}${row.index + 1}. `;
  const available = width - stringDisplayWidth(prefix);
  const detail = row.detail && stringDisplayWidth(row.detail) + 12 < available ? `  ${row.detail}` : '';
  const label = truncateMiddle(row.label, Math.max(0, available - stringDisplayWidth(detail)));
  const text = paintMatch(label, query, painter);
  return (active ? painter.cyan(prefix) + painter.bold(text) : prefix + text) + painter.dim(detail);
}

function cancelled() {
  return new AuthError('已取消设置。', 'USAGE');
}

export async function chooseFromPages(
  prompt: ChoicePrompt,
  print: (line: string) => void,
  title: string,
  items: readonly ChoiceItem[],
): Promise<number> {
  if (!items.length) throw new AuthError('当前没有可选择的模型。');
  if (prompt.choose) return prompt.choose(title, items);
  return (await chooseNumbered(prompt, print, title, items, false))[0]!;
}

export async function chooseManyFromPages(
  prompt: ChoicePrompt,
  print: (line: string) => void,
  title: string,
  items: readonly ChoiceItem[],
): Promise<readonly number[]> {
  if (!items.length) throw new AuthError('当前没有可选择的模型。');
  if (prompt.chooseMany) return prompt.chooseMany(title, items);
  return chooseNumbered(prompt, print, title, items, true);
}

async function chooseNumbered(
  prompt: ChoicePrompt,
  print: (line: string) => void,
  title: string,
  items: readonly ChoiceItem[],
  multiple: boolean,
): Promise<readonly number[]> {
  const pageSize = 8;
  const width = process.stdout.columns ? Math.max(8, process.stdout.columns - 1) : 100;
  const painter = createTerminalPainter(false);
  let page = 0;
  let query = '';
  let rows = rowsFor(items, query);
  for (;;) {
    const pages = Math.max(1, Math.ceil(rows.length / pageSize));
    print(titleFor(title, page, pages, width));
    for (const row of rows.slice(page * pageSize, (page + 1) * pageSize))
      print(renderRow(row, false, query, width, painter));
    if (!rows.length) print(empty);
    const answer = (
      await prompt.question(
        multiple ? '编号（逗号分隔）、n/p 翻页、/搜索、q 取消: ' : '编号、n/p 翻页、/搜索、q 取消: ',
      )
    ).trim();
    if (answer === 'q') throw cancelled();
    if (answer.startsWith('/')) {
      query = answer.slice(1);
      rows = rowsFor(items, query);
      page = 0;
    } else if (answer === 'n') page = Math.min(page + 1, pages - 1);
    else if (answer === 'p') page = Math.max(page - 1, 0);
    else {
      const parts = multiple ? answer.split(',').map((part) => part.trim()) : [answer];
      const indexes = parts.map((part) => (/^\d+$/.test(part) ? Number(part) - 1 : -1));
      if (
        indexes.every((index) =>
          multiple ? index >= 0 && index < items.length : rows.some((row) => row.index === index),
        )
      )
        return [...new Set(indexes)];
      print('请选择列表中的编号。');
    }
  }
}

export function chooseInTerminal(
  input: NodeJS.ReadStream,
  output: NodeJS.WriteStream,
  title: string,
  items: readonly ChoiceItem[],
  multiple = false,
): Promise<readonly number[]> {
  const checked = new Set<number>();
  const painter = createTerminalPainter(Boolean(output.isTTY) && !process.env.NO_COLOR);
  const wasRaw = Boolean(input.isRaw);
  const wasFlowing = input.readableFlowing === true;
  let query = '';
  let search = false;
  let digits = '';
  let feedback = '';
  let active = 0;
  let drawn = 0;
  let rows = rowsFor(items, query);
  const pageSize = () => Math.max(1, Math.min(12, (output.rows || 24) - 5));
  const render = () => {
    if (drawn) moveCursor(output, 0, -(drawn - 1));
    cursorTo(output, 0);
    clearScreenDown(output);
    const size = pageSize();
    const page = Math.floor(active / size);
    const width = Math.max(1, (output.columns || 80) - 1);
    const heading = titleFor(title, page, Math.ceil(rows.length / size), width);
    const visible = rows.slice(page * size, (page + 1) * size);
    const multiHint = `空格 勾选  Enter 添加(${checked.size})  ↑↓ 移动  PgUp/PgDn 翻页  / 搜索  Esc 取消`;
    const hint =
      feedback ||
      (search
        ? `搜索 / ${query}${multiple ? '  ·  Enter 应用' : ''}`
        : digits
          ? `编号 ${digits}${multiple ? '  ·  空格 勾选' : ''}`
          : multiple
            ? multiHint
            : query
              ? `筛选 / ${query}  ·  Esc 清除`
              : '↑↓ 移动  PgUp/PgDn 翻页  / 搜索  Enter 确认  Esc 取消');
    const lines = [
      painter.bold(heading),
      ...visible.map((row, index) =>
        renderRow(
          row,
          page * size + index === active,
          query,
          width,
          painter,
          multiple ? checked.has(row.index) : undefined,
        ),
      ),
      ...(!visible.length ? [truncateDisplay(empty, width)] : []),
      painter.dim(truncateDisplay(hint, width)),
    ];
    output.write(lines.join('\r\n'));
    drawn = lines.length;
  };

  return new Promise<readonly number[]>((resolve, reject) => {
    const filter = () => {
      rows = rowsFor(items, query);
      active = 0;
    };
    const finish = (indexes?: readonly number[]) => {
      input.off('keypress', onKey);
      input.off('end', onEnd);
      output.off('resize', render);
      input.setRawMode(wasRaw);
      if (!wasFlowing) input.pause();
      if (drawn) moveCursor(output, 0, -(drawn - 1));
      cursorTo(output, 0);
      clearScreenDown(output);
      if (indexes) {
        const width = Math.max(1, (output.columns || 80) - 1);
        const selection =
          indexes.length === 1 ? items[indexes[0]!]!.label : `已选择 ${indexes.length} 个模型`;
        output.write(truncateMiddle(`> ${selection}`, width) + '\n');
        resolve(indexes);
      } else reject(cancelled());
    };
    const onEnd = () => finish();
    const currentRow = () => (digits ? rows.find((item) => item.index + 1 === Number(digits)) : rows[active]);
    const onKey = (text: string | undefined, key: Key = {}) => {
      if (key.ctrl && (key.name === 'c' || key.name === 'd')) return finish();
      feedback = '';
      if (key.name === 'escape') {
        if (!search && !query && !digits) return finish();
        search = false;
        query = '';
        digits = '';
        filter();
      } else if (key.name === 'return' || key.name === 'enter') {
        if (multiple) {
          if (search) search = false;
          else if (checked.size) return finish([...checked]);
          else feedback = '先按空格勾选要添加的模型。';
        } else {
          const row = currentRow();
          digits = '';
          if (row) return finish([row.index]);
        }
      } else if (
        key.name === 'up' ||
        key.name === 'down' ||
        key.name === 'pageup' ||
        key.name === 'pagedown'
      ) {
        const step = key.name === 'up' || key.name === 'down' ? 1 : pageSize();
        const direction = key.name === 'up' || key.name === 'pageup' ? -1 : 1;
        active = Math.max(0, Math.min(rows.length - 1, active + direction * step));
        if (multiple) search = false;
        digits = '';
      } else if (key.name === 'backspace') {
        if (search) {
          query = Array.from(query).slice(0, -1).join('');
          filter();
        } else digits = digits.slice(0, -1);
      } else if (text && !key.ctrl && !key.meta && !/[\x00-\x1f\x7f-\x9f]/.test(text)) {
        if (search) {
          query = (query + text).slice(0, 200);
          filter();
        } else if (multiple && text === ' ') {
          const row = currentRow();
          digits = '';
          if (row) {
            active = rows.indexOf(row);
            if (checked.has(row.index)) checked.delete(row.index);
            else checked.add(row.index);
          }
        } else if (text === '/') {
          search = true;
          digits = '';
        } else if (/^\d$/.test(text)) digits = (digits + text).slice(0, 9);
      } else return;
      render();
    };

    emitKeypressEvents(input);
    input.setRawMode(true);
    input.on('keypress', onKey);
    input.once('end', onEnd);
    output.on('resize', render);
    input.resume();
    render();
  });
}
