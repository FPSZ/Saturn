import { parseReconciliationToolResult } from '@saturn-universe/protocol';
import type { HostCommandInput } from '@saturn-universe/protocol';
import { CliError } from './cli-diagnostics.js';

export const reconciliationOptions = {
  'tool-call': { type: 'string' },
  'not-applied': { type: 'boolean' },
  completed: { type: 'boolean' },
  'abandon-unknown': { type: 'boolean' },
  evidence: { type: 'string' },
  'result-json': { type: 'string' },
  reason: { type: 'string' },
  'decided-by': { type: 'string' },
} as const;

export function reconciliationUsage(invocation: string): string {
  const prefix = `  ${invocation} --tool-call ID`;
  return [
    `${prefix} --not-applied --evidence REF`,
    `${prefix} --completed --result-json JSON --evidence REF`,
    `${prefix} --abandon-unknown --reason TEXT [--decided-by ID]`,
  ].join('\n');
}

export type ReconciliationRequest = Extract<HostCommandInput, { type: 'tool.reconcile' }>;

type Values = Partial<Record<keyof typeof reconciliationOptions, string | boolean | undefined>>;

export function reconciliationCommand(values: Values): ReconciliationRequest | { readonly error: string } {
  const {
    'tool-call': toolCallId,
    'not-applied': notApplied,
    completed,
    'abandon-unknown': abandonUnknown,
    evidence,
    'result-json': resultJson,
    reason,
    'decided-by': decidedBy,
  } = values;
  if (
    typeof toolCallId !== 'string' ||
    !toolCallId ||
    [notApplied, completed, abandonUnknown].filter(Boolean).length !== 1
  ) {
    return {
      error: 'Provide --tool-call and exactly one of --not-applied, --completed, or --abandon-unknown',
    };
  }
  const target = { type: 'tool.reconcile' as const, toolCallId };
  if (abandonUnknown) {
    if (typeof reason !== 'string' || !reason) return { error: '--abandon-unknown requires --reason' };
    if (evidence !== undefined || resultJson !== undefined)
      return { error: '--abandon-unknown cannot be combined with --evidence or --result-json' };
    const acceptedBy = decidedBy ?? 'cli';
    if (typeof acceptedBy !== 'string' || !acceptedBy) return { error: '--decided-by requires an actor ID' };
    return { ...target, decision: { kind: 'abandon_unknown', acceptedBy, reason } };
  }
  const mode = completed ? '--completed' : '--not-applied';
  if (typeof evidence !== 'string' || !evidence) return { error: `${mode} requires --evidence` };
  if (reason !== undefined || decidedBy !== undefined)
    return { error: `${mode} cannot be combined with --reason or --decided-by` };
  if (!completed) {
    if (resultJson !== undefined) return { error: '--not-applied cannot be combined with --result-json' };
    return { ...target, decision: { kind: 'not_applied', evidenceRef: evidence } };
  }
  if (typeof resultJson !== 'string' || !resultJson) return { error: '--completed requires --result-json' };
  let value: unknown;
  try {
    value = JSON.parse(resultJson);
  } catch {
    return { error: '--result-json requires valid JSON' };
  }
  const result = parseReconciliationToolResult(value);
  if (!result) throw new CliError('INVALID_COMMAND');
  return { ...target, decision: { kind: 'completed', evidenceRef: evidence, result } };
}
