import type { ToolDefinition } from './contracts.js';

const MAX_TOOL_ABORT_GRACE_MS = 5000;

export function toolAbortGraceIssue(
  graceMs: ToolDefinition['abortGraceMs'],
): 'invalid-count' | 'above-limit' | undefined {
  if (graceMs === undefined) return undefined;
  if (!Number.isSafeInteger(graceMs) || graceMs < 0) return 'invalid-count';
  return graceMs > MAX_TOOL_ABORT_GRACE_MS ? 'above-limit' : undefined;
}
