import { describe, expect, it } from 'vitest';
import type { ToolContext } from '@saturn-universe/core';
import { createTodoWriteTool, Registry, todoWriteToolName } from '../src/index.js';
import type { TodoItem } from '../src/index.js';

const dummyContext = {} as ToolContext;

describe('todo_write tool', () => {
  it('registers with strict JSON schema, expected definition metadata, and normalizes items', async () => {
    const binding = createTodoWriteTool();
    expect(binding.definition).toMatchObject({
      name: todoWriteToolName,
      version: '1',
      effects: 'read',
      concurrency: 'serial_per_run',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      timeoutMs: 10000,
    });

    const registry = new Registry('4', ['4']);
    registry.register(binding.definition, binding.handler, ['4']);

    const validTodos = [
      { id: 't1', content: 'Inspect module', status: 'completed' },
      { id: 't2', content: 'Implement fix', status: 'in_progress' },
      { id: 't3', content: 'Run tests', status: 'pending' },
      { id: 't4', content: 'Old path', status: 'cancelled' },
    ] satisfies TodoItem[];
    expect(registry.validateInput(todoWriteToolName, '1', { todos: validTodos })).toBe(true);
    expect(registry.validateInput(todoWriteToolName, '1', { todos: [] })).toBe(true);
    expect(
      registry.validateInput(todoWriteToolName, '1', {
        todos: [{ id: 't1', content: 'x', status: 'unknown' }],
      }),
    ).toBe(false);
    expect(
      registry.validateInput(todoWriteToolName, '1', {
        todos: [{ id: 't1', content: 'x', status: 'pending', extra: 1 }],
      }),
    ).toBe(false);
    expect(
      registry.validateInput(todoWriteToolName, '1', {
        todos: Array.from({ length: 51 }, (_, i) => ({
          id: `t${i}`,
          content: 'item',
          status: 'pending',
        })),
      }),
    ).toBe(false);

    const updated = await binding.handler.invoke(
      {
        todos: [
          { id: '  step-1  ', content: '  Read config  ', status: 'completed' },
          { id: 'step-2', content: 'Patch handler', status: 'in_progress' },
        ],
      },
      dummyContext,
    );
    expect(updated).toMatchObject({
      effect: 'none',
      outcome: {
        status: 'success',
        data: {
          kind: 'todo_write',
          todos: [
            { id: 'step-1', content: 'Read config', status: 'completed' },
            { id: 'step-2', content: 'Patch handler', status: 'in_progress' },
          ],
        },
      },
    });

    const cleared = await binding.handler.invoke({ todos: [] }, dummyContext);
    expect(cleared).toMatchObject({
      effect: 'none',
      outcome: {
        status: 'success',
        data: { kind: 'todo_write', todos: [] },
      },
    });
  });

  it('rejects empty trimmed id/content and duplicate trimmed ids', async () => {
    const { handler } = createTodoWriteTool();

    const emptyId = await handler.invoke(
      { todos: [{ id: '   ', content: 'Valid', status: 'pending' }] },
      dummyContext,
    );
    expect(emptyId).toEqual({
      effect: 'none',
      outcome: {
        status: 'error',
        error: { code: 'INVALID_ARGUMENTS', message: expect.any(String), retryable: false },
      },
    });

    const emptyContent = await handler.invoke(
      { todos: [{ id: 't1', content: '   ', status: 'pending' }] },
      dummyContext,
    );
    expect(emptyContent).toEqual({
      effect: 'none',
      outcome: {
        status: 'error',
        error: { code: 'INVALID_ARGUMENTS', message: expect.any(String), retryable: false },
      },
    });

    const duplicateTrimmed = await handler.invoke(
      {
        todos: [
          { id: 't1', content: 'First', status: 'pending' },
          { id: ' t1 ', content: 'Second', status: 'in_progress' },
        ],
      },
      dummyContext,
    );
    expect(duplicateTrimmed).toEqual({
      effect: 'none',
      outcome: {
        status: 'error',
        error: {
          code: 'INVALID_ARGUMENTS',
          message: expect.stringContaining('duplicate todo id "t1"'),
          retryable: false,
        },
      },
    });
  });
});
