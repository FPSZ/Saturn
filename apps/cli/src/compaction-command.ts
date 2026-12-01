import { CliError } from './cli-diagnostics.js';

export const compactionOptions = {
  'through-turn': { type: 'string' },
  summary: { type: 'string' },
} as const;

export const compactionOptionUsage = '[--through-turn ID] [--summary TEXT]';

export function compactionArguments(values: {
  readonly 'through-turn'?: string | boolean | undefined;
  readonly summary?: string | boolean | undefined;
}) {
  const { 'through-turn': throughTurnId, summary } = values;
  if (
    (throughTurnId !== undefined && (typeof throughTurnId !== 'string' || !throughTurnId)) ||
    (summary !== undefined && (typeof summary !== 'string' || !summary.trim()))
  )
    throw new CliError('USAGE');
  return {
    ...(throughTurnId === undefined ? {} : { throughTurnId }),
    ...(summary === undefined ? {} : { summary }),
  };
}
