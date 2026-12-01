import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cliEntry = path.join(root, 'apps', 'cli', 'dist', 'index.js');
const hostEntry = path.join(root, 'apps', 'runtime-host', 'dist', 'index.js');

const helpText = `Usage: node scripts/link-cli.mjs [options]

Install or remove global \`saturn\` shell shims pointing to the built workspace CLI.

Options:
  --bin-dir <dir>  Target directory for shims (overrides SATURN_BIN_DIR and auto-detection)
  --unlink         Remove installed \`saturn\` shims from the target directory
  -h, --help       Show this help message`;

function normalizeDir(dir) {
  const resolved = path.resolve(dir).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function pathEntries() {
  const raw = process.env.PATH ?? process.env.Path ?? '';
  return raw
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);
}

function candidateBinDirs() {
  const candidates = [];
  if (process.env.PNPM_HOME?.trim()) candidates.push(process.env.PNPM_HOME.trim());
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');
    candidates.push(path.join(appData, 'npm'));
    candidates.push(path.join(os.homedir(), '.local', 'bin'));
  } else {
    candidates.push(path.join(os.homedir(), '.local', 'bin'));
    candidates.push('/usr/local/bin');
  }
  return [...new Set(candidates.map((dir) => path.resolve(dir)))];
}

function resolveTargetBinDir(explicit) {
  if (explicit?.trim()) return path.resolve(explicit.trim());
  if (process.env.SATURN_BIN_DIR?.trim()) return path.resolve(process.env.SATURN_BIN_DIR.trim());
  const inPath = new Set(pathEntries().map(normalizeDir));
  const candidates = candidateBinDirs();
  for (const dir of candidates) {
    if (inPath.has(normalizeDir(dir))) return dir;
  }
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.resolve(path.join(appData, 'npm'));
  }
  return path.resolve(path.join(os.homedir(), '.local', 'bin'));
}

function isDirInPath(dir) {
  const target = normalizeDir(dir);
  return pathEntries().some((entry) => normalizeDir(entry) === target);
}

function main() {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === '--' ? rawArgs.slice(1) : rawArgs;
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      'bin-dir': { type: 'string' },
      unlink: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });

  if (values.help) {
    console.log(helpText);
    return;
  }

  const binDir = resolveTargetBinDir(values['bin-dir']);

  if (values.unlink) {
    const removed = [];
    for (const name of ['saturn.cmd', 'saturn.ps1', 'saturn']) {
      const target = path.join(binDir, name);
      if (existsSync(target)) {
        rmSync(target, { force: true });
        removed.push(target);
      }
    }
    if (removed.length === 0) {
      console.log(`No saturn shims found in ${binDir}`);
    } else {
      for (const file of removed) console.log(`Removed ${file}`);
    }
    return;
  }

  if (!existsSync(cliEntry) || !existsSync(hostEntry)) {
    console.error('Built artifacts are missing. Run `pnpm build` (or `node scripts/build.mjs`) first.');
    process.exitCode = 1;
    return;
  }

  mkdirSync(binDir, { recursive: true });
  const installed = [];

  if (process.platform === 'win32') {
    const cmdPath = path.join(binDir, 'saturn.cmd');
    const ps1Path = path.join(binDir, 'saturn.ps1');
    const shPath = path.join(binDir, 'saturn');
    const posixCli = cliEntry.replace(/\\/g, '/');
    writeFileSync(cmdPath, `@echo off\r\nnode "${cliEntry}" %*\r\n`, 'utf8');
    writeFileSync(ps1Path, `& node "${cliEntry}" @args\r\nexit $LASTEXITCODE\r\n`, 'utf8');
    writeFileSync(shPath, `#!/usr/bin/env sh\nexec node "${posixCli}" "$@"\n`, 'utf8');
    installed.push(cmdPath, ps1Path, shPath);
  } else {
    const shPath = path.join(binDir, 'saturn');
    writeFileSync(shPath, `#!/usr/bin/env sh\nexec node "${cliEntry}" "$@"\n`, 'utf8');
    chmodSync(shPath, 0o755);
    installed.push(shPath);
  }

  for (const file of installed) console.log(`Installed ${file}`);
  if (isDirInPath(binDir)) {
    console.log(`Directory ${binDir} is already in PATH. Run \`saturn\` from any directory.`);
  } else {
    console.log(`Note: ${binDir} is not in PATH. Add it to PATH to run \`saturn\` from any directory.`);
  }
}

main();
