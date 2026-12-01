import { constants as fsConstants } from 'node:fs';
import { access, readdir, readFile, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { HostEnvironmentInfo } from '@saturn-universe/context';
import { readonlyCommandAllowlist } from '@saturn-universe/tools';

const commonRuntimes = [
  'python',
  'python3',
  'node',
  'pnpm',
  'npm',
  'docker',
  'wsl',
  'powershell',
  'pwsh',
  'cmd',
  'git',
  'gcc',
  'clang',
  'g++',
  'cargo',
  'go',
  'gdb',
] as const;

const maxTopLevelEntries = 40;
const maxExpandedChildrenPerDir = 15;

function isIgnoredEntry(name: string): boolean {
  return (
    name === '.saturn' ||
    name === '.git' ||
    name === '.env' ||
    name.startsWith('.env.') ||
    name === 'node_modules'
  );
}

async function isExecutableFile(candidate: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    await access(candidate, platform === 'win32' ? fsConstants.F_OK : fsConstants.X_OK);
    const info = await stat(candidate);
    return info.isFile();
  } catch {
    return false;
  }
}

function commandLookup(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, batch: boolean) {
  const rawPath = env.PATH ?? env.Path ?? '';
  const pathDirs = rawPath
    .split(path.delimiter)
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  const suffixes =
    platform === 'win32'
      ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((ext) => ext.trim())
          .filter(Boolean)
      : [''];

  const listings = new Map<string, Promise<Set<string> | undefined>>();
  function namesIn(dir: string) {
    let names = listings.get(dir);
    if (!names) {
      names = readdir(dir).then(
        (entries) => new Set(entries.map((name) => name.toLowerCase())),
        (error: NodeJS.ErrnoException) =>
          error.code === 'ENOENT' || error.code === 'ENOTDIR' ? new Set<string>() : undefined,
      );
      listings.set(dir, names);
    }
    return names;
  }
  return async (command: string): Promise<boolean> => {
    const filenames = (platform === 'win32' && path.extname(command) ? [''] : suffixes).map(
      (ext) => command + ext,
    );
    for (const dir of pathDirs) {
      // Enumerate each Windows PATH directory once per probe. If listing is denied,
      // direct checks can still succeed for a known filename.
      const names = batch && platform === 'win32' ? await namesIn(dir) : undefined;
      for (const filename of filenames) {
        if (names && !names.has(filename.toLowerCase())) continue;
        if (await isExecutableFile(path.join(dir, filename), platform)) return true;
      }
    }
    return false;
  };
}

export function isCommandOnPath(command: string, env = process.env, platform = process.platform) {
  return commandLookup(env, platform, false)(command);
}

export async function collectWorkspaceSnapshot(root: string): Promise<{
  readonly workspaceEntries: readonly string[];
  readonly isGitRepo: boolean;
  readonly gitBranch?: string;
}> {
  let isGitRepo = false;
  let gitBranch: string | undefined;
  try {
    const gitPath = path.join(root, '.git');
    const gitStat = await stat(gitPath);
    isGitRepo = true;
    const headPath = gitStat.isDirectory() ? path.join(gitPath, 'HEAD') : undefined;
    let resolvedHeadPath = headPath;
    if (!resolvedHeadPath && gitStat.isFile()) {
      const gitFile = await readFile(gitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/im.exec(gitFile);
      if (match?.[1]) {
        const gitDir = path.resolve(root, match[1].trim());
        resolvedHeadPath = path.join(gitDir, 'HEAD');
      }
    }
    if (resolvedHeadPath) {
      const head = (await readFile(resolvedHeadPath, 'utf8')).trim();
      if (head.startsWith('ref:')) {
        const ref = head.slice(4).trim();
        gitBranch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
      } else if (head) {
        gitBranch = head.slice(0, 12);
      }
    }
  } catch {
    // Not a git repository or unreadable HEAD
  }

  const workspaceEntries: string[] = [];
  try {
    const dirents = (await readdir(root, { withFileTypes: true }))
      .filter((entry) => !isIgnoredEntry(entry.name))
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, maxTopLevelEntries);

    const topDirs: string[] = [];
    for (const entry of dirents) {
      if (entry.isDirectory()) {
        workspaceEntries.push(`${entry.name}/`);
        topDirs.push(entry.name);
      } else {
        workspaceEntries.push(entry.name);
      }
    }

    if (topDirs.length >= 1 && topDirs.length <= 2) {
      for (const dirName of topDirs) {
        try {
          const children = (await readdir(path.join(root, dirName), { withFileTypes: true }))
            .filter((child) => !isIgnoredEntry(child.name))
            .sort((a, b) => a.name.localeCompare(b.name))
            .slice(0, maxExpandedChildrenPerDir);
          for (const child of children) {
            workspaceEntries.push(`${dirName}/${child.name}${child.isDirectory() ? '/' : ''}`);
          }
        } catch {
          // Ignore unreadable child directory
        }
      }
    }
  } catch {
    // Ignore unreadable workspace root
  }

  return {
    workspaceEntries,
    isGitRepo,
    ...(gitBranch ? { gitBranch } : {}),
  };
}

export async function probeHostEnvironment(root: string): Promise<HostEnvironmentInfo> {
  const allowlist = [...readonlyCommandAllowlist].sort((a, b) => a.localeCompare(b));
  const lookup = commandLookup(process.env, process.platform, true);
  const [readonlyResults, runtimeResults, snapshot] = await Promise.all([
    Promise.all(allowlist.map(async (cmd) => [cmd, await lookup(cmd)] as const)),
    Promise.all(commonRuntimes.map(async (cmd) => [cmd, await lookup(cmd)] as const)),
    collectWorkspaceSnapshot(root),
  ]);

  const availableReadonlyCommands: string[] = [];
  const missingReadonlyCommands: string[] = [];
  for (const [cmd, ok] of readonlyResults) {
    if (ok) availableReadonlyCommands.push(cmd);
    else missingReadonlyCommands.push(cmd);
  }

  const availableRuntimes = runtimeResults.filter(([, ok]) => ok).map(([cmd]) => cmd);

  return {
    platform: process.platform,
    arch: process.arch,
    osRelease: os.release(),
    pathSep: path.sep,
    availableReadonlyCommands,
    missingReadonlyCommands,
    availableRuntimes,
    workspaceRoot: root,
    ...snapshot,
  };
}
