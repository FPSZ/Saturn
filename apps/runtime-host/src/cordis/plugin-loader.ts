import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import { createRequire, findPackageJSON, registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Context } from '@deepseek-ai/cordis';
import { canonicalJson, RuntimeError } from '@saturn-universe/core';
import type { LoggerPort, ModeDefinition } from '@saturn-universe/core';
import { isInsideSkillDir } from '@saturn-universe/protocol';
import {
  SATURN_PLUGIN_SDK_VERSION,
  SUPPORTED_CORDIS_VERSION,
  validatePluginCompatibility,
} from '@saturn-universe/plugin-sdk';
import type { SaturnCordisPluginV1, SaturnPluginV1 } from '@saturn-universe/plugin-sdk';
import { resolve } from 'import-meta-resolve';
import semver from 'semver';
import type { loadHostConfiguration } from '../host-configuration.js';
import { resolveBuiltinPluginEntry } from '../modes.js';
import { HOST_PLUGIN_STARTUP_TIMEOUT_MS } from './plugin-sdk-adapter.js';

type PluginConfig = NonNullable<ModeDefinition['plugins']>[number]['config'];
type PluginDescriptor = SaturnPluginV1 | SaturnCordisPluginV1;

export interface LoadedHostPlugin {
  readonly descriptor: PluginDescriptor;
  readonly config: PluginConfig;
  readonly entryUrl?: string;
  readonly files?: ReadonlyMap<string, string>;
}

const sdkPackage = '@saturn-universe/plugin-sdk';
const cordisPackage = '@deepseek-ai/cordis';
const hostRequire = createRequire(import.meta.url);
// External plugin imports must go through Node's loader, including under the test module runner.
const nativeImportModule = 'data:text/javascript,export const load = (url) => import(url)';

type PluginConfiguration = Pick<
  Awaited<ReturnType<typeof loadHostConfiguration>>,
  'configSource' | 'configPath' | 'trustedPlugins' | 'modePluginSources'
>;

export async function loadModePlugins(
  activeMode: ModeDefinition,
  configuration: PluginConfiguration,
  logger: LoggerPort,
  reload?: {
    readonly active: ReadonlyMap<string, LoadedHostPlugin>;
    readonly pluginId?: string;
    readonly timeoutMs?: number;
  },
): Promise<LoadedHostPlugin[]> {
  const { configPath, configSource, trustedPlugins, modePluginSources } = configuration;
  const isTrusted = Boolean(trustedPlugins && (configSource === 'user' || configSource === 'explicit'));
  const sources = modePluginSources?.get(activeMode.ref);
  const bindings = [...(activeMode.plugins ?? [])].sort((a, b) => a.id.localeCompare(b.id));
  const resolveBinding = (id: string, entry: string) => {
    const source = sources?.get(id);
    if (source) return resolveEntry(id, source.directory, entry, source.bundled);
    if (!configPath) throw new RuntimeError('INVALID_CONFIG', 'Plugin configuration requires a file path');
    return resolveEntry(id, path.dirname(configPath), entry);
  };

  if (!isTrusted) {
    let hasEnabledUntrusted = false;
    for (const binding of bindings) {
      const id = binding.id;
      if (sources?.has(id)) continue;
      if (binding.builtin) {
        if (binding.enabled === false) continue;
        if (binding.entry) {
          logger.error(
            { code: 'PLUGIN_TRUST_REQUIRED', configSource, pluginId: id, enabled: true },
            'Executable plugins require a user or explicit Host configuration',
          );
          hasEnabledUntrusted = true;
        }
        continue;
      }
      const enabled = binding.enabled ?? Boolean(binding.entry);
      logger.error(
        { code: 'PLUGIN_TRUST_REQUIRED', configSource, pluginId: id, enabled },
        'Executable plugins require a user or explicit Host configuration',
      );
      if (enabled) hasEnabledUntrusted = true;
    }
    if (hasEnabledUntrusted) {
      throw new RuntimeError(
        'PLUGIN_TRUST_REQUIRED',
        'Enabled plugins require a user or explicit Host configuration',
      );
    }
  }

  const loaded: LoadedHostPlugin[] = [];
  for (const binding of bindings) {
    const id = binding.id;
    if (reload?.pluginId !== undefined && reload.pluginId !== id) continue;

    if (binding.builtin) {
      if (binding.enabled === false) continue;
      let filename: string;
      let directoryManifest: string | undefined;
      if (binding.entry) {
        const resolved = await resolveBinding(id, binding.entry);
        filename = resolved.filename;
        directoryManifest = resolved.directoryManifest;
      } else {
        filename = resolveBuiltinPluginEntry(binding.builtin);
        directoryManifest = path.join(path.dirname(filename), 'package.json');
      }

      const mergedConfig = binding.config ? ({ ...binding.config } as PluginConfig) : undefined;
      loaded.push(await loadPluginFromEntry(id, filename, directoryManifest, mergedConfig, reload));
      continue;
    }

    const enabled = binding.enabled ?? Boolean(binding.entry);
    if (!enabled) continue;
    const entry = binding.entry;
    if (!entry) {
      throw new RuntimeError('INVALID_CONFIG', `Mode ${activeMode.ref} plugin ${id} is missing an entry`);
    }
    const resolved = await resolveBinding(id, entry);
    const mergedConfig = binding.config ? ({ ...binding.config } as PluginConfig) : undefined;
    loaded.push(
      await loadPluginFromEntry(id, resolved.filename, resolved.directoryManifest, mergedConfig, reload),
    );
  }

  return loaded;
}

