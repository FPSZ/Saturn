import {
  lookupModelMetadata,
  normalizeProviderBaseUrl,
  type ModelPricing,
  type ProviderProtocol,
} from '@saturn-universe/protocol';

export interface DiscoveredModel {
  readonly id: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly reasoningModel?: boolean;
  readonly reasoningEfforts?: readonly string[];
  readonly defaultReasoningEffort?: string;
  readonly pricing?: ModelPricing;
  readonly priceSource?: 'models.dev' | 'models.dev-estimate';
  readonly textOutput?: boolean;
}

export interface ProviderDiscovery {
  readonly protocol: ProviderProtocol;
  readonly confidence: 'detected' | 'inferred' | 'unknown';
  readonly models: readonly DiscoveredModel[];
  readonly warning?: string;
}

type ModelListProtocol = 'openai' | 'anthropic' | 'gemini';

function modelListProtocol(protocol: ProviderProtocol): ModelListProtocol {
  return protocol === 'openai-responses' || protocol === 'openai-chat' ? 'openai' : protocol;
}

export function inferProviderProtocol(baseUrl: string): ProviderProtocol {
  const url = new URL(baseUrl);
  if (url.hostname === 'generativelanguage.googleapis.com' || /\/v1beta(?:\/|$)/.test(url.pathname))
    return 'gemini';
  if (url.hostname === 'api.anthropic.com') return 'anthropic';
  if (url.hostname === 'api.deepseek.com') return 'openai-chat';
  return 'openai-responses';
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function textOutputFromModalities(value: unknown): boolean | undefined {
  if (!Array.isArray(value)) return undefined;
  if (value.includes('text')) return true;
  if (value.length && value.every((item) => ['image', 'video', 'audio', 'embedding', '3d'].includes(item)))
    return false;
  return undefined;
}

export function supportsTextModel(model: DiscoveredModel): boolean {
  if (model.textOutput !== undefined) return model.textOutput;
  const id = model.id.toLowerCase().split('/').at(-1) ?? '';
  return (
    !/^(?:doubao-(?:seedream|seedance|seed3d|embedding)|gpt-image|dall-e|imagen|veo|hitem3d|hyper3d|whisper|tts|(?:text-)?embedding)(?:[-.:]|$)/.test(
      id,
    ) && !/^(?:gemini-[\w.-]+-image|gemini-[\w.-]+-tts)(?:[-.:]|$)/.test(id)
  );
}

function tokenLimit(...values: unknown[]): number | undefined {
  return values.find(
    (value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0,
  );
}

function modelList(
  value: unknown,
  protocol: ModelListProtocol,
  apiKey: string,
): DiscoveredModel[] | undefined {
  const body = record(value);
  const items =
    protocol === 'gemini'
      ? body?.models
      : protocol === 'anthropic'
        ? body?.data
        : (body?.data ?? body?.models);
  if (!Array.isArray(items)) return undefined;
  const models = new Map<string, DiscoveredModel>();
  for (const item of items) {
    const row = record(item);
    if (!row) continue;
    const gemini = protocol === 'gemini';
    const rawId = gemini ? row.name : row.id;
    if (typeof rawId !== 'string') continue;
    if (
      gemini &&
      !(
        Array.isArray(row.supportedGenerationMethods) &&
        row.supportedGenerationMethods.includes('generateContent')
      )
    )
      continue;
    const id = (gemini ? rawId.replace(/^models\//, '') : rawId).trim();
    if (
      !id ||
      id.length > 200 ||
      /[\u0000-\u001f\u007f-\u009f]/.test(id) ||
      id.includes(apiKey) ||
      models.has(id)
    )
      continue;
    const metadata = lookupModelMetadata(id);
    const topProvider = record(row.top_provider);
    const contextWindow =
      tokenLimit(
        row.context_length,
        row.context_window,
        row.max_input_tokens,
        row.inputTokenLimit,
        topProvider?.context_length,
      ) ?? metadata?.contextWindow;
    const maxOutputTokens =
      tokenLimit(
        row.max_output_tokens,
        row.max_tokens,
        row.outputTokenLimit,
        row.max_completion_tokens,
        topProvider?.max_completion_tokens,
      ) ?? metadata?.maxOutputTokens;
    const architecture = record(row.architecture);
    const textOutput = textOutputFromModalities(
      row.output_modalities ?? architecture?.output_modalities ?? record(row.modalities)?.output,
    );
    const name = row.display_name ?? row.displayName ?? row.name;
    const displayName =
      typeof name === 'string' && !name.includes(apiKey)
        ? name.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').slice(0, 200)
        : undefined;
    models.set(id, {
      id,
      ...(displayName ? { displayName } : {}),
      ...(textOutput === undefined ? {} : { textOutput }),
      ...(contextWindow === undefined ? {} : { contextWindow }),
      ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
      ...(metadata ? { reasoningEfforts: metadata.reasoningEfforts, pricing: metadata.pricing } : {}),
    });
  }
  // An array with entries in a different protocol's shape is not evidence.
  if (items.length && protocol === 'openai' && !items.some((item) => typeof record(item)?.id === 'string'))
    return undefined;
  return [...models.values()];
}

export async function probeProviderEndpoint(
  baseUrl: string,
  apiKey: string,
  options: { readonly preferredProtocol?: ProviderProtocol; readonly fetch?: typeof fetch } = {},
): Promise<ProviderDiscovery> {
  const endpoint = normalizeProviderBaseUrl(baseUrl);
  const fallback =
    options.preferredProtocol ?? (endpoint ? inferProviderProtocol(endpoint) : 'openai-responses');
  const unavailable: ProviderDiscovery = {
    protocol: fallback,
    confidence: 'unknown',
    models: [],
    warning: 'Could not discover models. Confirm the protocol and enter model IDs manually.',
  };
  if (!endpoint || !apiKey.trim()) return unavailable;
  const request = options.fetch ?? fetch;
  const signal = AbortSignal.timeout(8000);
  const headersFor = {
    openai: { Authorization: `Bearer ${apiKey}` },
    anthropic: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' },
    gemini: { 'x-goog-api-key': apiKey },
  };
  const formats = new Set<ModelListProtocol>([modelListProtocol(fallback), 'openai', 'anthropic', 'gemini']);
  for (const format of formats) {
    if (signal.aborted) break;
    const suffix = format === 'gemini' ? '/models?pageSize=1000' : '/models';
    let models: DiscoveredModel[] | undefined;
    try {
      const response = await request(endpoint + suffix, {
        headers: headersFor[format],
        signal,
        redirect: 'error',
      });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      models = modelList(await response.json(), format, apiKey);
    } catch {
      continue;
    }
    if (!models) continue;
    if (format !== 'openai') return { protocol: format, confidence: 'detected', models };
    const openaiFallback = fallback === 'openai-chat' ? fallback : 'openai-responses';
    return { protocol: openaiFallback, confidence: 'inferred', models };
  }
  return unavailable;
}
