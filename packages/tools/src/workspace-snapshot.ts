import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
} from 'node:fs/promises';
import path from 'node:path';
import { RuntimeError } from '@saturn-universe/core';
import { relativePathWithin } from './path-containment.js';

export const defaultMaxBranchCopyBytes = 50 * 1024 * 1024;

const safeIdPattern = /^[A-Za-z0-9._-]{1,64}$/;
const skippedDirs = new Set([
  '.saturn',
  '.git',
  'node_modules',
  '.pnpm-store',
  '.tmp',
  'dist',
  'target',
  '__pycache__',
  '.venv',
  'venv',
]);

export type BranchWorkspaceMode = 'readonly' | 'isolated';
export type BranchWorkspaceKind = 'shared_readonly' | 'git_worktree' | 'shallow_copy';

export interface BranchWorkspaceHandle {
  readonly searchId?: string;
  readonly branchId?: string;
  readonly kind: BranchWorkspaceKind;
  readonly workingDirectory: string;
  readonly baseManifest?: Readonly<Record<string, string>>;
  readonly degradedToReadonly?: boolean;
  readonly degradeReason?: string;
}

export interface CreateBranchWorkspaceInput {
  readonly rootDir: string;
  readonly searchId: string;
  readonly branchId: string;
  readonly mode: BranchWorkspaceMode;
  readonly maxCopyBytes?: number;
}

export interface WorkspaceSnapshotManager {
  createBranchWorkspace(input: CreateBranchWorkspaceInput): Promise<BranchWorkspaceHandle>;
  mergeBranchWorkspace(
    handle: BranchWorkspaceHandle,
    rootDir: string,
  ): Promise<{ readonly mergedFiles: readonly string[] }>;
  cleanupBranchWorkspace(handle: BranchWorkspaceHandle, rootDir: string): Promise<void>;
}

function validateId(label: string, value: string): void {
  if (!safeIdPattern.test(value) || value === '.' || value === '..') {
    throw new RuntimeError('INVALID_ARGUMENTS', `Invalid ${label}: "${value}"`);
  }
}

export function isManagedBranchWorkspace(rootDir: string, candidateDir: string): boolean {
  const relative = relativePathWithin(rootDir, candidateDir);
  if (!relative) return false;
  const parts = relative.split(path.sep);
  if (parts.length !== 4) return false;
  const [saturn, branches, searchId, branchId] = parts as [string, string, string, string];
  if (saturn.toLowerCase() !== '.saturn' || branches.toLowerCase() !== 'branches') return false;
  return (
    safeIdPattern.test(searchId) &&
    searchId !== '.' &&
    searchId !== '..' &&
    safeIdPattern.test(branchId) &&
    branchId !== '.' &&
    branchId !== '..'
  );
}

