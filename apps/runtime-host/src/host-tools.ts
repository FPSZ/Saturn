import type { RunId, ToolBinding } from '@saturn-universe/core';
import { createPluginContext, startRequiredPlugins } from './cordis/host-context.js';
import { createToolPlugins } from './cordis/tools/index.js';
import type { ToolConfiguration } from './cordis/tools/tools-core-plugin.js';

export {
  interactiveToolPolicies,
  isInteractiveToolPolicy,
  legacyInteractiveToolPolicies,
  plannerWorkspaceTools,
} from './cordis/tools/tools-core-plugin.js';

/** Compatibility entry point for callers that need only the Host's tool services. */
export async function openHostTools(
  root: string,
  config: ToolConfiguration,
  trustedConfig: boolean,
  hash: (value: unknown) => string,
  resultReader?: ToolBinding,
  getRunDeadline?: (runId: string) => Promise<number | undefined>,
  onProcessRecordError?: (processId: string, message: string) => void,
  previousDataReview?: (runId: RunId) => Promise<boolean>,
) {
  const plugins = createToolPlugins(root, {
    config,
    trustedConfig,
    hash,
    ...(resultReader ? { resultReader } : {}),
    ...(previousDataReview ? { previousDataReview } : {}),
    processManager: {
      ...(getRunDeadline ? { getRunDeadline } : {}),
      ...(onProcessRecordError ? { onRecordError: onProcessRecordError } : {}),
    },
  });
  const { ctx, dispose } = await startRequiredPlugins(createPluginContext(), plugins);
  const { registry, policy, mcpServers, defaultVersion, plannerVersion, freeze, freezeWorker } =
    ctx.saturnTools;
  return {
    registry,
    policy,
    mcpServers,
    defaultVersion,
    plannerVersion,
    freeze,
    freezeWorker,
    processManager: ctx.saturnProcessManager,
    close: dispose,
  };
}