async function loadPluginFromEntry(
  id: string,
  filename: string,
  directoryManifest: string | undefined,
  config: PluginConfig,
  reload?: {
    readonly active: ReadonlyMap<string, LoadedHostPlugin>;
    readonly pluginId?: string;
    readonly timeoutMs?: number;
  },
): Promise<LoadedHostPlugin> {
  const entryUrl = pathToFileURL(filename).href;
  await verifyCordisImport(id, entryUrl);
  await verifyPackageDependencies(id, filename, directoryManifest);
  const previous = reload?.active.get(id);
  if (
    previous?.entryUrl === entryUrl &&
    previous.files &&
    previous.files.size &&
    canonicalJson(config ?? null) === canonicalJson(previous.config ?? null) &&
    (await filesUnchanged(previous.files))
  ) {
    validateDescriptor(id, previous.descriptor);
    if (previous.descriptor.kind === 'cordis') await verifyCordisInstance(id, filename);
    return previous;
  }
  const { exports, files } = await importPlugin(
    id,
    entryUrl,
    reload?.timeoutMs ?? HOST_PLUGIN_STARTUP_TIMEOUT_MS,
  );
  const descriptor = validateDescriptor(id, exports.default ?? exports.plugin);
  if (descriptor.kind === 'cordis') await verifyCordisInstance(id, filename);
  return { descriptor, config, entryUrl, files };
}

function digest(source: string | ArrayBuffer | ArrayBufferView) {
  const bytes =
    typeof source === 'string'
      ? source
      : ArrayBuffer.isView(source)
        ? Buffer.from(source.buffer, source.byteOffset, source.byteLength)
        : Buffer.from(source);
  return createHash('sha256').update(bytes).digest('hex');
}

async function filesUnchanged(files: ReadonlyMap<string, string>) {
  return (
    await Promise.all(
      [...files].map(async ([url, hash]) => {
        try {
          return digest(await readFile(new URL(url))) === hash;
        } catch {
          return false;
        }
      }),
    )
  ).every(Boolean);
}

