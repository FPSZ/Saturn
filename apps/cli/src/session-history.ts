import { MAX_SESSION_HISTORY_PAGE_SIZE } from '@saturn-universe/protocol';
import type { SessionHistoryMessage, SessionHistoryPage } from '@saturn-universe/protocol';
import { CliError } from './cli-diagnostics.js';
import { sendHostCommand } from './host-command.js';

interface HistoryCursor {
  readonly through: SessionHistoryPage['through'];
  readonly before: string | null | undefined;
}

interface HistoryRoute {
  readonly sessionId: string;
  readonly agentSessionId?: string;
}

interface HistoryOutput {
  onPage(messages: readonly SessionHistoryMessage[]): void;
  onMessage(message: SessionHistoryMessage, text: string): void;
  onError(error: unknown): void;
}

export function messageEntryKey(messageId: string): string {
  return `message:${messageId}`;
}

export function historyEntryKey(message: SessionHistoryMessage): string {
  if (message.role === 'thinking') return `thinking:${message.id}`;
  if (message.toolCallId) return `tool:${message.runId}:${message.toolCallId}`;
  return messageEntryKey(message.id);
}

export function createSessionHistoryLoader(workdir: string, route: HistoryRoute, output: HistoryOutput) {
  const controller = new AbortController();
  const { signal } = controller;
  // An undefined boundary starts at the snapshot head. A null boundary marks a completed history.
  let cursor: HistoryCursor | undefined;
  let pending: Promise<void> | undefined;

  async function completeMessage(message: SessionHistoryMessage): Promise<string> {
    let text = message.text;
    let offset = message.nextOffset;
    while (offset !== undefined) {
      signal.throwIfAborted();
      const chunk = await sendHostCommand(
        workdir,
        { type: 'session.history.message', ...route, position: message.position, offset },
        { signal },
      );
      if (
        chunk.id !== message.id ||
        chunk.runId !== message.runId ||
        chunk.role !== message.role ||
        !chunk.text.length
      )
        throw new CliError('INVALID_REPLY');
      text += chunk.text;
      offset = chunk.nextOffset;
    }
    return text;
  }

  async function readPage(): Promise<void> {
    try {
      const page = await sendHostCommand(
        workdir,
        {
          type: 'session.history',
          ...route,
          limit: MAX_SESSION_HISTORY_PAGE_SIZE,
          ...(cursor ? { through: cursor.through } : {}),
          ...(cursor?.before ? { before: cursor.before } : {}),
        },
        { signal },
      );
      if (signal.aborted) return;
      cursor ??= { through: page.through, before: undefined };
      output.onPage(page.messages);
      for (const message of page.messages) {
        if (message.nextOffset === undefined) continue;
        const text = await completeMessage(message);
        if (signal.aborted) return;
        output.onMessage(message, text);
      }
      if (!signal.aborted) cursor = { through: cursor.through, before: page.nextBefore ?? null };
    } catch (error) {
      if (!signal.aborted) output.onError(error);
    }
  }

  return {
    load(): Promise<void> {
      if (signal.aborted || cursor?.before === null) return Promise.resolve();
      pending ??= readPage().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    close: () => controller.abort(),
  };
}
