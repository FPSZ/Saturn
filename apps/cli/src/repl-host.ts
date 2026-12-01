import type { HostStatusSnapshot, ModeSummary } from '@saturn-universe/protocol';
import { sendHostCommand } from './host-command.js';
import { ensureHost, restartHost } from './host-launcher.js';
import type { HostLaunchOptions, ManagedHost } from './host-launcher.js';

export interface ReplHostState {
  workdir: string;
  host?: ManagedHost | undefined;
  activeMode?: ModeSummary | undefined;
  modeRef?: string | undefined;
}

export function applyReplMode(state: ReplHostState, activeMode: ModeSummary | undefined, modeRef?: string) {
  state.activeMode = activeMode;
  state.modeRef = activeMode?.ref ?? modeRef;
}

export function createReplHostConnection(state: ReplHostState, initialOptions: HostLaunchOptions) {
  let launchOptions = { ...initialOptions };
  let latestStatusRequest = 0;

  function accept(host: ManagedHost): ManagedHost {
    state.host = host;
    applyReplMode(state, host.status.activeMode);
    return host;
  }

  async function refreshStatus({ signal, merge = false }: { signal?: AbortSignal; merge?: boolean } = {}) {
    const previous = state.host;
    if (!previous || signal?.aborted) return undefined;
    const request = ++latestStatusRequest;
    const isCurrent = () => state.host === previous && request === latestStatusRequest && !signal?.aborted;
    let status: HostStatusSnapshot;
    try {
      status = await sendHostCommand(state.workdir, { type: 'host.status' }, signal ? { signal } : undefined);
    } catch (error) {
      if (!isCurrent()) return undefined;
      throw error;
    }
    if (!isCurrent() || !status) return undefined;
    const current = accept({ ...previous, status: merge ? { ...previous.status, ...status } : status });
    return { previous, current };
  }

  return {
    launch: () => ensureHost(state.workdir, launchOptions),
    accept,
    refreshStatus,
    async refreshSnapshot(): Promise<HostStatusSnapshot | undefined> {
      await refreshStatus({ merge: true });
      return state.host?.status;
    },
    async restart(targetMode?: string): Promise<ManagedHost> {
      const nextOptions = targetMode === undefined ? launchOptions : { ...launchOptions, mode: targetMode };
      latestStatusRequest++;
      const host = await restartHost(state.workdir, state.host, nextOptions);
      launchOptions = nextOptions;
      return accept(host);
    },
  };
}