async function importPlugin(id: string, entryUrl: string, timeoutMs: number) {
  const parameter = 'saturn-plugin-generation';
  const generation = randomUUID();
  const entry = new URL(entryUrl);
  entry.searchParams.set(parameter, generation);
  const files = new Map<string, string>();
  const isGeneration = (url?: string) =>
    url?.startsWith('file:') && new URL(url).searchParams.get(parameter) === generation;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      const resolved = next(specifier, context);
      // Keep shared packages, including both SDK and Cordis, on Node's normal cache keys.
      if (
        !isGeneration(context.parentURL) ||
        !/^(\.\.?[/\\]|file:)/.test(specifier) ||
        !resolved.url.startsWith('file:') ||
        new URL(resolved.url).pathname.split('/').includes('node_modules')
      )
        return resolved;
      const url = new URL(resolved.url);
      url.searchParams.set(parameter, generation);
      return { ...resolved, url: url.href };
    },
    load(url, context, next) {
      const loaded = next(url, context);
      if (isGeneration(url) && loaded.source !== null && loaded.source !== undefined) {
        const file = new URL(url);
        file.searchParams.delete(parameter);
        files.set(file.href, digest(loaded.source));
      }
      return loaded;
    },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new RuntimeError('HOST_PLUGIN_STARTUP_TIMEOUT', `Plugin ${id} import timed out`)),
        timeoutMs,
      );
    });
    const exports: { default?: unknown; plugin?: unknown } = await Promise.race([
      import(/* @vite-ignore */ nativeImportModule)
        .then(({ load }) => load(entry.href))
        .catch(() => {
          throw new RuntimeError('PLUGIN_IMPORT_FAILED', `Could not import plugin ${id}`);
        }),
      timeout,
    ]);
    return { exports, files };
  } finally {
    clearTimeout(timer);
    hooks.deregister();
  }
}

async function bundledEntry(directory: string, entry: string) {
  const local = path.resolve(directory, entry);
  if (!isInsideSkillDir(directory, local)) throw new Error('Entry is outside the Mode directory');
  try {
    await lstat(local);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !entry.startsWith('./modes/')) throw error;
    const modes = path.dirname(directory);
    const legacy = path.resolve(path.dirname(modes), entry);
    if (!isInsideSkillDir(modes, legacy)) throw new Error('Entry is outside the user modes directory');
    return { supplied: legacy, boundary: modes };
  }
  return { supplied: local, boundary: directory };
}

async function resolveEntry(id: string, directory: string, entry: string, bundled = false) {
  try {
    // Drive-relative paths would otherwise fall back to that drive's working directory on Windows.
    const root = path.parse(entry).root;
    if (process.platform === 'win32' && root && (!path.isAbsolute(entry) || root.length === 1))
      throw new Error('A Windows absolute path requires a drive or network share');
    const { supplied, boundary } = bundled
      ? await bundledEntry(directory, entry)
      : { supplied: path.resolve(directory, entry), boundary: undefined };
    const target = await realpath(supplied);
    if (boundary && !isInsideSkillDir(boundary, target))
      throw new Error('Entry resolves outside its directory');
    if ((await stat(target)).isFile()) return { filename: target };
    const directoryManifest = path.join(target, 'package.json');
    if (boundary && !isInsideSkillDir(boundary, await realpath(directoryManifest)))
      throw new Error('Package manifest resolves outside its directory');
    const manifest = await readManifest(directoryManifest);
    const entryFile =
      typeof manifest?.name === 'string' && manifest.exports !== undefined && manifest.exports !== null
        ? fileURLToPath(resolve(manifest.name, pathToFileURL(directoryManifest).href))
        : hostRequire.resolve(target);
    const filename = await realpath(entryFile);
    if (boundary && !isInsideSkillDir(boundary, filename))
      throw new Error('Entry resolves outside its directory');
    if ((await stat(filename)).isFile()) return { filename, directoryManifest };
  } catch {
    // Keep filesystem paths and contents out of startup diagnostics.
  }
  throw new RuntimeError(
    'PLUGIN_ENTRY_INVALID',
    `Plugin ${id} requires an existing local module or package entry`,
  );
}

