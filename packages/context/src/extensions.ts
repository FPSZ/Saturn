import type { ContextProvider, FrozenSkill, RunConfig } from '@saturn-universe/core';

export function extensionProviders(config: RunConfig): ContextProvider[] {
  if (!config.contextExtensions) return [];
  const { mode, skills } = config.contextExtensions;
  return [
    ...(mode && mode.instructions.trim() ? [provider('mode', mode.ref, mode.instructions, [])] : []),
    ...skills.map((skill) => provider('skill', skill.ref, skill.instructions, skill.resources)),
  ];
}

function provider(
  kind: 'mode' | 'skill',
  ref: string,
  instructions: string,
  resources: FrozenSkill['resources'],
): ContextProvider {
  const [name, version] = ref.split('@') as [string, string];
  const id = `${kind}:${name}`;
  const priority = kind === 'mode' ? 50 : 25;
  return {
    id,
    version,
    phase: kind === 'mode' ? 'mode' : 'extensions',
    priority,
    required: true,
    timeoutMs: 15_000,
    async collect() {
      return {
        providerId: id,
        version,
        tools: [],
        relevantTurnIds: [],
        prompt: [
          {
            id,
            source: id,
            priority,
            authority: 'configured_instruction',
            required: true,
            text: instructions,
          },
        ],
        background: resources.map((resource) => ({
          id: `${id}/${resource.path}`,
          source: id,
          priority: 0,
          required: false,
          text: `${ref}/${resource.path}\n${resource.text}`,
        })),
      };
    },
  };
}
