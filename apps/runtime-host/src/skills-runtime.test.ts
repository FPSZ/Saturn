import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ToolContext } from '@saturn-universe/core';
import { readFileWindow } from '@saturn-universe/tools';
import { expect, it, vi } from 'vitest';
import { resolveActiveMode } from './modes.js';
import { createNativeSkillTool, createSkillRegistryService } from './skills-runtime.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

vi.mock('@saturn-universe/tools', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@saturn-universe/tools')>();
  return { ...actual, readFileWindow: vi.fn(actual.readFileWindow) };
});

it('reads skill resource byte pages without loading the complete file', async () => {
  const root = await mkdtemp(path.resolve('.tmp/skill-resource-pages-'));
  try {
    const skillDir = path.join(root, '.saturn', 'skills', 'fixture');
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: fixture\ndescription: Fixture\n---\nRead.');
    const resource = path.join(skillDir, 'note.txt');
    await writeFile(resource, '🧪aéZ');
    await mkdir(path.join(skillDir, 'folder'));
    const { activeMode } = resolveActiveMode(undefined);
    const registry = await createSkillRegistryService(root, activeMode, undefined, {
      env: { SATURN_HOME: path.join(root, 'home') },
    });
    const { handler } = createNativeSkillTool(registry);
    const read = async (offset: number, maxBytes: number, file = 'note.txt') =>
      (
        await handler.invoke(
          { action: 'read_resource', skill: 'fixture', path: file, offset, max_bytes: maxBytes },
          {} as ToolContext,
        )
      ).outcome;

    vi.mocked(readFile).mockClear();
    for (const [offset, limit, content, bytesRead, truncated] of [
      [0, 1, '🧪', 4, true],
      [4, 2, 'a', 1, true],
      [5, 2, 'é', 2, true],
      [7, 2, 'Z', 1, false],
      [8, 2, '', 0, false],
      [100, 2, '', 0, false],
    ] as const) {
      expect(await read(offset, limit)).toMatchObject({
        status: 'success',
        data: { offset, totalBytes: 8, bytesRead, truncated, content },
      });
    }
    expect(await read(0, 1, 'folder')).toMatchObject({
      status: 'error',
      error: { code: 'INVALID_PATH' },
    });
    expect(readFile).not.toHaveBeenCalled();
    expect(vi.mocked(readFileWindow).mock.calls.map(([, offset, length]) => [offset, length])).toEqual([
      [0, 4],
      [4, 4],
      [5, 3],
      [7, 1],
      [8, 0],
      [100, 0],
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
