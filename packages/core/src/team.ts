import type { PlannerConfig, RunConfig, TeamConfig, TeamHintConfig } from './contracts.js';
import { RuntimeError } from './diagnostics.js';

export interface TeamMemberActionResult {
  readonly status: 'accepted' | 'ended' | 'inactive' | 'invalid_target' | 'forbidden';
  readonly message: string;
}

export const teamRootId = 'main';
export const plannerMemberId = 'planner';
export const defaultTeamConcurrency = 4;
export const maxTeamDepth = 2;
export const maxTeamMembers = 16;
export const maxAsyncTeamMembers = 256;
export const teamModeSelectorPattern =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:@[A-Za-z0-9][A-Za-z0-9._-]{0,63})?$/;
export const teamMemberIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const teamNotifyMessagePrefix = 'notify:';
export const defaultCoordinatorPollIntervalMs = 600_000;

export function teamConcurrency(team: TeamConfig): number {
  return team.concurrency ?? defaultTeamConcurrency;
}

export function isTeamNotifyMessageId(messageId: string): boolean {
  return messageId.startsWith(teamNotifyMessagePrefix);
}

export function isAsyncCoordinatorConfig(
  config: Pick<RunConfig, 'modeRef' | 'teamAsyncCoordinator'>,
): boolean {
  if (config.teamAsyncCoordinator !== undefined) return config.teamAsyncCoordinator;
  return config.modeRef === 'ctf@1' || config.modeRef.startsWith('ctf@');
}

/** Resolve the total concurrent non-root worker limit consistently across scheduler and projection. */
export function resolveEffectiveTeamConcurrency(
  requested: number | undefined,
  config?: Pick<RunConfig, 'teamDefaultConcurrency' | 'teamMaxConcurrency'>,
): number {
  const concurrency = requested ?? config?.teamDefaultConcurrency ?? defaultTeamConcurrency;
  return Math.max(1, Math.min(concurrency, config?.teamMaxConcurrency ?? concurrency));
}

export function maxRunTeamWorkers(
  config: Pick<RunConfig, 'modeRef' | 'teamAsyncCoordinator' | 'teamHint'>,
): number {
  if (config.teamHint?.maxMembers !== undefined) return config.teamHint.maxMembers;
  return isAsyncCoordinatorConfig(config) ? maxAsyncTeamMembers : maxTeamMembers - 1;
}

export function coordinatorPollIntervalMs(config: Pick<RunConfig, 'coordinatorPollIntervalMs'>): number {
  return config.coordinatorPollIntervalMs ?? defaultCoordinatorPollIntervalMs;
}

export function validateWorkSubpath(raw: string): string {
  if (typeof raw !== 'string') invalid('workSubpath must be a string');
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || /[\0\r\n]/.test(trimmed)) {
    invalid('workSubpath must be a non-empty relative path');
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[a-zA-Z]:/.test(trimmed)) {
    invalid(`workSubpath must be relative to the workspace root: "${raw}"`);
  }
  const normalized = trimmed.replaceAll('\\', '/').replace(/\/+$/, '');
  if (!normalized || normalized === '.') {
    invalid(`workSubpath cannot point to the workspace root: "${raw}"`);
  }
  const segments = normalized.split('/');
  if (
    segments.some(
      (part) =>
        !part ||
        part === '.' ||
        part === '..' ||
        part.toLowerCase() === '.saturn' ||
        /^\.env(?:\..*)?$/i.test(part),
    )
  ) {
    invalid(`workSubpath contains forbidden or traversal segment: "${raw}"`);
  }
  return segments.join('/');
}

