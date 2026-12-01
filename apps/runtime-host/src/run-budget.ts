import {
  DEFAULT_SUBAGENT_MAX_MODEL_ATTEMPTS,
  DEFAULT_SUBAGENT_WALL_TIME_MS,
  isLimited,
} from '@saturn-universe/core';
import type { ModeLimitsConfig, RuntimeLimits } from '@saturn-universe/core';
import { z } from 'zod';

const budgetFields = {
  maxModelAttempts: 'max_model_attempts',
  maxToolCalls: 'max_tool_calls',
  maxSteps: 'max_steps',
  maxTotalTokens: 'max_total_tokens',
  subagentMaxModelAttempts: 'subagent_max_model_attempts',
  wallTimeMs: 'wall_time_ms',
  subagentWallTimeMs: 'subagent_wall_time_ms',
} as const satisfies Record<keyof ModeLimitsConfig, string>;

type BudgetField = keyof typeof budgetFields;
type ConfiguredBudgetField = (typeof budgetFields)[BudgetField];
type ConfiguredRunBudget = Partial<Record<ConfiguredBudgetField, number | undefined>>;
type ConfiguredBudgetShape = Record<ConfiguredBudgetField, z.ZodOptional<ReturnType<typeof unlimitedInt>>>;

const budgetKeys = Object.keys(budgetFields) as BudgetField[];

export function unlimitedInt(max?: number) {
  const integer = z.number().int().min(0).safe();
  return z
    .union([max === undefined ? integer : integer.max(max), z.literal('unlimited'), z.null()])
    .transform((value) => (value === 'unlimited' || value === null ? 0 : value));
}

export function configuredRunBudgetShape(maximums?: Required<ModeLimitsConfig>): ConfiguredBudgetShape {
  return Object.fromEntries(
    budgetKeys.map((field) => [budgetFields[field], unlimitedInt(maximums?.[field]).optional()]),
  ) as ConfiguredBudgetShape;
}

export interface ModeBudgetLayers {
  readonly defaults?: ModeLimitsConfig;
  readonly overrides?: ModeLimitsConfig;
}

export function readConfiguredRunBudget(raw: ConfiguredRunBudget | undefined): ModeLimitsConfig {
  const budget: Partial<Record<BudgetField, number>> = {};
  for (const field of budgetKeys) {
    const value = raw?.[budgetFields[field]];
    if (value !== undefined) budget[field] = value;
  }
  return budget;
}

export function resolveRunBudget(
  rawDefaults: ConfiguredRunBudget | undefined,
  modeBudget?: ModeBudgetLayers,
): Pick<RuntimeLimits, keyof ModeLimitsConfig> {
  const budget = {
    ...modeBudget?.defaults,
    ...readConfiguredRunBudget(rawDefaults),
    ...modeBudget?.overrides,
  };
  const { wallTimeMs } = budget;
  return {
    maxModelAttempts: budget.maxModelAttempts ?? 0,
    maxToolCalls: budget.maxToolCalls ?? 0,
    maxSteps: budget.maxSteps ?? 0,
    maxTotalTokens: budget.maxTotalTokens ?? 0,
    subagentMaxModelAttempts: budget.subagentMaxModelAttempts ?? DEFAULT_SUBAGENT_MAX_MODEL_ATTEMPTS,
    ...(isLimited(wallTimeMs) ? { wallTimeMs } : {}),
    subagentWallTimeMs: budget.subagentWallTimeMs ?? DEFAULT_SUBAGENT_WALL_TIME_MS,
  };
}
