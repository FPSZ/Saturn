import { RuntimeError } from '@saturn-universe/core';
import type { RunState, RuntimeEvent, SearchBranchState, SearchTreeState } from '@saturn-universe/core';
import type { ProjectionState } from './state.js';

type SearchEvent = RuntimeEvent<
  'run.search.started' | 'run.search.branch.created' | 'run.search.branch.evaluated' | 'run.search.converged'
>;

export function reduceSearchEvent(s: ProjectionState, e: SearchEvent, run: RunState | undefined): void {
  const runId = e.scope.runId;
  if (run?.status !== 'running') invalid('search events require a running run');
  const existing = s.searches[runId] ?? [];

  switch (e.type) {
    case 'run.search.started': {
      const p = e.payload;
      if (
        !p.searchId.trim() ||
        !p.goal.trim() ||
        p.maxRollouts < 1 ||
        p.branchFactor < 1 ||
        p.maxDepth < 1 ||
        p.concurrency < 1 ||
        existing.some((item) => item.searchId === p.searchId)
      ) {
        invalid('invalid search start');
      }
      const next: SearchTreeState = {
        searchId: p.searchId,
        runId,
        trigger: p.trigger,
        anchorAgentSessionId: p.anchorAgentSessionId,
        goal: p.goal,
        isolation: p.isolation,
        maxRollouts: p.maxRollouts,
        branchFactor: p.branchFactor,
        maxDepth: p.maxDepth,
        concurrency: p.concurrency,
        status: 'running',
        branches: [],
        mergedReflections: [],
      };
      s.searches[runId] = [...existing, next];
      return;
    }
    case 'run.search.branch.created': {
      const p = e.payload;
      const tree = existing.find((item) => item.searchId === p.searchId);
      if (
        !tree ||
        tree.status !== 'running' ||
        !p.branchId.trim() ||
        p.depth < 1 ||
        tree.branches.some((b) => b.branchId === p.branchId) ||
        (p.parentBranchId !== null && !tree.branches.some((b) => b.branchId === p.parentBranchId))
      ) {
        invalid('invalid search branch creation');
      }
      const branch: SearchBranchState = {
        branchId: p.branchId,
        parentBranchId: p.parentBranchId,
        depth: p.depth,
        mode: p.mode,
        hypothesis: p.hypothesis,
        strategy: p.strategy,
        agentSessionId: p.agentSessionId,
        workspaceKind: p.workspaceKind,
        ...(p.degradedToReadonly !== undefined ? { degradedToReadonly: p.degradedToReadonly } : {}),
        status: 'running',
      };
      s.searches[runId] = existing.map((item) =>
        item === tree ? { ...item, branches: [...item.branches, branch] } : item,
      );
      return;
    }
    case 'run.search.branch.evaluated': {
      const p = e.payload;
      const tree = existing.find((item) => item.searchId === p.searchId);
      const branch = tree?.branches.find((b) => b.branchId === p.branchId);
      if (!tree || tree.status !== 'running' || !branch || branch.status !== 'running') {
        invalid('invalid search branch evaluation');
      }
      const updated: SearchBranchState = {
        ...branch,
        status: p.verdict,
        ...(p.hardScore !== undefined ? { hardScore: p.hardScore } : {}),
        softScore: p.softScore,
        combinedScore: p.combinedScore,
        summary: p.summary,
        ...(p.reflection !== undefined ? { reflection: p.reflection } : {}),
      };
      s.searches[runId] = existing.map((item) =>
        item === tree ? { ...item, branches: item.branches.map((b) => (b === branch ? updated : b)) } : item,
      );
      return;
    }
    case 'run.search.converged': {
      const p = e.payload;
      const tree = existing.find((item) => item.searchId === p.searchId);
      if (!tree || tree.status !== 'running') {
        invalid('invalid search convergence');
      }
      if (p.winnerBranchId !== null && !tree.branches.some((b) => b.branchId === p.winnerBranchId)) {
        invalid('unknown search winner branch');
      }
      s.searches[runId] = existing.map((item) =>
        item === tree
          ? {
              ...item,
              status: p.outcome,
              winnerBranchId: p.winnerBranchId,
              winnerSummary: p.winnerSummary,
              mergedReflections: p.mergedReflections,
              ...(p.mergedFiles !== undefined ? { mergedFiles: p.mergedFiles } : {}),
            }
          : item,
      );
      return;
    }
  }
}

function invalid(message: string): never {
  throw new RuntimeError('INVALID_TRANSITION', message);
}
