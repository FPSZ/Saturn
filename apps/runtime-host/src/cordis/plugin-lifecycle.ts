import { RuntimeError } from '@saturn-universe/core';
import type { LoggerPort, RunConfig, RunId } from '@saturn-universe/core';
import type { SqliteStore } from '@saturn-universe/storage';
import { contributionIdentity, contributionVersion, PluginContributions } from './plugin-contributions.js';
import type { ContributionKey } from './plugin-contributions.js';
import type { LoadedHostPlugin } from './plugin-loader.js';

type Dispose = () => Promise<void>;
type Generation = {
  plugin: LoadedHostPlugin;
  contributions: PluginContributions;
  disposeFiber: Dispose;
};
type Dependencies = Awaited<ReturnType<SqliteStore['runDependencies']>>;

export function dependencyKeys({ configs, tools }: Dependencies): Set<string> {
  const result = new Set<string>();
  const add = (key: ContributionKey) => result.add(contributionIdentity(key));
  const tool = ({ name, version, scopeKey }: { name: string; version: string; scopeKey?: string }) =>
    add({ kind: 'tool', id: name, version, ...(scopeKey === undefined ? {} : { scopeKey }) });
  function configKeys({ model, pluginBindings, toolSnapshot }: RunConfig) {
    add({ kind: 'model', ref: pluginBindings?.modelProvider?.profileRef ?? model.profileRef });
    toolSnapshot?.definitions.forEach(tool);
    if (!pluginBindings) return;
    for (const { bindings, toolSnapshot } of pluginBindings.derived ?? []) {
      collect(bindings);
      toolSnapshot?.definitions.forEach(tool);
    }
    collect(pluginBindings);
  }
  function collect(bindings: NonNullable<RunConfig['pluginBindings']>) {
    bindings.tools.forEach(tool);
    for (const binding of bindings.contextProviders) add({ kind: 'context', ...binding });
    for (const binding of bindings.hooks) add({ kind: 'hook', ...binding });
  }
  configs.forEach(configKeys);
  tools.forEach(tool);
  return result;
}

export class PluginLifecycle {
  private readonly active = new Map<string, Generation>();
  private readonly draining = new Set<Generation>();
  private readonly mounted = new Set<Generation>();
  private readonly work = new Map<RunId, number>();
  private queue = Promise.resolve();
  private drainRequested = false;
  private closing = false;
  private disposal?: Promise<void>;
  private workRevision = 0;

  constructor(
    private readonly store: Pick<SqliteStore, 'runDependencies'>,
    private readonly logger: LoggerPort,
    private readonly mount: (
      plugin: LoadedHostPlugin,
      contributions: PluginContributions,
    ) => Promise<Dispose>,
  ) {}

  status() {
    const summary = (
      {
        plugin: {
          descriptor: { id, version, kind },
        },
      }: Generation,
      status: 'active' | 'draining',
    ) => ({ id, version, kind, status });
    return [
      ...[...this.active.values()].map((generation) => summary(generation, 'active')),
      ...[...this.draining].map((generation) => summary(generation, 'draining')),
    ].sort((a, b) => a.id.localeCompare(b.id));
  }

  activePlugins() {
    return [...this.active.values()].map(({ plugin }) => plugin);
  }

  withAdmission<T>(work: () => Promise<T>) {
    return this.enqueue(work);
  }

  trackRun(runId: RunId) {
    this.work.set(runId, (this.work.get(runId) ?? 0) + 1);
    this.workRevision++;
    return () => {
      const count = this.work.get(runId)!;
      if (count === 1) this.work.delete(runId);
      else this.work.set(runId, count - 1);
      this.workRevision++;
      this.requestDrain();
    };
  }

