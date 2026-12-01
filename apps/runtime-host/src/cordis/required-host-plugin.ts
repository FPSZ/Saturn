import type { Context } from '@deepseek-ai/cordis';

export interface RequiredHostPlugin {
  readonly name: string;
  readonly inject?: string[];
  apply(ctx: Context, startupSignal: AbortSignal): void | Promise<void>;
}
