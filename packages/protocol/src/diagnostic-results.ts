import type { SurfaceQuerySnapshot } from '@saturn-universe/core';
import { z } from 'zod';
import { eventPositionSchema, runResultIdentity } from './wire-shapes.js';
import type { Assert, Equal } from './wire-shapes.js';

const identifier = z.string().min(1);
const identifiers = z.array(identifier).readonly();
const sequence = z.number().int().nonnegative();

const surfaceItem = z.object({
  message: z.object({
    id: identifier,
    agentSessionId: identifier,
    runId: identifier,
    turnId: identifier,
    role: z.enum(['user', 'assistant', 'tool']),
  }),
  sourceEventId: identifier,
  orderSeq: sequence,
  orderPart: sequence,
  active: z.boolean(),
  supersededBy: identifier.optional(),
});
const surfaceGroup = z.object({
  assistantMessageId: identifier,
  callIds: identifiers,
  settledCallIds: identifiers,
  complete: z.boolean(),
});
const surfaceSnapshot = z.object({
  agentSessionId: identifier,
  lastStreamSeq: sequence,
  throughPosition: eventPositionSchema,
  items: z.array(surfaceItem).readonly(),
  groups: z.array(surfaceGroup).readonly(),
});
const contextSnapshot = z.object({
  generation: sequence.positive(),
  throughPosition: eventPositionSchema,
  surfaceSeq: sequence,
  pendingRequestIds: identifiers,
  runState: z.object({ ...runResultIdentity, throughPosition: eventPositionSchema }),
  activeRequest: z
    .object({ id: identifier, assemblyHash: identifier, selectedMessageIds: identifiers })
    .optional(),
});

export type SurfaceQueryResult = Readonly<z.output<typeof surfaceSnapshot>>;
export type ContextQueryResult = Readonly<z.output<typeof contextSnapshot>>;

export type SurfaceQuerySchemaMatchesSnapshot = [
  Assert<Equal<keyof SurfaceQuerySnapshot, keyof SurfaceQueryResult>>,
  Assert<SurfaceQuerySnapshot extends SurfaceQueryResult ? true : false>,
];

export function validSurfaceQueryResult(value: unknown, agentSessionId: string): boolean {
  const result = surfaceSnapshot.safeParse(value);
  if (!result.success || result.data.agentSessionId !== agentSessionId) return false;
  return result.data.items.every(
    (item) => item.message.agentSessionId === agentSessionId && item.orderSeq <= result.data.lastStreamSeq,
  );
}

export function validContextQueryResult(value: unknown, runId: string): boolean {
  const result = contextSnapshot.safeParse(value);
  return (
    result.success &&
    result.data.runState.runId === runId &&
    BigInt(result.data.runState.throughPosition) <= BigInt(result.data.throughPosition)
  );
}
