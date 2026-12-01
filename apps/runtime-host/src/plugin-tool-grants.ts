import type { ModePluginToolsGrant } from '@saturn-universe/core';
import { z } from 'zod';

export type PluginToolGrants = Readonly<Record<string, ModePluginToolsGrant>>;

interface ConfiguredPluginToolGrant {
  readonly allowed_tools?: readonly string[] | undefined;
  readonly read_only_tools?: readonly string[] | undefined;
  readonly auto_approve_tools?: readonly string[] | undefined;
}

export function configuredPluginGrantFields(toolNames: z.ZodType<string[]>) {
  return {
    allowed_tools: toolNames,
    read_only_tools: toolNames.optional(),
    auto_approve_tools: toolNames.optional(),
  };
}

export function validConfiguredPluginGrant(grant: ConfiguredPluginToolGrant): boolean {
  const { allowed_tools, read_only_tools, auto_approve_tools } = grant;
  if (!allowed_tools) return read_only_tools === undefined && auto_approve_tools === undefined;
  return (
    (read_only_tools?.every((name) => allowed_tools.includes(name)) ?? true) &&
    (auto_approve_tools?.every((name) => allowed_tools.includes(name)) ?? true)
  );
}

export function readConfiguredPluginGrant(
  grant: ConfiguredPluginToolGrant & { readonly allowed_tools: readonly string[] },
): ModePluginToolsGrant {
  return {
    allowedTools: [...grant.allowed_tools],
    ...(grant.read_only_tools ? { readOnlyTools: [...grant.read_only_tools] } : {}),
    ...(grant.auto_approve_tools ? { autoApproveTools: [...grant.auto_approve_tools] } : {}),
  };
}
