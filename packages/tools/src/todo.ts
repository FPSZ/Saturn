import { isTodoStatus, todoStatuses } from '@saturn-universe/core';
import type { JsonValue, TodoItem, ToolBinding, ToolObservation } from '@saturn-universe/core';

export const todoWriteToolName = 'todo_write';

interface TodoWriteArgs {
  readonly todos: readonly TodoItem[];
}

export function createTodoWriteTool(): ToolBinding {
  return {
    definition: {
      name: todoWriteToolName,
      version: '1',
      description: `Replace the task checklist for multi-step or complex tasks. Keep each item concise with a unique id and accurate status (${todoStatuses.join(', ')}). Never mark a core user objective as cancelled unless explicitly cancelled by the user or proven blocked by an external error. Skip todo lists on simple, single-step tasks.`,
      inputSchema: {
        type: 'object',
        properties: {
          todos: {
            type: 'array',
            maxItems: 50,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', minLength: 1, maxLength: 64 },
                content: { type: 'string', minLength: 1, maxLength: 500 },
                status: {
                  type: 'string',
                  enum: [...todoStatuses],
                },
              },
              required: ['id', 'content', 'status'],
              additionalProperties: false,
            },
          },
        },
        required: ['todos'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'serial_per_run',
      timeoutMs: 10000,
    },
    handler: {
      async invoke(input): Promise<ToolObservation> {
        const parsed = input as unknown as TodoWriteArgs;
        if (!parsed || !Array.isArray(parsed.todos)) {
          return invalidTodos('todos must be an array');
        }
        if (parsed.todos.length > 50) {
          return invalidTodos('todos must contain at most 50 items');
        }
        const seen = new Set<string>();
        const normalizedTodos: { [key: string]: JsonValue }[] = [];
        for (const item of parsed.todos) {
          if (!item || typeof item !== 'object') {
            return invalidTodos('each todo item must be an object');
          }
          if (typeof item.id !== 'string' || typeof item.content !== 'string') {
            return invalidTodos('todo id and content must be strings');
          }
          const id = item.id.trim();
          const content = item.content.trim();
          if (!id || !content) {
            return invalidTodos('todo id and content must not be empty');
          }
          if (id.length > 64 || content.length > 500) {
            return invalidTodos('todo id or content exceeds maximum length');
          }
          if (!isTodoStatus(item.status)) {
            return invalidTodos(`invalid todo status "${String(item.status)}"`);
          }
          if (seen.has(id)) {
            return invalidTodos(`duplicate todo id "${id}"`);
          }
          seen.add(id);
          normalizedTodos.push({ id, content, status: item.status });
        }
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [
              {
                type: 'text',
                text:
                  normalizedTodos.length === 0
                    ? 'Todo list cleared (0 items).'
                    : `Todo list updated (${normalizedTodos.length} item(s)).`,
              },
            ],
            data: {
              kind: todoWriteToolName,
              todos: normalizedTodos,
            },
          },
        };
      },
    },
  };
}

function invalidTodos(message: string): ToolObservation {
  return {
    effect: 'none',
    outcome: {
      status: 'error',
      error: { code: 'INVALID_ARGUMENTS', message, retryable: false },
    },
  };
}
