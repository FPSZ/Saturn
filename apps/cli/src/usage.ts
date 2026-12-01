import { lookupModelMetadata } from '@saturn-universe/protocol';
import type { ModelPricing, SessionUsageResult } from '@saturn-universe/protocol';

type UsageBucketView = SessionUsageResult['total'];

export type SessionUsageView = Omit<SessionUsageResult, 'sessionId' | 'model'>;

export function resolveModelPricing(
  modelId?: string,
  explicit?: ModelPricing,
  source: 'config' | 'builtin' = 'config',
): { readonly pricing: ModelPricing; readonly source: 'config' | 'builtin' } | undefined {
  if (explicit) return { pricing: explicit, source };
  if (!modelId) return undefined;
  const pricing = lookupModelMetadata(modelId)?.pricing;
  return pricing ? { pricing, source: 'builtin' } : undefined;
}

export function estimateUsageCostUsd(bucket: UsageBucketView, pricing: ModelPricing): number {
  const cached = Math.min(bucket.inputTokens, Math.max(0, bucket.cachedInputTokens));
  const uncached = Math.max(0, bucket.inputTokens - cached);
  const cachedRate = pricing.cachedInputPerMillion ?? pricing.inputPerMillion;
  return (
    (uncached * pricing.inputPerMillion +
      cached * cachedRate +
      bucket.outputTokens * pricing.outputPerMillion) /
    1_000_000
  );
}

export function formatTokenCompact(tokens: number): string {
  if (tokens >= 1_000_000) {
    const val = tokens / 1_000_000;
    return `${val >= 10 ? Math.round(val) : Number(val.toFixed(1))}M`;
  }
  if (tokens >= 1_000) {
    const val = tokens / 1_000;
    return `${val >= 100 ? Math.round(val) : Number(val.toFixed(1))}k`;
  }
  return String(tokens);
}

const exactTokenFormat = new Intl.NumberFormat('en-US');
export function formatTokenExact(tokens: number): string {
  return exactTokenFormat.format(tokens);
}

export function formatCacheRate(inputTokens: number, cachedInputTokens: number): string {
  if (inputTokens <= 0) return '—';
  const pct = (Math.min(inputTokens, Math.max(0, cachedInputTokens)) / inputTokens) * 100;
  return `${pct >= 10 ? pct.toFixed(1) : pct.toFixed(1)}%`;
}

export function formatUsd(usd: number): string {
  if (usd === 0) return '$0.0000';
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(3)}`;
}
