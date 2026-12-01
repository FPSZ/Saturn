import { RuntimeError } from '@saturn-universe/core';
import type { BranchWorkspaceHandleLike, WorkspaceSnapshotPort } from '@saturn-universe/core';
import { isManagedBranchWorkspace } from '@saturn-universe/tools';
import type { ProcessManager } from '@saturn-universe/tools';

/** Freeze process writers before observing or removing an isolated branch. */
export function withProcessWorkspaceCleanup(
  workspace: WorkspaceSnapshotPort,
  processes: Pick<ProcessManager, 'stopWorkspace'> | undefined,
  reportUnconfirmed: (processId: string) => void,
): WorkspaceSnapshotPort {
  async function stop(handle: BranchWorkspaceHandleLike, root: string) {
    if (
      !processes ||
      handle.kind === 'shared_readonly' ||
      !isManagedBranchWorkspace(root, handle.workingDirectory)
    )
      return;
    const results = await processes.stopWorkspace(handle.workingDirectory, true);
    for (const result of results) if (!result.terminationConfirmed) reportUnconfirmed(result.processId);
    if (results.some(({ status }) => status !== 'exited'))
      throw new RuntimeError(
        'PROCESS_CLEANUP_UNCONFIRMED',
        'Isolated workspace was retained because a process could not be stopped',
      );
  }
  return {
    createBranchWorkspace: (input) => workspace.createBranchWorkspace(input),
    async mergeBranchWorkspace(handle, root) {
      await stop(handle, root);
      return workspace.mergeBranchWorkspace(handle, root);
    },
    async cleanupBranchWorkspace(handle, root) {
      await stop(handle, root);
      await workspace.cleanupBranchWorkspace(handle, root);
    },
  };
}