  async replace(
    load: (active: ReadonlyMap<string, LoadedHostPlugin>) => Promise<readonly LoadedHostPlugin[]>,
    pluginId?: string,
  ) {
    return this.enqueue(async () => {
      const loaded = await load(new Map([...this.active].map(([id, generation]) => [id, generation.plugin])));
      const next = new Map(loaded.map((plugin) => [plugin.descriptor.id, plugin]));
      const previous = [...this.active.values()].filter(({ plugin }) => {
        const { id } = plugin.descriptor;
        return (pluginId === undefined || id === pluginId) && next.get(id) !== plugin;
      });
      const candidates: Generation[] = [];
      for (const generation of previous) this.retire(generation);
      try {
        for (const plugin of loaded) {
          const { id } = plugin.descriptor;
          if (this.active.get(id)?.plugin === plugin) continue;
          const contributions = new PluginContributions(
            id,
            this.logger,
            (key) => this.checkConflict(id, key),
            () => this.requestDrain(),
          );
          let disposeFiber: Dispose;
          try {
            disposeFiber = await this.mount(plugin, contributions);
          } catch (error) {
            await contributions.dispose(false);
            throw error;
          }
          contributions.seal();
          const generation = { plugin, contributions, disposeFiber };
          this.mounted.add(generation);
          candidates.push(generation);
        }
        for (const generation of candidates) generation.contributions.activate();
      } catch (error) {
        for (const generation of candidates) generation.contributions.deactivate();
        for (const generation of candidates.reverse()) await this.release(generation, false);
        for (const generation of previous) {
          generation.contributions.activate();
          this.draining.delete(generation);
          this.active.set(generation.plugin.descriptor.id, generation);
        }
        this.logger.error(
          { code: 'PLUGIN_RELOAD_FAILED', ...(pluginId === undefined ? {} : { pluginId }) },
          'Plugin activation rolled back',
        );
        throw error;
      }
      for (const generation of candidates) this.active.set(generation.plugin.descriptor.id, generation);
      await this.checkDrain();
      return this.status();
    });
  }

  deactivate(pluginId: string) {
    return this.enqueue(async () => {
      const generation = this.active.get(pluginId);
      if (generation) this.retire(generation);
      await this.checkDrain();
      return this.status();
    });
  }

  drain() {
    return this.enqueue(async () => {
      await this.checkDrain();
      return this.status();
    });
  }

  requestDrain() {
    if (this.closing || this.drainRequested || !this.draining.size) return;
    this.drainRequested = true;
    void this.drain().catch(() => {
      /* checkDrain logs failures and keeps generations retained. */
    });
  }

  stop() {
    this.closing = true;
    return this.queue;
  }

  close() {
    return (this.disposal ??= (async () => {
      await this.stop();
      await Promise.all([...this.mounted].map(({ contributions }) => contributions.waitForWork()));
      for (const generation of [...this.mounted].reverse()) await this.release(generation, true);
    })());
  }

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new RuntimeError('HOST_CLOSING', 'Host is shutting down'));
    const next = this.queue.then(work);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private retire(generation: Generation) {
    generation.contributions.deactivate();
    this.active.delete(generation.plugin.descriptor.id);
    this.draining.add(generation);
  }

  private checkConflict(pluginId: string, key: ContributionKey) {
    const version = contributionVersion(key);
    for (const { contributions } of this.draining) {
      if (contributions.keys.some((candidate) => contributionVersion(candidate) === version))
        throw new RuntimeError(
          'PLUGIN_VERSION_CONFLICT',
          `Plugin ${pluginId} reuses a retained contribution version`,
        );
    }
  }

  private async checkDrain() {
    this.drainRequested = false;
    if (this.closing || !this.draining.size) return;
    let required: Set<string>;
    const revision = this.workRevision;
    try {
      required = dependencyKeys(await this.store.runDependencies([...this.work.keys()]));
    } catch {
      this.logger.error({ code: 'PLUGIN_DRAIN_CHECK_FAILED' }, 'Plugin dependency check failed');
      return;
    }
    if (this.workRevision !== revision) {
      this.requestDrain();
      return;
    }
    // Start each eligible retirement before awaiting cleanup. Slow cleanup can itself
    // emit commits or trigger work. The next pass reads a new dependency snapshot.
    for (const generation of [...this.draining].reverse()) {
      if (
        generation.contributions.busy ||
        generation.contributions.keys.some((key) => required.has(contributionIdentity(key)))
      )
        continue;
      await this.release(generation, true);
      if (this.workRevision !== revision || this.drainRequested) {
        this.requestDrain();
        return;
      }
    }
  }

  private async release(generation: Generation, retired: boolean) {
    const {
      descriptor: { id: pluginId, version },
    } = generation.plugin;
    await generation.contributions.dispose(retired);
    try {
      await generation.disposeFiber();
    } catch {
      this.logger.error({ code: 'PLUGIN_CLEANUP_FAILED', pluginId, version }, 'Plugin fiber cleanup failed');
    }
    this.mounted.delete(generation);
    this.draining.delete(generation);
    if (this.active.get(pluginId) === generation) this.active.delete(pluginId);
    if (retired)
      this.logger.info(
        { code: 'PLUGIN_GENERATION_RELEASED', pluginId, version },
        'Plugin generation released',
      );
  }
}
