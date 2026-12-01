import type { EventIntent, EventScope, StreamRef } from './contracts.js';

export function streamKey({ kind, id }: StreamRef): string {
  return `${kind}:${id}`;
}

export function streamForScope(scope: EventScope): StreamRef {
  switch (scope.kind) {
    case 'workspace':
      return { kind: scope.kind, id: scope.workspaceId };
    case 'session':
      return { kind: scope.kind, id: scope.sessionId };
    case 'run':
      return { kind: scope.kind, id: scope.runId };
    case 'agent_session':
      return { kind: scope.kind, id: scope.agentSessionId };
  }
}

export function streamsRequiredForScope(scope: EventScope): [stream: StreamRef, runGuard?: StreamRef] {
  const stream = streamForScope(scope);
  return scope.kind === 'agent_session' && scope.runId
    ? [stream, { kind: 'run', id: scope.runId }]
    : [stream];
}

export function streamsRequiredForCommit(
  events: readonly Pick<EventIntent, 'scope'>[],
): ReadonlyMap<string, StreamRef> {
  const streams = new Map<string, StreamRef>();
  for (const { scope } of events) {
    const [stream, runGuard] = streamsRequiredForScope(scope);
    streams.set(streamKey(stream), stream);
    if (runGuard) streams.set(streamKey(runGuard), runGuard);
  }
  return streams;
}