function validateDescriptor(id: string, value: unknown): PluginDescriptor {
  const invalid = () => new RuntimeError('INVALID_PLUGIN_DESCRIPTOR', `Invalid descriptor for plugin ${id}`);
  if (!isRecord(value)) throw invalid();
  const { kind, apiVersion, sdkVersion, version, cordisVersion, cordisContextClass, plugin } = value;
  if (
    typeof value.id !== 'string' ||
    typeof version !== 'string' ||
    !version.trim() ||
    version !== version.trim() ||
    typeof apiVersion !== 'number' ||
    (sdkVersion !== undefined && typeof sdkVersion !== 'string')
  )
    throw invalid();
  if (value.id !== id)
    throw new RuntimeError(
      'PLUGIN_ID_MISMATCH',
      `The descriptor ID must match the configured plugin ID ${id}`,
    );

  const common = { apiVersion, ...(sdkVersion !== undefined ? { sdkVersion } : {}) };
  const compatibility =
    kind === 'saturn-registrar' && typeof value.setup === 'function'
      ? validatePluginCompatibility({ ...common, kind })
      : kind === 'cordis' &&
          typeof cordisVersion === 'string' &&
          (typeof plugin === 'function' || (isRecord(plugin) && typeof plugin.apply === 'function'))
        ? validatePluginCompatibility({
            ...common,
            kind,
            cordisVersion,
            cordisContextClass,
            hostCordisContextClass: Context,
          })
        : undefined;
  if (!compatibility) throw invalid();
  if (!compatibility.ok) throw new RuntimeError(compatibility.error.code, compatibility.error.message);
  return value as unknown as PluginDescriptor;
}

function cordisInstanceMismatch(id: string) {
  return new RuntimeError(
    'PLUGIN_CORDIS_INSTANCE_MISMATCH',
    `Plugin ${id} must resolve the Host's Cordis instance`,
  );
}

async function verifyCordisImport(id: string, entryUrl: string) {
  let pluginCordis: string;
  try {
    pluginCordis = resolve(cordisPackage, entryUrl);
  } catch (error) {
    // Registrars can run without Cordis in their module search path.
    if ((error as NodeJS.ErrnoException).code === 'ERR_MODULE_NOT_FOUND') return;
    throw cordisInstanceMismatch(id);
  }
  const [pluginPath, hostPath] = await Promise.all([
    realpath(fileURLToPath(pluginCordis)),
    realpath(fileURLToPath(resolve(cordisPackage, import.meta.url))),
  ]).catch(() => {
    throw cordisInstanceMismatch(id);
  });
  if (pluginPath !== hostPath) throw cordisInstanceMismatch(id);
}

async function verifyCordisInstance(id: string, filename: string) {
  try {
    const pluginRequire = createRequire(filename);
    const [pluginCordis, hostCordis] = await Promise.all([
      realpath(pluginRequire.resolve(cordisPackage)),
      realpath(hostRequire.resolve(cordisPackage)),
    ]);
    if (pluginCordis === hostCordis && pluginRequire(pluginCordis).Context === Context) return;
  } catch {
    // Failure to resolve or read the constructor also prevents verifying shared identity.
  }
  throw cordisInstanceMismatch(id);
}

async function verifyPackageDependencies(id: string, filename: string, directoryManifest?: string) {
  let manifests: (Record<string, unknown> | undefined)[];
  try {
    const scopeManifest = findPackageJSON(pathToFileURL(filename));
    const files = new Set([directoryManifest, scopeManifest]);
    manifests = await Promise.all([...files].filter((file) => file !== undefined).map(readManifest));
  } catch {
    throw new RuntimeError('PLUGIN_PACKAGE_INVALID', `Could not read package metadata for plugin ${id}`);
  }
  for (const manifest of manifests) {
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'devDependencies']) {
      const dependencies = manifest?.[field];
      if (!isRecord(dependencies)) continue;
      for (const [name, version, code] of [
        [sdkPackage, SATURN_PLUGIN_SDK_VERSION, 'PLUGIN_SDK_INCOMPATIBLE'],
        [cordisPackage, SUPPORTED_CORDIS_VERSION, 'PLUGIN_CORDIS_INCOMPATIBLE'],
      ] as const) {
        if (!Object.hasOwn(dependencies, name)) continue;
        const range = dependencies[name];
        if (typeof range !== 'string' || !semver.satisfies(version, range))
          throw new RuntimeError(
            code,
            `Plugin ${id} must declare a ${name} range compatible with ${version}`,
          );
      }
    }
  }
}

async function readManifest(filename: string): Promise<Record<string, unknown> | undefined> {
  try {
    const manifest: unknown = JSON.parse(await readFile(filename, 'utf8'));
    if (!isRecord(manifest)) throw new Error('Invalid package manifest');
    return manifest;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
