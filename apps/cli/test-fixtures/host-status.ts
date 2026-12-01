import type { HostStatusSnapshot } from '@saturn-universe/protocol';

const defaultMode = { ref: 'default@1', displayName: 'Default', description: 'Default mode' };

export function hostStatusFixture<Fields extends Partial<HostStatusSnapshot>>(fields: Fields) {
  const activeMode = { ...(fields.activeMode ?? defaultMode) };
  return {
    epoch: 1,
    cursor: '0',
    ...fields,
    activeMode,
    availableModes: (fields.availableModes ?? [activeMode]).map((mode) => ({ ...mode })),
  } satisfies HostStatusSnapshot;
}
