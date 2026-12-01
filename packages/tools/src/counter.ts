import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { ToolBinding, ToolObservation } from '@saturn-universe/core';

export function createCounterTool(
  directory: string,
  options: { reconcile?: boolean; holdAfterApply?: boolean } = {},
): ToolBinding {
  const filename = path.join(path.resolve(directory), 'effects.jsonl');
  return {
    definition: {
      name: 'counter',
      version: '1',
      description: 'Append one controlled local counter increment',
      inputSchema: {
        type: 'object',
        properties: { delta: { type: 'integer', minimum: 1, maximum: 100 } },
        required: ['delta'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'non_idempotent_write',
      supportsIdempotencyKey: false,
      supportsReconcile: options.reconcile ?? false,
      concurrency: 'serial_per_run',
      timeoutMs: 10000,
    },
    handler: {
      async invoke(input, context): Promise<ToolObservation> {
        context.signal.throwIfAborted();
        const delta = (input as { delta: number }).delta;
        await mkdir(path.dirname(filename), { recursive: true });
        await appendFile(
          filename,
          JSON.stringify({ executionKey: context.executionKey, delta }) + '\n',
          'utf8',
        );
        if (options.holdAfterApply)
          await new Promise<void>((_, reject) => {
            if (context.signal.aborted) reject(context.signal.reason);
            else
              context.signal.addEventListener('abort', () => reject(context.signal.reason), { once: true });
          });
        return {
          outcome: {
            status: 'success',
            content: [{ type: 'text', text: `Incremented by ${delta}` }],
            data: { delta },
          },
          effect: 'applied',
          evidenceRef: filename,
        };
      },
      ...(options.reconcile
        ? {
            async reconcile(executionKey: string, context: import('@saturn-universe/core').ToolContext) {
              const text = await readFile(filename, 'utf8').catch((error: NodeJS.ErrnoException) => {
                if (error.code === 'ENOENT') return '';
                throw error;
              });
              const record = text
                .split('\n')
                .filter(Boolean)
                .map((line) => JSON.parse(line) as { executionKey: string; delta: number })
                .find((record) => record.executionKey === executionKey);
              if (!record) return { kind: 'not_applied' as const, evidenceRef: filename };
              return {
                kind: 'completed' as const,
                evidenceRef: filename,
                result: {
                  toolCallId: context.executionKey
                    .split(':')
                    .at(-1)! as import('@saturn-universe/core').ToolCallId,
                  outcome: {
                    status: 'success' as const,
                    content: [{ type: 'text' as const, text: `Incremented by ${record.delta}` }],
                    data: { delta: record.delta },
                  },
                  effect: 'applied' as const,
                  evidenceRef: filename,
                },
              };
            },
          }
        : {}),
    },
  };
}
