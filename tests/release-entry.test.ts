import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it } from 'vitest';

it.each([[], ['--mode', 'default@1'], ['-workspace', '--mode', 'default@1']])(
  'forwards packaged Host arguments to the Host parser %#',
  async (...args) => {
    const root = await mkdtemp(path.resolve('.tmp/release-entry-'));
    const launcher = path.join(root, 'saturn.mjs');
    const host = path.join(root, 'node_modules/@saturn-universe/runtime-host/dist');
    await mkdir(host, { recursive: true });
    await copyFile(new URL('../scripts/release-entry.mjs', import.meta.url), launcher);
    await writeFile(
      path.join(root, 'release.json'),
      JSON.stringify({ os: process.platform, arch: process.arch, abi: process.versions.modules }),
    );
    await writeFile(path.join(host, 'index.js'), 'console.log(JSON.stringify(process.argv.slice(2)));\n');

    const result = spawnSync(process.execPath, [launcher, 'host', ...args], { cwd: root, encoding: 'utf8' });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(args);
  },
);
