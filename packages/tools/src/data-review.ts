import type { JsonValue, RunId, ToolBinding } from '@saturn-universe/core';

export const dataReviewToolSet = 'data-review';
export const dataReviewToolName = 'review_numeric_data';

const checks = {
  non_negative: (values: readonly number[]) => values.filter((value) => value < 0).length,
  integers: (values: readonly number[]) => values.filter((value) => !Number.isInteger(value)).length,
  unique: (values: readonly number[]) => values.length - new Set(values).size,
};
type Check = keyof typeof checks;
const candidates = {
  non_negative: {
    clamp: (values: readonly number[]) => values.map((value) => Math.max(0, value)),
    remove_negative: (values: readonly number[]) => values.filter((value) => value >= 0),
  },
  integers: {
    round: (values: readonly number[]) => values.map(Math.round),
    truncate: (values: readonly number[]) => values.map(Math.trunc),
  },
  unique: {
    keep_first: (values: readonly number[]) => [...new Set(values)],
    keep_last: (values: readonly number[]) => [...new Set([...values].reverse())].reverse(),
  },
} satisfies Record<Check, Record<string, (values: readonly number[]) => number[]>>;

function isCheck(value: JsonValue): value is Check {
  return typeof value === 'string' && Object.hasOwn(checks, value);
}

export function createDataReviewTool(previousReview?: (runId: RunId) => Promise<boolean>): ToolBinding {
  return {
    definition: {
      name: dataReviewToolName,
      version: '1',
      description:
        'Check a numeric dataset against explicit rules and compare up to two rounds of fixed in-memory transformations. Returns the proposed data and audit trail. No files are written.',
      inputSchema: {
        type: 'object',
        properties: {
          values: { type: 'array', items: { type: 'number' }, maxItems: 2048 },
          rules: {
            type: 'array',
            items: { type: 'string', enum: Object.keys(checks) },
            minItems: 1,
            maxItems: 3,
            uniqueItems: true,
          },
        },
        required: ['values', 'rules'],
        additionalProperties: false,
      },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'serial_per_run',
      timeoutMs: 5000,
    },
    handler: {
      async invoke(input, context) {
        if (await previousReview?.(context.runId))
          return {
            effect: 'none',
            outcome: {
              status: 'error',
              error: {
                code: 'DATA_REVIEW_ALREADY_RECORDED',
                message: 'Use the numeric review already recorded for this Run.',
                retryable: false,
              },
            },
          };
        const values = input && typeof input === 'object' && 'values' in input ? input.values : undefined;
        const rules = input && typeof input === 'object' && 'rules' in input ? input.rules : undefined;
        if (
          !Array.isArray(values) ||
          values.length > 2048 ||
          !values.every((value) => typeof value === 'number' && Number.isFinite(value)) ||
          !Array.isArray(rules) ||
          rules.length < 1 ||
          rules.length > 3 ||
          !rules.every(isCheck) ||
          new Set(rules).size !== rules.length
        ) {
          return {
            effect: 'none',
            outcome: {
              status: 'error',
              error: {
                code: 'INVALID_DATA_REVIEW',
                message: 'Expected finite numbers and one to three different checks.',
                retryable: false,
              },
            },
          };
        }
        const result = review(values, rules, context.signal);
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [{ type: 'text', text: JSON.stringify(result) }],
            data: result,
          },
        };
      },
    },
  };
}

function review(initial: readonly number[], rules: readonly Check[], signal: AbortSignal) {
  const verify = (values: readonly number[]) =>
    rules.map((rule) => ({ rule, failures: checks[rule](values) }));
  let values = initial;
  let findings = verify(values);
  const rounds = [];
  const previous = new Set<Check>();
  for (let index = 0; index < 2; index++) {
    signal.throwIfAborted();
    const evidence = findings.find(({ rule, failures }) => failures > 0 && !previous.has(rule));
    if (!evidence) break;
    previous.add(evidence.rule);
    const reports = Object.entries(candidates[evidence.rule]).map(([operation, transform]) => {
      const proposed = transform(values);
      const verified = verify(proposed);
      return { operation, proposed, verified };
    });
    const acceptable = reports.filter(({ verified }) =>
      verified.every(({ rule, failures }, position) =>
        rule === evidence.rule ? failures < evidence.failures : failures <= findings[position]!.failures,
      ),
    );
    // Prefer retaining data among candidates that avoid regressing another acceptance check.
    acceptable.sort((a, b) => b.proposed.length - a.proposed.length);
    const selected = acceptable[0];
    rounds.push({
      round: index + 1,
      evidence,
      candidates: reports.map(({ operation, verified }) => ({ operation, checks: verified })),
      selected: selected?.operation ?? null,
      todos: (selected?.verified ?? findings).map(({ rule, failures }) => ({
        id: rule,
        content: `Verify ${rule}`,
        status: failures === 0 ? 'completed' : 'pending',
      })),
    });
    if (selected) {
      values = selected.proposed;
      findings = selected.verified;
    }
  }
  signal.throwIfAborted();
  const todos = findings.map(({ rule, failures }) => ({
    id: rule,
    content: `Verify ${rule}`,
    status: failures === 0 ? 'completed' : 'pending',
  }));
  return { kind: dataReviewToolName, values: [...values], checks: findings, rounds, todos };
}
