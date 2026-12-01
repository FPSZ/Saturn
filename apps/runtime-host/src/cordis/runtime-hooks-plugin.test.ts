import { Context } from '@deepseek-ai/cordis';
import { expect, it, vi } from 'vitest';
import type { ToolPermissionRequest } from '@saturn-universe/core';
import { runtimeHooksPlugin } from './runtime-hooks-plugin.js';

it('resolves a softly stopped hook until release and does not let an old disposer stop its replacement', async () => {
  const root = new Context();
  try {
    await root.plugin(runtimeHooksPlugin).await();
    const registry = root.saturnHooks;
    const binding = { id: 'fixture', version: '1' };
    const newer = { ...binding, version: '2' };
    const format = vi.fn(() => 'formatted');
    const stop = registry.register(binding, { formatToolResult: format });
    expect(registry.list()).toEqual([binding]);
    expect(() => registry.register(newer, { formatToolResult: format })).toThrow(/conflicts/);
    stop();
    registry.register(newer, { formatToolResult: format });
    expect(registry.list()).toEqual([newer]);
    expect(registry.resolve(binding).formatToolResult).toBe(format);
    expect(registry.release(binding)).toBe(true);
    expect(registry.release(binding)).toBe(false);
    expect(() => registry.forBindings([binding])).toThrow(
      expect.objectContaining({ code: 'PLUGIN_VERSION_UNAVAILABLE' }),
    );
    registry.register(binding, { formatToolResult: format }, { active: false });
    registry.release(newer);
    registry.release(binding);
    registry.register(binding, { formatToolResult: format });
    stop();
    expect(registry.list()).toEqual([binding]);
  } finally {
    await root.fiber.dispose();
  }
});

it('awaits all async decisions in binding order without widening earlier restrictions', async () => {
  const root = new Context();
  try {
    await root.plugin(runtimeHooksPlugin).await();
    const registry = root.saturnHooks;
    const first = { id: 'a', version: '1' };
    const second = { id: 'b', version: '1' };
    const request = { runId: 'test', resources: ['original'] } as unknown as ToolPermissionRequest;
    const deny = { decision: 'deny', reason: 'blocked' } as const;
    registry.register(second, {
      async evaluateToolPermission(req, permission) {
        expect(req.resources).toEqual(['original']);
        expect(permission.decision).toBe('ask');
        return deny;
      },
    });
    registry.register(first, {
      async evaluateToolPermission(req) {
        Object.assign(req, { resources: [] });
        return { decision: 'allow' };
      },
    });
    expect(registry.list()).toEqual([first, second]);
    const hooks = registry.forBindings(registry.list());
    await expect(
      hooks.evaluateToolPermission!(request, { decision: 'ask', reason: 'default' }),
    ).resolves.toEqual(deny);
    expect(request.resources).toEqual(['original']);
  } finally {
    await root.fiber.dispose();
  }
});
