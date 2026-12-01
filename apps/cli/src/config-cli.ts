import { parseArgs } from 'node:util';
import { CliError } from './cli-diagnostics.js';
import { workspaceRoot } from './client.js';
import { sendHostCommand } from './host-command.js';
import { inspectHostModes } from './host-launcher.js';
import { renderConfigCheck, renderConfigInit, renderConfigSummary } from './renderer.js';
import { initUserConfig, inspectUserConfig } from './user-config.js';

export async function runConfigCommand(configArgs: string[]): Promise<void> {
  const json = configArgs.includes('--json');
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: configArgs,
      allowPositionals: true,
      strict: true,
      options: {
        force: { type: 'boolean' },
        workspace: { type: 'string', short: 'C' },
        json: { type: 'boolean' },
      },
    });
  } catch {
    throw new CliError('USAGE');
  }
  const [sub = 'show', ...extra] = parsed.positionals;
  if (extra.length || !['show', 'check', 'init'].includes(sub)) throw new CliError('USAGE');
  if (parsed.values.force && sub !== 'init') throw new CliError('USAGE');
  if (sub === 'init') {
    const result = await initUserConfig(Boolean(parsed.values.force));
    if (json) process.stdout.write(JSON.stringify({ ok: true, result }) + '\n');
    else process.stdout.write(renderConfigInit(result) + '\n');
    return;
  }
  const workdir = await workspaceRoot(
    typeof parsed.values.workspace === 'string' ? parsed.values.workspace : process.cwd(),
  );
  const inspection = await inspectUserConfig(workdir);
  const [status, availableModes] = await Promise.all([
    sendHostCommand(workdir, { type: 'host.status' }, { timeoutMs: 2000 }).catch(() => undefined),
    sub === 'check' ? inspectHostModes(workdir) : undefined,
  ]);
  if (json) {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        result: {
          ...inspection,
          ...(status ? { host: status } : {}),
          ...(availableModes ? { availableModes } : {}),
        },
      }) + '\n',
    );
    return;
  }
  process.stdout.write(
    (sub === 'check'
      ? renderConfigCheck(inspection, status, availableModes)
      : renderConfigSummary(inspection, status)) + '\n',
  );
}
