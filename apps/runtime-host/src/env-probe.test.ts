import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { collectWorkspaceSnapshot, isCommandOnPath, probeHostEnvironment } from './env-probe.js';

it('collects workspace entries excluding ignored paths, expands 1-2 dirs, and reads git branch', async () => {
  const root = await mkdtemp(path.resolve('.tmp/env-probe-'));
  await mkdir(path.join(root, '.git', 'refs', 'heads'), { recursive: true });
  await writeFile(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/feat/overhaul\n', 'utf8');
  await mkdir(path.join(root, '.saturn'), { recursive: true });
  await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await writeFile(path.join(root, '.env'), 'SECRET=1\n', 'utf8');
  await writeFile(path.join(root, '.env.local'), 'SECRET=2\n', 'utf8');
  await writeFile(path.join(root, 'README.md'), '# Saturn\n', 'utf8');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'src', 'index.ts'), 'export {};\n', 'utf8');

  const snapshot = await collectWorkspaceSnapshot(root);
  expect(snapshot.isGitRepo).toBe(true);
  expect(snapshot.gitBranch).toBe('feat/overhaul');
  expect(snapshot.workspaceEntries).toEqual(['README.md', 'src/', 'src/index.ts']);
});

it.skipIf(process.platform !== 'win32')(
  'shares PATH listings within each probe and refreshes them on the next one',
  async () => {
    const bin = await mkdtemp(path.resolve('.tmp/env-probe-bin-'));
    await mkdir(path.join(bin, 'node.EXE'));
    await writeFile(path.join(bin, 'git.CmD'), '');
    vi.stubEnv('PATH', [path.join(bin, 'missing'), bin, bin].join(path.delimiter));
    vi.stubEnv('PATHEXT', '.EXE;.CMD');
    try {
      const before = await probeHostEnvironment(bin);
      expect(before.availableRuntimes).toContain('git');
      expect(before.availableRuntimes).not.toContain('node');
      await writeFile(path.join(bin, 'node.cmd'), '');
      expect((await probeHostEnvironment(bin)).availableRuntimes).toContain('node');
    } finally {
      vi.unstubAllEnvs();
    }
  },
);

it('probes node on PATH and populates HostEnvironmentInfo fields', async () => {
  const root = await mkdtemp(path.resolve('.tmp/env-probe-host-'));
  const info = await probeHostEnvironment(root);
  expect(info.platform).toBe(process.platform);
  expect(info.arch).toBe(process.arch);
  expect(info.workspaceRoot).toBe(root);
  expect(info.availableRuntimes).toContain('node');
  expect(Array.isArray(info.availableReadonlyCommands)).toBe(true);
  expect(Array.isArray(info.missingReadonlyCommands)).toBe(true);

  const binDir = path.join(root, 'bin');
  await mkdir(binDir, { recursive: true });
  const fakeCmd = process.platform === 'win32' ? 'mytool.exe' : 'mytool';
  await writeFile(path.join(binDir, fakeCmd), 'stub', { mode: 0o755 });
  expect(
    await isCommandOnPath(
      'mytool',
      { PATH: binDir, ...(process.platform === 'win32' ? { PATHEXT: '.EXE' } : {}) },
      process.platform,
    ),
  ).toBe(true);
  expect(await isCommandOnPath('definitely_missing_cmd_xyz', { PATH: binDir }, process.platform)).toBe(false);
});
