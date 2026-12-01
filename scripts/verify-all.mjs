import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceChecks = [
  ['boundaries', ['scripts/check-project-boundaries.mjs']],
  ['build', ['scripts/build.mjs']],
  ['typecheck', ['scripts/typecheck.mjs']],
  ['lint', ['scripts/lint.mjs']],
];
const checks = new Map([
  ...workspaceChecks,
  ['test', ['node_modules/vitest/vitest.mjs', 'run']],
  ['native-smoke', ['scripts/native-sqlite-smoke.cjs']],
]);
const profiles = new Map([
  ['--all', [...checks.keys()].map((name) => [name])],
  ['--workspace', workspaceChecks.map(([name]) => [name])],
  ['--clean-install', [['build'], ['typecheck'], ['boundaries'], ['test', 'tests/host-cli.test.ts']]],
]);

const [selection = '--all', ...args] = process.argv.slice(2);
const singleCheck = checks.has(selection);
const steps = singleCheck ? [[selection, ...args]] : profiles.get(selection);
if (!steps || (!singleCheck && args.length)) {
  console.error('Usage: verify-all.mjs [--all | --workspace | --clean-install | <check> [arguments...]]');
  process.exit(2);
}

const { SATURN_RELEASE_BUILD_MANIFEST: releaseManifest, ...env } = process.env;
for (const [name, ...extraArgs] of steps) {
  if (!singleCheck) console.log(`\n== ${name} ==`);
  const result = spawnSync(process.execPath, [...checks.get(name), ...extraArgs], {
    cwd: root,
    env: name === 'build' && releaseManifest ? process.env : env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