export function validateTeamConfig(
  value: unknown,
  options?: { readonly rootId?: string; readonly maxDepth?: number },
): asserts value is TeamConfig {
  if (!isRecord(value) || !Array.isArray(value.members)) invalid('team members must be an array');
  if (value.members.length + 1 > maxTeamMembers) invalid(`team exceeds ${maxTeamMembers} members`);
  const concurrency = value.concurrency;
  if (
    concurrency !== undefined &&
    (typeof concurrency !== 'number' ||
      !Number.isSafeInteger(concurrency) ||
      concurrency < 1 ||
      concurrency > maxTeamMembers)
  )
    invalid(`team concurrency must be between 1 and ${maxTeamMembers}`);
  if (
    value.rootId !== undefined &&
    (typeof value.rootId !== 'string' || !teamMemberIdPattern.test(value.rootId))
  ) {
    invalid('invalid team rootId');
  }

  const effectiveRoot = options?.rootId ?? (typeof value.rootId === 'string' ? value.rootId : teamRootId);
  const effectiveMaxDepth = options?.maxDepth ?? (effectiveRoot === teamRootId ? maxTeamDepth : 1);

  const parents = new Map<string, string>();
  for (const member of value.members as unknown[]) {
    if (
      !isRecord(member) ||
      typeof member.id !== 'string' ||
      !teamMemberIdPattern.test(member.id) ||
      typeof member.parent !== 'string' ||
      typeof member.task !== 'string' ||
      !member.task.trim()
    )
      invalid('each team member requires an id, parent and nonempty task');
    if (
      member.sandboxProfile !== undefined &&
      member.sandboxProfile !== 'default' &&
      member.sandboxProfile !== 'readonly' &&
      member.sandboxProfile !== 'build'
    )
      invalid(`invalid sandboxProfile for team member ${member.id}`);
    if (
      member.modeRef !== undefined &&
      (typeof member.modeRef !== 'string' || !teamModeSelectorPattern.test(member.modeRef))
    )
      invalid(`invalid modeRef for team member ${member.id}`);
    if (member.workSubpath !== undefined) {
      validateWorkSubpath(member.workSubpath as string);
    }
    if (member.id === teamRootId || member.id === effectiveRoot || parents.has(member.id))
      invalid(`duplicate team member ${member.id}`);
    parents.set(member.id, member.parent);
  }

  for (const [id, parent] of parents) {
    let ancestor = parent;
    let depth = 1;
    while (ancestor !== effectiveRoot) {
      const next = parents.get(ancestor);
      if (next === undefined) invalid(`unknown parent ${ancestor} for team member ${id}`);
      if (++depth > effectiveMaxDepth)
        invalid(`team member ${id} exceeds depth ${effectiveMaxDepth} or has a cycle`);
      ancestor = next;
    }
  }
}

export function validatePlannerConfig(value: unknown): asserts value is PlannerConfig {
  if (!isRecord(value)) invalid('planner config must be an object');
  if (value.mode !== 'auto' && value.mode !== 'force_team')
    invalid('planner mode must be auto or force_team');
  if (
    value.maxMembers !== undefined &&
    (typeof value.maxMembers !== 'number' ||
      !Number.isSafeInteger(value.maxMembers) ||
      value.maxMembers < 1 ||
      value.maxMembers > maxTeamMembers - 1)
  )
    invalid(`planner maxMembers must be between 1 and ${maxTeamMembers - 1}`);
  if (
    value.concurrency !== undefined &&
    (typeof value.concurrency !== 'number' ||
      !Number.isSafeInteger(value.concurrency) ||
      value.concurrency < 1 ||
      value.concurrency > maxTeamMembers)
  )
    invalid(`planner concurrency must be between 1 and ${maxTeamMembers}`);
}

export function validateTeamHintConfig(value: unknown): asserts value is TeamHintConfig {
  if (!isRecord(value)) invalid('teamHint config must be an object');
  if (value.force !== undefined && typeof value.force !== 'boolean')
    invalid('teamHint force must be a boolean');
  if (
    value.maxMembers !== undefined &&
    (typeof value.maxMembers !== 'number' ||
      !Number.isSafeInteger(value.maxMembers) ||
      value.maxMembers < 1 ||
      value.maxMembers > maxTeamMembers - 1)
  )
    invalid(`teamHint maxMembers must be between 1 and ${maxTeamMembers - 1}`);
  if (
    value.concurrency !== undefined &&
    (typeof value.concurrency !== 'number' ||
      !Number.isSafeInteger(value.concurrency) ||
      value.concurrency < 1 ||
      value.concurrency > maxTeamMembers)
  )
    invalid(`teamHint concurrency must be between 1 and ${maxTeamMembers}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function invalid(message: string): never {
  throw new RuntimeError('INVALID_TEAM_CONFIG', message);
}
