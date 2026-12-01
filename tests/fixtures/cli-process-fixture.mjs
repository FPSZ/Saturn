import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
const execute = promisify(execFile);

export function fixtureEntrypoint(role, environment) {
  if (environment.SATURN_TEST_RELEASE) {
    const launcher = path.resolve(environment.SATURN_TEST_RELEASE, 'saturn.mjs');
    return role === 'host' ? [launcher, 'host'] : [launcher];
  }
  return [
    path.resolve(
      import.meta.dirname,
      '../..',
      role === 'cli' ? 'apps/cli/dist/index.js' : 'apps/runtime-host/dist/index.js',
    ),
  ];
}

export async function invokeCli(root, args, env, json = true, cwd) {
  let value;
  try {
    value = {
      ...(await execute(
        process.execPath,
        [...fixtureEntrypoint('cli', env), '--workspace', root, ...args, ...(json ? ['--json'] : [])],
        { cwd, env, windowsHide: true, timeout: 360000, maxBuffer: 16 * 1024 * 1024 },
      )),
      exitCode: 0,
    };
  } catch (error) {
    if (typeof error.code !== 'number') throw new Error('CLI_PROCESS_FAILED');
    value = { stdout: error.stdout, stderr: error.stderr, exitCode: error.code };
  }
  return { ...value, frames: json ? value.stdout.trim().split('\n').filter(Boolean).map(JSON.parse) : [] };
}

export async function invokeCliReply(root, args, env) {
  const { frames, exitCode } = await invokeCli(root, args, env);
  if (frames.length !== 1) throw new Error(`Expected one CLI reply for ${args[0]} (exit ${exitCode})`);
  return frames[0];
}

export function followCli(root, args, env) {
  const child = spawn(
    process.execPath,
    [...fixtureEntrypoint('cli', env), '--workspace', root, ...args, '--json'],
    {
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const frames = [];
  let buffer = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    buffer += String(chunk);
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      frames.push(JSON.parse(buffer.slice(0, end)));
      buffer = buffer.slice(end + 1);
    }
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  const exited = new Promise((resolve, reject) => {
    child.once('error', () => reject(new Error('CLI_SPAWN_FAILED')));
    child.once('close', (exitCode) => resolve({ exitCode, frames, stderr }));
  });
  return { child, frames, exited };
}
