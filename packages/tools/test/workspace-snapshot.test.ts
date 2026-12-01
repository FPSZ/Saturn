import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { JsonValue, ToolBinding, ToolContext } from '@saturn-universe/core';
import {
  createWorkspaceSnapshotManager,
  createWorkspaceTools,
  defaultMaxBranchCopyBytes,
  isManagedBranchWorkspace,
} from '../src/index.js';

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  await mkdir(path.resolve('.tmp'), { recursive: true });
  const dir = await mkdtemp(path.resolve('.tmp', prefix));
  tempDirs.push(dir);
  return dir;
}

async function runTool(binding: ToolBinding, input: Record<string, JsonValue>, cwd: string) {
  const resources = binding.handler.resolveResources
    ? await binding.handler.resolveResources(input, cwd)
    : [];
  const context = {
    workingDirectory: cwd,
    resources,
    signal: new AbortController().signal,
  } as unknown as ToolContext;
  return binding.handler.invoke(input, context);
}

describe('workspace-snapshot', () => {
  it('validates managed branch paths and supports zero-copy readonly mode', async () => {
    const root = await makeTempDir('snap-ro-');
    const manager = createWorkspaceSnapshotManager();
    const handle = await manager.createBranchWorkspace({
      rootDir: root,
      searchId: 'search_1',
      branchId: 'branch-a',
      mode: 'readonly',
    });
    expect(handle.kind).toBe('shared_readonly');
    expect(handle.workingDirectory).toBe(await realpath(root));
    expect(await manager.mergeBranchWorkspace(handle, root)).toEqual({ mergedFiles: [] });
    await manager.cleanupBranchWorkspace(handle, root);

    expect(isManagedBranchWorkspace(root, path.join(root, '.saturn', 'branches', 's1', 'b1'))).toBe(true);
    expect(isManagedBranchWorkspace(root, path.join(root, '.saturn', 'branches', '..', 'b1'))).toBe(false);
    expect(isManagedBranchWorkspace(root, root)).toBe(false);
    await expect(
      manager.createBranchWorkspace({ rootDir: root, searchId: '../bad', branchId: 'b1', mode: 'isolated' }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENTS' });
  });

  it('creates shallow_copy in non-Git workspace, merges edits/creations/deletions, and cleans up', async () => {
    const root = await makeTempDir('snap-nongit-');
    await writeFile(path.join(root, 'keep.txt'), 'original');
    await writeFile(path.join(root, 'delete-me.txt'), 'bye');
    await mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
    await writeFile(path.join(root, 'node_modules', 'pkg', 'big.js'), 'ignored');

    const manager = createWorkspaceSnapshotManager();
    const handle = await manager.createBranchWorkspace({
      rootDir: root,
      searchId: 's-nongit',
      branchId: 'b1',
      mode: 'isolated',
    });
    expect(handle.kind).toBe('shallow_copy');
    expect(isManagedBranchWorkspace(root, handle.workingDirectory)).toBe(true);
    expect(existsSync(path.join(handle.workingDirectory, 'node_modules'))).toBe(false);

    // Branch workspace tools work inside managed branch dir while blocking escapes
    const tools = new Map(createWorkspaceTools(root).map((b) => [b.definition.name, b]));
    const writeRes = await runTool(
      tools.get('write_file')!,
      { path: 'sub/new.txt', content: 'from-branch' },
      handle.workingDirectory,
    );
    expect(writeRes.outcome.status).toBe('success');
    await writeFile(path.join(handle.workingDirectory, 'keep.txt'), 'updated');
    await rm(path.join(handle.workingDirectory, 'delete-me.txt'));
    await expect(
      runTool(tools.get('read_file')!, { path: '../../../../keep.txt' }, handle.workingDirectory),
    ).rejects.toMatchObject({ code: 'WORKSPACE_PATH_INVALID' });

    // Crash recovery: merge & cleanup must work with a reconstructed handle lacking in-memory baseManifest
    const reconstructed = { kind: handle.kind, workingDirectory: handle.workingDirectory };
    const merged = await manager.mergeBranchWorkspace(reconstructed, root);
    expect(merged.mergedFiles).toEqual(['delete-me.txt', 'keep.txt', 'sub/new.txt']);
    expect(await readFile(path.join(root, 'keep.txt'), 'utf8')).toBe('updated');
    expect(await readFile(path.join(root, 'sub', 'new.txt'), 'utf8')).toBe('from-branch');
    expect(existsSync(path.join(root, 'delete-me.txt'))).toBe(false);

    await manager.cleanupBranchWorkspace(reconstructed, root);
    expect(existsSync(handle.workingDirectory)).toBe(false);
    expect(existsSync(`${handle.workingDirectory}.manifest.json`)).toBe(false);
  });

  it('degrades gracefully to shared_readonly when non-Git workspace exceeds maxCopyBytes', async () => {
    expect(defaultMaxBranchCopyBytes).toBe(50 * 1024 * 1024);
    const root = await makeTempDir('snap-limit-');
    await writeFile(path.join(root, 'large.bin'), 'x'.repeat(2048));

    const manager = createWorkspaceSnapshotManager();
    const handle = await manager.createBranchWorkspace({
      rootDir: root,
      searchId: 's-limit',
      branchId: 'b1',
      mode: 'isolated',
      maxCopyBytes: 1024,
    });
    expect(handle).toMatchObject({
      kind: 'shared_readonly',
      workingDirectory: await realpath(root),
      degradedToReadonly: true,
      degradeReason: 'SIZE_LIMIT_EXCEEDED',
    });
    expect(existsSync(path.join(root, '.saturn', 'branches'))).toBe(false);
  });

  it('uses git_worktree for Git repositories, syncs dirty files, merges back, and removes worktree', async () => {
    const root = await makeTempDir('snap-git-');
    const git = (args: string[]) =>
      spawnSync('git', args, { cwd: root, encoding: 'utf8', shell: false, windowsHide: true });
    expect(git(['init']).status).toBe(0);
    expect(git(['config', 'user.email', 'test@example.com']).status).toBe(0);
    expect(git(['config', 'user.name', 'Test']).status).toBe(0);
    await writeFile(path.join(root, 'tracked.txt'), 'v1');
    expect(git(['add', 'tracked.txt']).status).toBe(0);
    expect(git(['commit', '-m', 'init']).status).toBe(0);

    // Dirty untracked + modified state should also be present in the branch worktree
    await writeFile(path.join(root, 'tracked.txt'), 'v1-dirty');
    await writeFile(path.join(root, 'untracked.txt'), 'dirty-untracked');

    const manager = createWorkspaceSnapshotManager();
    const handle = await manager.createBranchWorkspace({
      rootDir: root,
      searchId: 's-git',
      branchId: 'b1',
      mode: 'isolated',
    });
    expect(handle.kind).toBe('git_worktree');
    expect(await readFile(path.join(handle.workingDirectory, 'tracked.txt'), 'utf8')).toBe('v1-dirty');
    expect(await readFile(path.join(handle.workingDirectory, 'untracked.txt'), 'utf8')).toBe(
      'dirty-untracked',
    );

    await writeFile(path.join(handle.workingDirectory, 'tracked.txt'), 'v2-fixed');
    const merged = await manager.mergeBranchWorkspace(handle, root);
    expect(merged.mergedFiles).toEqual(['tracked.txt']);
    expect(await readFile(path.join(root, 'tracked.txt'), 'utf8')).toBe('v2-fixed');

    await manager.cleanupBranchWorkspace(handle, root);
    expect(existsSync(handle.workingDirectory)).toBe(false);
  });
});
