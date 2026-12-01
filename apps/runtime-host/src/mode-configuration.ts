import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'smol-toml';
import { RuntimeError } from '@saturn-universe/core';
import { userModeDirectories } from '@saturn-universe/protocol';
import { modeDefinitionsSchema, type RawModeDefinition } from './context-extensions.js';
import type { ProviderCatalog } from './provider-catalog.js';

interface ModePluginSource {
  readonly directory: string;
  readonly bundled: boolean;
}

type ModeLayer = {
  readonly modes: ProviderCatalog['modes'];
  readonly pluginSource?: ModePluginSource;
};

export async function loadModeConfiguration(env: NodeJS.ProcessEnv, configured: readonly ModeLayer[]) {
  const discovered = new Map<string, ModeLayer>();
  const modePackageDirectories = new Map<string, string>();
  for (const directory of await userModeDirectories(env)) {
    const filename = path.join(directory, 'mode.toml');
    try {
      if (path.relative(directory, await realpath(directory)) !== '') continue;
      const stat = await lstat(filename);
      if (!stat.isFile() || stat.nlink !== 1) continue;
      const modes = modeDefinitionsSchema.parse(parse(await readFile(filename, 'utf8')).modes);
      for (const [ref, mode] of Object.entries(modes)) {
        discovered.set(ref, { modes: { [ref]: mode }, pluginSource: { directory, bundled: true } });
        modePackageDirectories.set(ref, directory);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw new RuntimeError(
        'INVALID_CONFIG',
        `Invalid mode.toml in Mode directory ${path.basename(directory)}`,
      );
    }
  }

  const modes = new Map<string, RawModeDefinition>();
  const modePluginSources = new Map<string, Map<string, ModePluginSource>>();
  for (const layer of [...discovered.values(), ...configured]) {
    for (const [ref, mode] of Object.entries(layer.modes ?? {})) {
      const base = modes.get(ref);
      modes.set(ref, base ? mergeModes(base, mode) : mode);
      const sources = modePluginSources.get(ref) ?? new Map<string, ModePluginSource>();
      modePluginSources.set(ref, sources);
      if (Array.isArray(mode.plugins)) {
        for (const id of sources.keys()) if (!mode.plugins.includes(id)) sources.delete(id);
      } else {
        for (const [id, plugin] of Object.entries(mode.plugins ?? {})) {
          // A workspace declaration must never gain trust from an inherited entry.
          if (!layer.pluginSource) sources.delete(id);
          else if (plugin.entry !== undefined) sources.set(id, layer.pluginSource);
        }
      }
    }
  }
  return {
    modes: modes.size ? Object.fromEntries(modes) : undefined,
    modePluginSources,
    modePackageDirectories,
  };
}

function mergeModes(base: RawModeDefinition, override: RawModeDefinition): RawModeDefinition {
  const { instructions, allowed_tools, denied_tools, ...rest } = override;
  const normalized = {
    ...rest,
    prompts: { ...override.prompts, ...(instructions === undefined ? {} : { instructions }) },
    tools: {
      ...override.tools,
      ...(allowed_tools === undefined ? {} : { allowed_tools }),
      ...(denied_tools === undefined ? {} : { denied_tools }),
    },
  };
  const {
    instructions: baseInstructions,
    allowed_tools: baseAllowed,
    denied_tools: baseDenied,
    ...baseRest
  } = base;
  const merged = mergeTables(
    {
      ...baseRest,
      prompts: { instructions: baseInstructions, ...base.prompts },
      tools: { allowed_tools: baseAllowed, denied_tools: baseDenied, ...base.tools },
    },
    normalized,
  );

  if (Array.isArray(base.plugins) && !Array.isArray(override.plugins) && override.plugins) {
    merged.plugins = { ...Object.fromEntries(base.plugins.map((id) => [id, {}])), ...override.plugins };
  } else if (Array.isArray(override.plugins) && base.plugins && !Array.isArray(base.plugins)) {
    const basePlugins = base.plugins;
    merged.plugins = Object.fromEntries(
      override.plugins.map((id) => [id, Object.hasOwn(basePlugins, id) ? basePlugins[id] : {}]),
    );
  } else if (isTable(merged.plugins) && override.plugins && !Array.isArray(override.plugins)) {
    for (const [id, plugin] of Object.entries(override.plugins)) {
      if (plugin.allowed_tools === undefined) continue;
      const binding = merged.plugins[id];
      if (!isTable(binding)) continue;
      if (plugin.read_only_tools === undefined) delete binding.read_only_tools;
      if (plugin.auto_approve_tools === undefined) delete binding.auto_approve_tools;
    }
  }
  return merged as RawModeDefinition;
}

function isTable(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function mergeTables(base: Record<string, unknown>, override: Record<string, unknown>) {
  const fields = new Map(Object.entries(base));
  for (const [key, value] of Object.entries(override)) {
    const previous = fields.get(key);
    fields.set(key, isTable(previous) && isTable(value) ? mergeTables(previous, value) : value);
  }
  return Object.fromEntries(fields);
}
