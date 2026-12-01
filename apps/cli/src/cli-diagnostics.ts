import { randomUUID } from 'node:crypto';

export interface CliDiagnostic {
  readonly code: string;
  readonly diagnosticId: string;
  readonly retryable?: boolean;
}

export class CliError extends Error implements CliDiagnostic {
  constructor(
    readonly code: string,
    readonly diagnosticId: string = randomUUID(),
    readonly retryable = false,
  ) {
    super(code);
  }
}

export class UsageError extends CliError {
  constructor(readonly detail: string) {
    super('USAGE');
  }
}

export class AuthError extends CliError {
  constructor(
    readonly detail: string,
    code = 'INVALID_CONFIG',
  ) {
    super(code);
  }
}

export function safeCode(value: string): string {
  return /^[a-zA-Z][a-zA-Z0-9_]{0,79}$/.test(value) ? value : 'RUN_FAILED';
}

export function formatDiagnosticReference(error: CliDiagnostic): string {
  return `${safeCode(error.code)} diagnosticId=${error.diagnosticId}`;
}

export function isHostConnectionError(code: string): boolean {
  return ['HOST_UNAVAILABLE', 'HOST_DISCONNECTED', 'HOST_TIMEOUT', 'HOST_CLOSING'].includes(code);
}

export function exitCode(code: string): number {
  if (['INVALID_COMMAND', 'INVALID_CURSOR', 'INVALID_REPLY', 'INVALID_TEAM_CONFIG', 'USAGE'].includes(code))
    return 2;
  if (code.startsWith('HOST_') || code === 'WORKSPACE_UNAVAILABLE' || code === 'WORKSPACE_OWNED') return 3;
  return 1;
}
