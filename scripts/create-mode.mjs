#!/usr/bin/env node
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  strict: true,
  options: {
    output: { type: 'string', short: 'o' },
    force: { type: 'boolean', short: 'f' },
  },
});

const name = positionals[0];
if (!name || !/^[a-z][a-z0-9-]{1,63}$/.test(name)) {
  console.error('Usage: node scripts/create-mode.mjs <mode-name> [--output DIR] [--force]');
  process.exit(2);
}

const target = path.resolve(values.output ?? path.join('modes', name));
const { version: sdkVersion } = JSON.parse(
  await readFile(new URL('../packages/plugin-sdk/package.json', import.meta.url), 'utf8'),
);
const files = {
  'mode.toml': `[bundle]
schema_version = 1
name = "${name}"
version = "0.1.0"
min_saturn_version = "${sdkVersion}"
description = "A Saturn workflow for ${name}"

[modes."${name}@1"]
display_name = "${name} Mode"
description = "A Saturn workflow for ${name}"

[modes."${name}@1".prompts]
instructions_file = "prompts/instructions.md"

[modes."${name}@1".tools]
builtin_agent_tools = false
workspace_tools = false
permission_mode = "strict"

[modes."${name}@1".plugins."${name}"]
enabled = true
entry = "./plugin/index.mjs"
allowed_tools = ["${name}_status"]
read_only_tools = ["${name}_status"]

[modes."${name}@1".sandbox]
backend = "host"
scope = "none"
fallback_policy = "fail_closed"
`,
  'prompts/instructions.md': `Describe the evidence, workflow, and completion criteria for this Mode.
`,
  'plugin/index.mjs': `export default {
  id: '${name}',
  version: '0.1.0',
  kind: 'saturn-registrar',
  apiVersion: 1,
  sdkVersion: '${sdkVersion}',
  async setup(api) {
    api.registerTool(
      {
        name: '${name}_status',
        version: '1',
        source: { kind: 'plugin', sourceId: '${name}' },
        description: 'Return the current ${name} Mode status.',
        effects: 'read',
        inputSchema: { type: 'object', additionalProperties: false },
        supportsIdempotencyKey: true,
        supportsReconcile: false,
        concurrency: 'parallel',
        timeoutMs: 1000,
      },
      {
        async invoke() {
          return {
            effect: 'none',
            outcome: {
              status: 'success',
              content: [{ type: 'text', text: '${name} Mode is ready.' }],
            },
          };
        },
      },
      { scope: { kind: 'global' } },
    );
  },
};
`,
  'README.md': `# ${name} Mode

This directory contains one Mode and the Plugin owned by that Mode.

1. Run saturn mode check . from this directory.
2. Run saturn mode install . to install the bundle.
3. Run saturn mode list to verify that Saturn discovers the Mode.
4. In a fresh workspace, run saturn host --mode ${name}@1.
5. In a second terminal in the same workspace, run saturn status --json. Check that the active Mode is ${name}@1 and the ${name} Plugin is active, then run saturn shutdown.

Keep the Plugin binding under [modes."${name}@1".plugins.${name}]. A Plugin becomes available when a Mode binds it and grants its tools.
`,
};

for (const [relative, content] of Object.entries(files)) {
  const filename = path.join(target, relative);
  await mkdir(path.dirname(filename), { recursive: true });
  try {
    await writeFile(filename, content, { encoding: 'utf8', flag: values.force ? 'w' : 'wx' });
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    console.error(`File exists: ${filename}. Use --force to replace it.`);
    process.exit(1);
  }
}
console.log(`Created ${target}`);
console.log(
  `Run saturn mode check "${target}" and saturn mode install "${target}", then saturn --mode ${name}@1.`,
);