export function createWorkspaceSnapshotManager(): WorkspaceSnapshotManager {
  return {
    async createBranchWorkspace({ rootDir, searchId, branchId, mode, maxCopyBytes }) {
      validateId('searchId', searchId);
      validateId('branchId', branchId);
      const canonicalRoot = await realpath(rootDir);
      if (mode === 'readonly') {
        return {
          searchId,
          branchId,
          kind: 'shared_readonly',
          workingDirectory: canonicalRoot,
        };
      }

      const branchDir = path.join(canonicalRoot, '.saturn', 'branches', searchId, branchId);
      if (!isManagedBranchWorkspace(canonicalRoot, branchDir)) {
        throw new RuntimeError('WORKSPACE_PATH_INVALID', 'Invalid branch workspace path');
      }

      const manifestPath = `${branchDir}.manifest.json`;
      await unlink(manifestPath).catch(() => {});

      const isGit = await isGitRepoRoot(canonicalRoot);
      if (isGit) {
        const hasCommit = await hasGitHead(canonicalRoot);
        if (hasCommit) {
          await removeWorktreeQuietly(canonicalRoot, branchDir);
          await mkdir(path.dirname(branchDir), { recursive: true });
          const added = await runGit(['worktree', 'add', '--detach', branchDir, 'HEAD'], canonicalRoot);
          if (added.code === 0) {
            await syncDirtyGitFiles(canonicalRoot, branchDir);
            const canonicalBranch = await realpath(branchDir);
            const baseManifest = await collectManifest(canonicalBranch);
            await writeManifestFile(`${canonicalBranch}.manifest.json`, baseManifest);
            return {
              searchId,
              branchId,
              kind: 'git_worktree',
              workingDirectory: canonicalBranch,
              baseManifest,
            };
          }
          await rm(branchDir, { recursive: true, force: true });
        }
      }

      const limit = maxCopyBytes ?? defaultMaxBranchCopyBytes;
      const scan = await scanWorkspaceFiles(canonicalRoot, limit);
      if (scan.exceeded) {
        return {
          searchId,
          branchId,
          kind: 'shared_readonly',
          workingDirectory: canonicalRoot,
          degradedToReadonly: true,
          degradeReason: 'SIZE_LIMIT_EXCEEDED',
        };
      }

      await rm(branchDir, { recursive: true, force: true });
      await mkdir(branchDir, { recursive: true });
      const baseManifest: Record<string, string> = {};
      for (const file of scan.files) {
        const src = path.join(canonicalRoot, file.relPath);
        const dest = path.join(branchDir, file.relPath);
        await mkdir(path.dirname(dest), { recursive: true });
        await copyFile(src, dest);
        baseManifest[toPosix(file.relPath)] = await sha256File(dest);
      }

      const canonicalBranch = await realpath(branchDir);
      await writeManifestFile(`${canonicalBranch}.manifest.json`, baseManifest);
      return {
        searchId,
        branchId,
        kind: 'shallow_copy',
        workingDirectory: canonicalBranch,
        baseManifest,
      };
    },

    async mergeBranchWorkspace(handle, rootDir) {
      if (handle.kind === 'shared_readonly') {
        return { mergedFiles: [] };
      }
      const canonicalRoot = await realpath(rootDir);
      if (!isManagedBranchWorkspace(canonicalRoot, handle.workingDirectory)) {
        throw new RuntimeError('WORKSPACE_PATH_INVALID', 'Branch directory is not managed by this workspace');
      }
      const canonicalBranch = await realpath(handle.workingDirectory);
      const baseManifest =
        handle.baseManifest ?? (await readManifestFile(`${canonicalBranch}.manifest.json`));
      if (!baseManifest) {
        return { mergedFiles: [] };
      }

      const currentManifest = await collectManifest(canonicalBranch);
      const mergedFiles: string[] = [];

      for (const [relPosix, digest] of Object.entries(currentManifest)) {
        if (baseManifest[relPosix] === digest) continue;
        const src = path.join(canonicalBranch, ...relPosix.split('/'));
        const dest = path.join(canonicalRoot, ...relPosix.split('/'));
        if (!isInsideRoot(canonicalRoot, dest)) continue;
        await atomicCopyFile(src, dest);
        mergedFiles.push(relPosix);
      }

      for (const relPosix of Object.keys(baseManifest)) {
        if (Object.hasOwn(currentManifest, relPosix)) continue;
        const target = path.join(canonicalRoot, ...relPosix.split('/'));
        if (!isInsideRoot(canonicalRoot, target)) continue;
        try {
          await unlink(target);
          mergedFiles.push(relPosix);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }

      mergedFiles.sort();
      return { mergedFiles };
    },

    async cleanupBranchWorkspace(handle, rootDir) {
      if (handle.kind === 'shared_readonly') return;
      const canonicalRoot = await realpath(rootDir);
      if (!isManagedBranchWorkspace(canonicalRoot, handle.workingDirectory)) {
        throw new RuntimeError('WORKSPACE_PATH_INVALID', 'Branch directory is not managed by this workspace');
      }
      const resolvedBranch = path.resolve(handle.workingDirectory);
      await unlink(`${resolvedBranch}.manifest.json`).catch(() => {});
      if (handle.kind === 'git_worktree') {
        await removeWorktreeQuietly(canonicalRoot, resolvedBranch);
      } else {
        await rm(resolvedBranch, { recursive: true, force: true });
      }
      const searchParent = path.dirname(resolvedBranch);
      try {
        await rm(searchParent, { recursive: false });
      } catch {
        // Ignore non-empty or missing parent search directory
      }
    },
  };
}

function toPosix(relPath: string): string {
  return relPath.split(path.sep).join('/');
}

function isInsideRoot(root: string, target: string): boolean {
  const rel = relativePathWithin(root, target);
  return Boolean(rel && rel.split(path.sep).every((part) => !/^(\.saturn|\.git|\.env)$/i.test(part)));
}

async function writeManifestFile(
  manifestPath: string,
  manifest: Readonly<Record<string, string>>,
): Promise<void> {
  await mkdir(path.dirname(manifestPath), { recursive: true });
  const temporary = `${manifestPath}.${randomUUID()}.tmp`;
  const handle = await open(temporary, 'wx', 0o644);
  try {
    try {
      await handle.writeFile(JSON.stringify(manifest), 'utf8');
    } finally {
      await handle.close();
    }
    await rename(temporary, manifestPath);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function readManifestFile(manifestPath: string): Promise<Record<string, string> | undefined> {
  try {
    const raw = await readFile(manifestPath, 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, string>;
  } catch {
    return undefined;
  }
}

async function sha256File(filePath: string): Promise<string> {
  const buf = await readFile(filePath);
  return createHash('sha256').update(buf).digest('hex');
}

async function atomicCopyFile(src: string, dest: string): Promise<void> {
  await mkdir(path.dirname(dest), { recursive: true });
  const content = await readFile(src);
  const srcStat = await lstat(src);
  const temporary = path.join(path.dirname(dest), `.saturn-merge-${randomUUID()}`);
  const handle = await open(temporary, 'wx', srcStat.mode & 0o777);
  try {
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    await rename(temporary, dest);
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

async function scanWorkspaceFiles(
  rootDir: string,
  maxBytes: number,
): Promise<{ exceeded: boolean; files: { relPath: string; size: number }[] }> {
  const files: { relPath: string; size: number }[] = [];
  let totalBytes = 0;

  async function walk(currentDir: string): Promise<boolean> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (skippedDirs.has(entry.name) || /^\.env$/i.test(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        if (await walk(fullPath)) return true;
      } else if (info.isFile()) {
        totalBytes += info.size;
        if (totalBytes > maxBytes) return true;
        files.push({ relPath: path.relative(rootDir, fullPath), size: info.size });
      }
    }
    return false;
  }

  const exceeded = await walk(rootDir);
  return { exceeded, files };
}

async function collectManifest(dir: string): Promise<Record<string, string>> {
  const manifest: Record<string, string> = {};
  async function walk(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (skippedDirs.has(entry.name) || /^\.env$/i.test(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      const info = await lstat(fullPath);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) {
        await walk(fullPath);
      } else if (info.isFile()) {
        const rel = toPosix(path.relative(dir, fullPath));
        manifest[rel] = await sha256File(fullPath);
      }
    }
  }
  await walk(dir);
  return manifest;
}

async function runGit(args: string[], cwd: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.on('error', () => resolve({ code: null, stdout: '' }));
    child.once('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8') }));
  });
}

