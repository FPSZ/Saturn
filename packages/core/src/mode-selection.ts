import { DEFAULT_MODE_REF, LEGACY_DEFAULT_MODE_ALIAS } from './constants.js';

type ModeReference = { readonly ref: string };

function compareModeVersions(a: ModeReference, b: ModeReference): number {
  const aVersion = a.ref.split('@')[1] ?? '';
  const bVersion = b.ref.split('@')[1] ?? '';
  if (/^\d+$/.test(aVersion) && /^\d+$/.test(bVersion)) return Number(aVersion) - Number(bVersion);
  return aVersion.localeCompare(bVersion);
}

export function resolveModeSelector<T extends ModeReference>(
  requested: string,
  modes: readonly T[] = [],
): T | undefined {
  const exact = modes.find((mode) => mode.ref === requested);
  if (exact || requested.includes('@')) return exact;
  if (requested === LEGACY_DEFAULT_MODE_ALIAS) return modes.find((mode) => mode.ref === DEFAULT_MODE_REF);
  return modes
    .filter((mode) => mode.ref.startsWith(`${requested}@`))
    .sort((a, b) => compareModeVersions(b, a))[0];
}

export function matchesModeSelector(
  requested: string,
  activeRef: string,
  modes: readonly ModeReference[],
): boolean {
  return resolveModeSelector(requested, modes)?.ref === activeRef;
}
