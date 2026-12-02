import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { parseArgs, promisify } from 'node:util';
import { resolveCredentialMap, userConfigPath } from '@saturn-universe/protocol';
import { parseProviderToml } from '@saturn-universe/runtime-host';
import { CliError } from './cli-diagnostics.js';
import { checkModePackages } from './mode-cli.js';

type CheckStatus = 'ok' | 'warning' | 'error';
interface DoctorCheck {
  readonly id: 'node' | 'sqlite' | 'docker' | 'config' | 'modes';
  readonly label: string;
  readonly status: CheckStatus;
  readonly message: string;
  readonly details?: Readonly<Record<string, string | number | boolean | null>>;
}

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);
const minimumNodeVersion = '26.0.0';

function checkNode(): DoctorCheck {
  const version = process.versions.node;
  const supported =
    Number(version.split('.')[0]) >= Number(minimumNodeVersion.split('.')[0]) && !version.includes('-');
  return {
    id: 'node',
    label: 'Node.js',
    status: supported ? 'ok' : 'error',
    message: `${version} (requires >= ${minimumNodeVersion})`,
    details: { version, minimumVersion: minimumNodeVersion },
  };
}

function checkSqlite(): DoctorCheck {
  const check = { id: 'sqlite', label: 'SQLite' } as const;
  try {
    const Database = require('better-sqlite3') as new (filename: string) => { close(): void };
    // The driver loads its native binding when the database is opened.
    new Database(':memory:').close();
    return { ...check, status: 'ok', message: 'better-sqlite3 loaded successfully.' };
  } catch {
    return {
      ...check,
      status: 'error',
      message: 'Could not open an in-memory database with better-sqlite3.',
    };
  }
}

async function dockerAvailable(args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await execFileAsync('docker', args, { env, timeout: 2_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function checkDocker(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const cliAvailable = await dockerAvailable(['--version'], env);
  const daemonAvailable = cliAvailable && (await dockerAvailable(['info'], env));
  return {
    id: 'docker',
    label: 'Docker',
    status: daemonAvailable ? 'ok' : 'warning',
    message: daemonAvailable
      ? 'Docker CLI and daemon are available.'
      : `${cliAvailable ? 'Docker daemon' : 'Docker CLI'} is unavailable. Host-backed Modes can still run.`,
    details: { cliAvailable, daemonAvailable },
  };
}

async function checkUserConfig(workdir: string, env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const check = { id: 'config', label: 'User config and default Provider' } as const;
  let text: string;
  try {
    text = await readFile(userConfigPath(env), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        ...check,
        status: 'warning',
        message: '$SATURN_HOME/config.toml is missing.',
        details: { config: 'missing' },
      };
    }
    return {
      ...check,
      status: 'error',
      message: 'Could not read $SATURN_HOME/config.toml.',
      details: { config: 'unreadable' },
    };
  }

  let catalog: ReturnType<typeof parseProviderToml>;
  try {
    catalog = parseProviderToml(text);
  } catch {
    return {
      ...check,
      status: 'error',
      message: '$SATURN_HOME/config.toml is invalid.',
      details: { config: 'invalid' },
    };
  }
  const profile = catalog.profiles.find(({ name }) => name === catalog.defaultProfile);
  if (profile === undefined) {
    return {
      ...check,
      status: 'warning',
      message: 'Configuration parsed. No default Provider profile is configured.',
      details: { config: 'parsed', profile: null, model: null },
    };
  }

  try {
    const { values, secrets } = await resolveCredentialMap(workdir, env);
    const key = profile.credentialRef.slice('env:'.length);
    const credentialConfigured = Boolean(values.get(key)?.trim());
    const credentialSource = credentialConfigured ? (Object.hasOwn(env, key) ? 'environment' : 'file') : null;
    const sensitiveValues = [
      ...secrets,
      ...catalog.profiles.map(({ credentialRef }) => values.get(credentialRef.slice('env:'.length))),
    ];
    const clean = (value: string) =>
      sensitiveValues.some((secret) => secret?.trim() && value.includes(secret))
        ? '[redacted]'
        : value.replace(/[\x00-\x1f\x7f-\x9f]/g, ' ');
    const profileName = clean(profile.name);
    const model = clean(profile.modelId);
    return {
      ...check,
      status: credentialConfigured ? 'ok' : 'warning',
      message: `Default profile ${profileName}, model ${model}. Credential ${credentialSource ? `available from ${credentialSource}` : 'missing'}.`,
      details: { config: 'parsed', profile: profileName, model, credentialConfigured, credentialSource },
    };
  } catch {
    return {
      ...check,
      status: 'error',
      message: 'Configuration parsed. Could not load Provider credentials.',
      details: { config: 'parsed', credentialConfigured: null },
    };
  }
}

async function checkModes(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  const check = { id: 'modes', label: 'Installed Mode packages' } as const;
  let healthy = 0;
  let warnings = 0;
  let errors = 0;
  try {
    for await (const result of checkModePackages(env)) {
      if (!result.ok) errors++;
      else if (result.check.warnings.length) warnings++;
      else healthy++;
    }
  } catch {
    return { ...check, status: 'error', message: 'Could not read $SATURN_HOME/modes.' };
  }
  const total = healthy + warnings + errors;
  return {
    ...check,
    status: errors > 0 ? 'error' : warnings > 0 ? 'warning' : 'ok',
    message:
      `${total} installed, ${healthy} healthy, ${warnings} with warnings, ${errors} invalid.` +
      (warnings || errors ? ' Run saturn mode check for details.' : ''),
    details: { total, healthy, warnings, errors },
  };
}

export async function runDoctorCommand(
  args: readonly string[],
  workdir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  let json: boolean | undefined;
  try {
    json = parseArgs({ args, options: { json: { type: 'boolean' } } }).values.json;
  } catch {
    throw new CliError('USAGE');
  }

  const [docker, config, modes] = await Promise.all([
    checkDocker(env),
    checkUserConfig(workdir, env),
    checkModes(env),
  ]);
  const checks = [checkNode(), checkSqlite(), docker, config, modes];
  const ok = checks.every(({ status }) => status !== 'error');
  const output = json
    ? JSON.stringify({ ok, checks })
    : checks
        .map(({ status, label, message }) => `[${status.toUpperCase()}] ${label} · ${message}`)
        .join('\n');
  process.stdout.write(output + '\n');
  return ok ? 0 : 1;
}