async function isGitRepoRoot(rootDir: string): Promise<boolean> {
  const inside = await runGit(['rev-parse', '--is-inside-work-tree'], rootDir);
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') return false;
  const top = await runGit(['rev-parse', '--show-toplevel'], rootDir);
  if (top.code !== 0) return false;
  try {
    const realTop = await realpath(top.stdout.trim());
    const realRoot = await realpath(rootDir);
    return process.platform === 'win32'
      ? realTop.toLowerCase() === realRoot.toLowerCase()
      : realTop === realRoot;
  } catch {
    return false;
  }
}

async function hasGitHead(rootDir: string): Promise<boolean> {
  const head = await runGit(['rev-parse', '--verify', 'HEAD'], rootDir);
  return head.code === 0;
}

async function syncDirtyGitFiles(rootDir: string, branchDir: string): Promise<void> {
  const status = await runGit(['status', '--porcelain=v1', '-z', '-uall'], rootDir);
  if (status.code !== 0 || !status.stdout) return;
  const tokens = status.stdout.split('\0').filter(Boolean);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    const xy = token.slice(0, 2);
    const filePath = token.slice(3);
    if (xy.includes('R') || xy.includes('C')) {
      const oldPath = tokens[++i];
      if (oldPath && isInsideRoot(rootDir, path.join(rootDir, oldPath))) {
        await unlink(path.join(branchDir, oldPath)).catch(() => {});
      }
    }
    const src = path.join(rootDir, filePath);
    const dest = path.join(branchDir, filePath);
    if (!isInsideRoot(rootDir, src)) continue;
    if (xy.includes('D')) {
      await unlink(dest).catch(() => {});
      continue;
    }
    try {
      const info = await lstat(src);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(src, dest);
    } catch {
      // Skip transient or unreadable dirty path
    }
  }
}

async function removeWorktreeQuietly(rootDir: string, branchDir: string): Promise<void> {
  await runGit(['worktree', 'remove', '--force', branchDir], rootDir);
  await rm(branchDir, { recursive: true, force: true });
  await runGit(['worktree', 'prune'], rootDir);
}
