import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import semver from 'semver';
import { workspacePackageDirectories } from './workspace-packages.mjs';

const [, , version, ...extra] = process.argv;
if (!version || semver.valid(version) !== version || extra.length) {
  console.error('Usage: pnpm version:bump <version>');
  process.exit(2);
}

const root = path.resolve(import.meta.dirname, '..');
const manifests = [
  'package.json',
  ...workspacePackageDirectories(root).map((directory) => path.join(directory, 'package.json')),
  'plugins/saturn-plugin-ctf/package.json',
];

const updates = manifests.map((file) => {
  const filename = path.join(root, file);
  const manifest = JSON.parse(readFileSync(filename, 'utf8'));
  return { filename, content: JSON.stringify({ ...manifest, version }, null, 2) + '\n' };
});
for (const [file, fields] of [
  ['plugins/saturn-plugin-ctf/index.mjs', [/^(  version: )'[^']+'(,)$/gm, /^(  sdkVersion: )'[^']+'(,)$/gm]],
  ['packages/plugin-sdk/src/index.ts', [/^(export const SATURN_PLUGIN_SDK_VERSION = )'[^']+'(;)$/gm]],
  ['apps/cli/src/renderer.ts', [/^(const SATURN_CLI_VERSION = )'[^']+'(;)$/gm]],
]) {
  const filename = path.join(root, file);
  let content = readFileSync(filename, 'utf8');
  for (const field of fields) {
    assert.equal([...content.matchAll(field)].length, 1, `Expected one version field in ${file}`);
    content = content.replace(field, (_, prefix, suffix) => `${prefix}'${version}'${suffix}`);
  }
  updates.push({ filename, content });
}

for (const { filename, content } of updates) writeFileSync(filename, content);
console.log(`Updated ${manifests.length} package manifests and version constants to ${version}`);
