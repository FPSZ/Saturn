import assert from 'node:assert/strict';
import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function listWorkspaceProjects(root) {
  const lifecyclePnpm = process.env.npm_config_user_agent?.startsWith('pnpm/')
    ? process.env.npm_execpath
    : undefined;
  const windowsPnpmShim =
    process.platform === 'win32' && process.env.PNPM_HOME
      ? path.join(process.env.PNPM_HOME, 'pnpm.cmd')
      : undefined;
  const pnpm =
    process.env.SATURN_PNPM ||
    lifecyclePnpm ||
    (windowsPnpmShim && fs.existsSync(windowsPnpmShim) ? windowsPnpmShim : 'pnpm');
  const args = ['--recursive', 'list', '--depth', '-1', '--json'];
  const options = { cwd: root, encoding: 'utf8' };
  if (process.platform === 'win32' && (pnpm === 'pnpm' || /\.(?:cmd|bat)$/i.test(pnpm))) {
    // Windows command shims need cmd.exe. Keep the executable path out of the command text.
    return JSON.parse(
      execSync('"%SATURN_PNPM%" ' + args.join(' '), {
        ...options,
        env: { ...process.env, SATURN_PNPM: pnpm },
      }),
    );
  }
  return JSON.parse(execFileSync(pnpm, args, options));
}

export function readWorkspacePackages(root) {
  root = fs.realpathSync(root);
  assert.ok(fs.existsSync(path.join(root, 'pnpm-workspace.yaml')), `missing pnpm-workspace.yaml in ${root}`);
  const packages = new Map();
  for (const project of listWorkspaceProjects(root)) {
    const dir = fs.realpathSync(project.path);
    const relative = path.relative(root, dir);
    if (relative === '') continue;
    assert.ok(
      !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep),
      `workspace package is outside ${root}: ${dir}`,
    );
    const name = path.basename(dir);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    assert.equal(manifest.name, `@saturn-universe/${name}`, `invalid package name in ${dir}`);
    assert.ok(!packages.has(manifest.name), `duplicate package ${manifest.name}`);
    packages.set(manifest.name, { dir, manifest, name });
  }
  return packages;
}

export function workspacePackageDirectories(root) {
  const base = fs.realpathSync(root);
  return [...readWorkspacePackages(base).values()].map(({ dir }) =>
    path.relative(base, dir).split(path.sep).join('/'),
  );
}

export function declaredDependencies(manifest) {
  return {
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  };
}

export function dependencyOrder(graph) {
  const ordered = new Set();
  const active = new Set();
  function visit(name) {
    if (active.has(name)) assert.fail(`dependency cycle at ${name}: ${[...active, name].join(' -> ')}`);
    if (ordered.has(name)) return;
    active.add(name);
    for (const next of graph.get(name)) visit(next);
    active.delete(name);
    ordered.add(name);
  }
  for (const name of graph.keys()) visit(name);
  return ordered;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(workspacePackageDirectories(process.cwd())));
}
