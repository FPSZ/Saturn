import type { Context } from '@deepseek-ai/cordis';
import type { RunConfig } from '@saturn-universe/core';
import type { ContributionScope } from '../scoped-layers.js';

export function registerToolGuidance(
  ctx: Context,
  id: string,
  priority: number,
  guidance: (visible: ReadonlySet<string>, config: RunConfig) => string,
  scope?: ContributionScope,
): void {
  // Tools can also run in a standalone Host without a context composer.
  const context = ctx.get('saturnContext') as Context['saturnContext'] | undefined;
  if (!context) return;
  const { registry } = ctx.saturnTools;
  const version = '1';
  ctx.effect(() =>
    context.registerProvider(
      {
        id,
        version,
        phase: 'tools',
        priority,
        required: false,
        timeoutMs: 15_000,
        async collect({ config }) {
          const specs = await registry.specs(config);
          const text = guidance(new Set(specs.map(({ canonicalName }) => canonicalName)), config);
          return {
            providerId: id,
            version,
            prompt: text
              ? [{ id, source: id, priority, authority: 'configured_instruction', required: false, text }]
              : [],
            background: [],
            tools: [],
            relevantTurnIds: [],
          };
        },
      },
      scope ? { scope } : {},
    ),
  );
}
