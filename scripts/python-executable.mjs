import { spawnSync } from 'node:child_process';

export function pythonExecutable(environment = process.env) {
  if (environment.SATURN_PYTHON) return environment.SATURN_PYTHON;
  for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
    const probe = spawnSync(candidate, ['-B', '-c', 'import sys;print(sys.executable)'], {
      env: environment,
      encoding: 'utf8',
      windowsHide: true,
    });
    if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();
  }
  throw new Error('PYTHON_UNAVAILABLE: set SATURN_PYTHON');
}
