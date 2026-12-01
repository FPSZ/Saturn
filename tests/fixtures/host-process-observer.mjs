import { randomUUID } from 'node:crypto';

export function processFailure(code, stage, details = {}) {
  const error = new Error(code);
  error.diagnostic = {
    stage,
    safeErrorCode: code,
    diagnosticId: randomUUID(),
    observedAt: new Date().toISOString(),
    ...details,
  };
  return error;
}

export function observeHost(child, children, timeoutMs = 15000) {
  children.add(child);
  let stderr = '';
  let stdout = '';
  let failure;
  let readyValue;
  let resolveReady;
  let rejectReady;
  const ready = new Promise((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const timer = setTimeout(() => {
    failure = processFailure('HOST_START_TIMEOUT', 'startup', { timeoutMs });
    rejectReady(failure);
    child.kill();
  }, timeoutMs);
  const exited = new Promise((resolve) => {
    child.once('error', (error) => {
      clearTimeout(timer);
      children.delete(child);
      failure = processFailure('HOST_SPAWN_ERROR', 'startup', {
        osCode: ['ENOENT', 'EACCES'].includes(error.code) ? error.code : 'SPAWN_FAILED',
      });
      rejectReady(failure);
      resolve(null);
    });
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      children.delete(child);
      let causeCode;
      for (const line of stderr.split('\n')) {
        try {
          const code = JSON.parse(line).error;
          if (
            [
              'INVALID_CONFIG',
              'CREDENTIAL_UNAVAILABLE',
              'WORKSPACE_OWNED',
              'WORKSPACE_MISMATCH',
              'IPC_PATH_EXISTS',
              'OWNERSHIP_TIMEOUT',
              'STORAGE_UNAVAILABLE',
              'MIGRATION_REQUIRED',
              'HOST_START_FAILED',
            ].includes(code)
          )
            causeCode = code;
        } catch {
          /* Only known structured Host codes are forwarded. */
        }
      }
      failure ??= processFailure('HOST_EARLY_EXIT', readyValue ? 'run' : 'startup', {
        exitCode,
        signal,
        ...(causeCode ? { causeCode } : {}),
      });
      rejectReady(failure);
      resolve(exitCode);
    });
  });
  child.stderr.on('data', (chunk) => {
    stderr += String(chunk);
  });
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
    if (readyValue || !stdout.includes('\n')) return;
    try {
      const value = JSON.parse(stdout.split('\n')[0]);
      if (value.ready !== true) throw new Error();
      readyValue = value;
      clearTimeout(timer);
      resolveReady(value);
    } catch {
      failure = processFailure('HOST_READY_INVALID', 'startup');
      rejectReady(failure);
      child.kill();
    }
  });
  return {
    child,
    ready,
    exited,
    get stderr() {
      return stderr;
    },
    assertRunning() {
      if (failure) throw failure;
    },
  };
}

export async function waitForRun({
  query,
  read = query,
  predicate,
  host,
  limits,
  checkpoint = 'terminal',
  observations = () => [],
  submittedAt = Date.now(),
  settlementGraceMs = 5000,
  pollMs = 20,
}) {
  const startedAt = performance.now();
  let state;
  let deadlineAt = submittedAt + limits.wallTimeMs;
  do {
    host.assertRunning();
    const value = await read();
    if (predicate(value)) return value;
    state = read === query ? value : await query();
    if (state.deadlineAt) deadlineAt = Date.parse(state.deadlineAt);
    const terminal = ['completed', 'failed', 'cancelled'].includes(state.status);
    if (terminal || Date.now() >= deadlineAt + settlementGraceMs) {
      const entries = observations();
      const last = entries.findLast((entry) =>
        ['started', 'headers', 'received', 'abort', 'error'].includes(entry.kind),
      );
      throw processFailure(terminal ? 'CHECKPOINT_NOT_REACHED' : 'SCENARIO_WAIT_EXPIRED', 'observation', {
        checkpoint,
        runId: state.runId ?? state.id,
        runStatus: state.status,
        deadlineAt: new Date(deadlineAt).toISOString(),
        requestPhase: last?.kind ?? 'not_issued',
        elapsedMs: Math.round(performance.now() - startedAt),
        modelTimeoutMs: limits.modelTimeoutMs,
        settlementGraceMs,
      });
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  } while (true);
}
