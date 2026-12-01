import type { JsonValue, ToolBinding, ToolObservation } from '@saturn-universe/core';

export const exploreHypothesesToolName = 'explore_hypotheses';

export interface ExploreHypothesisInput {
  readonly id: string;
  readonly summary: string;
  readonly strategy: string;
  readonly verification?: string;
}

interface ExploreHypothesesArgs {
  readonly goal: string;
  readonly hypotheses: readonly ExploreHypothesisInput[];
  readonly isolation?: 'readonly' | 'isolated';
}

export function createExploreHypothesesTool(): ToolBinding {
  return {
    definition: {
      name: exploreHypothesesToolName,
      version: '1',
      description:
        'Request parallel runtime exploration of 2-4 competing diagnostic or implementation hypotheses. Use only when root cause is uncertain, strategies compete, or prior attempts stalled; keep simple tasks linear. End your turn immediately after calling this tool so the runtime can execute the branches and deliver converged results in the next turn.',
      inputSchema: {
        type: 'object',
        properties: {
          goal: { type: 'string', minLength: 1, maxLength: 1000 },
          hypotheses: {
            type: 'array',
            minItems: 2,
            maxItems: 4,
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', pattern: '^[A-Za-z0-9._-]{1,32}$' },
                summary: { type: 'string', minLength: 1, maxLength: 500 },
                strategy: { type: 'string', minLength: 1, maxLength: 2000 },
                verification: { type: 'string', minLength: 1, maxLength: 500 },
              },
              required: ['id', 'summary', 'strategy'],
              additionalProperties: false,
            },
          },
          isolation: { type: 'string', enum: ['readonly', 'isolated'] },
        },
        required: ['goal', 'hypotheses'],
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
        const parsed = input as unknown as ExploreHypothesesArgs;
        const goal = parsed.goal.trim();
        if (!goal) return invalidSearch('goal must not be empty');
        const isolation = parsed.isolation ?? 'readonly';
        const seen = new Set<string>();
        const hypotheses: { [key: string]: JsonValue }[] = [];
        for (const item of parsed.hypotheses) {
          const id = item.id.trim();
          const summary = item.summary.trim();
          const strategy = item.strategy.trim();
          const verification = item.verification?.trim();
          if (!id || !summary || !strategy)
            return invalidSearch('hypothesis id, summary, and strategy must not be empty');
          if (seen.has(id)) return invalidSearch(`duplicate hypothesis id "${id}"`);
          seen.add(id);
          hypotheses.push({
            id,
            summary,
            strategy,
            ...(verification ? { verification } : {}),
          });
        }
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [
              {
                type: 'text',
                text: `Exploration request recorded for ${hypotheses.length} hypotheses (isolation=${isolation}). End your turn now without calling submit_plan; the runtime will execute the exploration branches and provide the converged findings and reflections in the next turn.`,
              },
            ],
            data: {
              kind: exploreHypothesesToolName,
              goal,
              isolation,
              hypotheses,
            },
          },
        };
      },
    },
  };
}

function invalidSearch(message: string): ToolObservation {
  return {
    effect: 'none',
    outcome: {
      status: 'error',
      error: { code: 'INVALID_ARGUMENTS', message, retryable: false },
    },
  };
}
