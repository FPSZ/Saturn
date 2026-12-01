import { describe, expect, it } from 'vitest';
import type { ToolContext } from '@saturn-universe/core';
import { createExploreHypothesesTool, exploreHypothesesToolName, Registry } from '../src/index.js';

const dummyContext = {} as ToolContext;

describe('explore_hypotheses tool', () => {
  it('registers with strict JSON schema and normalizes valid hypotheses', async () => {
    const binding = createExploreHypothesesTool();
    expect(binding.definition.name).toBe(exploreHypothesesToolName);
    const registry = new Registry('planner', ['planner']);
    registry.register(binding.definition, binding.handler);

    expect(
      registry.validateInput(exploreHypothesesToolName, '1', {
        goal: 'Find root cause',
        hypotheses: [{ id: 'h1', summary: 'only one', strategy: 'check a' }],
      }),
    ).toBe(false);

    expect(
      registry.validateInput(exploreHypothesesToolName, '1', {
        goal: 'Find root cause',
        hypotheses: [
          { id: 'h1', summary: 'Approach A', strategy: 'Inspect binary' },
          { id: 'h2', summary: 'Approach B', strategy: 'Inspect config' },
        ],
      }),
    ).toBe(true);

    const res = await binding.handler.invoke(
      {
        goal: '  Resolve failing test  ',
        isolation: 'isolated',
        hypotheses: [
          { id: 'h1', summary: 'Fix parser', strategy: 'Update lexer', verification: 'run vitest' },
          { id: 'h2', summary: 'Fix serializer', strategy: 'Escape quotes' },
        ],
      },
      dummyContext,
    );
    expect(res).toMatchObject({
      effect: 'none',
      outcome: {
        status: 'success',
        content: [
          {
            type: 'text',
            text: expect.stringContaining(
              'Exploration request recorded for 2 hypotheses (isolation=isolated). End your turn now',
            ),
          },
        ],
        data: {
          kind: 'explore_hypotheses',
          goal: 'Resolve failing test',
          isolation: 'isolated',
          hypotheses: [
            { id: 'h1', summary: 'Fix parser', strategy: 'Update lexer', verification: 'run vitest' },
            { id: 'h2', summary: 'Fix serializer', strategy: 'Escape quotes' },
          ],
        },
      },
    });
  });

  it('rejects duplicate hypothesis IDs', async () => {
    const { handler } = createExploreHypothesesTool();
    const res = await handler.invoke(
      {
        goal: 'Compare approaches',
        hypotheses: [
          { id: 'dup', summary: 'One', strategy: 'S1' },
          { id: 'dup', summary: 'Two', strategy: 'S2' },
        ],
      },
      dummyContext,
    );
    expect(res.outcome).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_ARGUMENTS' },
    });
  });
});
