import { z } from 'zod';

export const webSearchProviders = ['tavily', 'brave', 'serper', 'exa', 'custom'] as const;
export const maxWebSearchResults = 10;
export const maxWebFetchChars = 40_000;

export const webSearchConfig = z
  .strictObject({
    enabled: z.boolean().default(true),
    provider: z.enum(webSearchProviders),
    api_key_env: z
      .string()
      .regex(/^[a-zA-Z_][a-zA-Z0-9_]*$/)
      .optional(),
    base_url: z
      .url({ protocol: /^https?$/ })
      .refine((value) => {
        const url = new URL(value);
        return !url.username && !url.password && !url.hash;
      })
      .optional(),
    default_max_results: z.number().int().min(1).max(maxWebSearchResults).default(5),
    timeout_ms: z.number().int().min(1).max(60_000).default(15_000),
    fetch_enabled: z.boolean().default(true),
    fetch_max_chars: z.number().int().min(1).max(maxWebFetchChars).default(16_000),
    allow_fake_ip: z.boolean().default(true),
  })
  .refine(({ provider, base_url }) => provider !== 'custom' || base_url !== undefined);

export type WebSearchConfig = z.output<typeof webSearchConfig>;

export function resolveWebSearchKey(
  config?: WebSearchConfig,
  env: NodeJS.ProcessEnv | ReadonlyMap<string, string> = process.env,
): string | undefined {
  if (!config?.enabled) return;
  const name =
    config.api_key_env ??
    (config.provider === 'custom'
      ? 'SATURN_CUSTOM_API_KEY'
      : `SATURN_${config.provider.toUpperCase()}_API_KEY`);
  const raw = env instanceof Map ? env.get(name) : (env as NodeJS.ProcessEnv)[name];
  return raw?.trim() || undefined;
}
