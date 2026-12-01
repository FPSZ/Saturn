import path from 'node:path';

export const mcpServerNamePattern = /^[a-zA-Z0-9_-]{1,64}$/;
export const mcpEnvVarNamePattern = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const mcpHeaderNamePattern = /^[A-Za-z0-9-]+$/;
export const PROJECT_MCP_CONFIG_FILENAME = '.mcp.json';
export const MAX_PROJECT_MCP_SERVERS = 16;

export function projectMcpConfigPath(root: string): string {
  return path.join(root, PROJECT_MCP_CONFIG_FILENAME);
}

export type NormalizedMcpServerConfig = (
  | {
      readonly transport: 'stdio';
      readonly command: string;
      readonly args?: readonly string[];
      readonly env?: Readonly<Record<string, string>>;
    }
  | {
      readonly transport: 'http';
      readonly url: string;
      readonly headers?: Readonly<Record<string, string>>;
    }
) & {
  readonly tools?: readonly string[];
  readonly read_only_tools?: readonly string[];
  readonly timeout_ms?: number;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === null || proto === Object.prototype;
}

function parseStringArray(value: unknown, field: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    throw new Error(`Invalid MCP ${field}: expected an array of strings.`);
  }
  return value as string[];
}

function parseStringMap(
  value: unknown,
  field: string,
  keyPattern: RegExp,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  if (!isPlainRecord(value)) {
    throw new Error(`Invalid MCP ${field}: expected an object map.`);
  }
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (!keyPattern.test(key) || typeof entry !== 'string') {
      throw new Error(`Invalid MCP ${field} entry "${key}".`);
    }
    out[key] = entry;
  }
  return Object.keys(out).length ? out : undefined;
}

function parseTimeoutMs(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 600000) {
    throw new Error('Invalid MCP timeout_ms: expected an integer between 1 and 600000.');
  }
  return value;
}

export function normalizeMcpServerEntry(raw: unknown): NormalizedMcpServerConfig {
  if (!isPlainRecord(raw)) {
    throw new Error('MCP server configuration must be a JSON object.');
  }
  const rawTransport =
    typeof raw.transport === 'string'
      ? raw.transport.trim().toLowerCase()
      : typeof raw.type === 'string'
        ? raw.type.trim().toLowerCase()
        : undefined;

  let transport: 'stdio' | 'http';
  if (rawTransport === 'stdio') {
    transport = 'stdio';
  } else if (
    rawTransport === 'http' ||
    rawTransport === 'streamable-http' ||
    rawTransport === 'streamable_http' ||
    rawTransport === 'streamablehttp'
  ) {
    transport = 'http';
  } else if (rawTransport === undefined) {
    if (typeof raw.command === 'string') transport = 'stdio';
    else if (typeof raw.url === 'string') transport = 'http';
    else throw new Error('MCP server configuration must specify transport/type, command, or url.');
  } else {
    throw new Error(`Unsupported MCP transport/type: ${rawTransport}`);
  }

  const tools = parseStringArray(raw.tools, 'tools');
  const readOnlyTools = parseStringArray(raw.read_only_tools ?? raw.readOnlyTools, 'read_only_tools');
  const timeoutMs = parseTimeoutMs(raw.timeout_ms ?? raw.timeoutMs);

  const shared = {
    ...(tools ? { tools } : {}),
    ...(readOnlyTools ? { read_only_tools: readOnlyTools } : {}),
    ...(timeoutMs !== undefined ? { timeout_ms: timeoutMs } : {}),
  };

  if (transport === 'stdio') {
    if (typeof raw.command !== 'string' || !raw.command.trim()) {
      throw new Error('stdio MCP server requires a non-empty command.');
    }
    const args = parseStringArray(raw.args, 'args');
    const env = parseStringMap(raw.env, 'env', mcpEnvVarNamePattern);
    return {
      transport: 'stdio',
      command: raw.command,
      ...(args ? { args } : {}),
      ...(env ? { env } : {}),
      ...shared,
    };
  }

  if (typeof raw.url !== 'string' || !raw.url.trim()) {
    throw new Error('http MCP server requires a valid url.');
  }
  const trimmedUrl = raw.url.trim();
  const hasTemplateInSchemeOrRest = /\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/.test(trimmedUrl);
  if (!/^https?:\/\//i.test(trimmedUrl)) {
    throw new Error('http MCP server url must use http:// or https://.');
  }
  if (!hasTemplateInSchemeOrRest) {
    const parsedUrl = new URL(trimmedUrl);
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('http MCP server url must use http:// or https://.');
    }
  }
  const headers = parseStringMap(raw.headers, 'headers', mcpHeaderNamePattern);
  return {
    transport: 'http',
    url: trimmedUrl,
    ...(headers ? { headers } : {}),
    ...shared,
  };
}

export function parseProjectMcpJson(text: string): Record<string, NormalizedMcpServerConfig> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('Invalid .mcp.json: malformed JSON.');
  }
  if (!isPlainRecord(parsed) || !isPlainRecord(parsed.mcpServers)) {
    throw new Error('Invalid .mcp.json: expected a top-level "mcpServers" object.');
  }
  const entries = Object.entries(parsed.mcpServers);
  if (entries.length > MAX_PROJECT_MCP_SERVERS) {
    throw new Error(`Invalid .mcp.json: at most ${MAX_PROJECT_MCP_SERVERS} MCP servers are supported.`);
  }
  const servers: Record<string, NormalizedMcpServerConfig> = {};
  for (const [name, entry] of entries) {
    if (!mcpServerNamePattern.test(name)) {
      throw new Error(`Invalid MCP server name "${name}" in .mcp.json.`);
    }
    servers[name] = normalizeMcpServerEntry(entry);
  }
  return servers;
}

const envPlaceholderPattern = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g;

export function expandMcpEnvString(
  input: string,
  lookup: (name: string) => string | undefined,
): {
  readonly value: string;
  readonly missingVars: readonly string[];
  readonly substitutedValues: readonly string[];
} {
  const missingVars: string[] = [];
  const substitutedValues: string[] = [];
  const value = input.replace(envPlaceholderPattern, (_match, varName: string, fallback?: string) => {
    const resolved = lookup(varName);
    if (fallback !== undefined) {
      const chosen = resolved !== undefined && resolved !== '' ? resolved : fallback;
      if (resolved !== undefined && resolved !== '') substitutedValues.push(resolved);
      return chosen;
    }
    if (resolved === undefined) {
      if (!missingVars.includes(varName)) missingVars.push(varName);
      return '';
    }
    if (resolved !== '') substitutedValues.push(resolved);
    return resolved;
  });
  return { value, missingVars, substitutedValues };
}

export function expandMcpServerConfig(
  server: NormalizedMcpServerConfig,
  lookup: (name: string) => string | undefined,
): {
  readonly config: NormalizedMcpServerConfig;
  readonly missingVars: readonly string[];
  readonly expandedSecrets: readonly string[];
} {
  const missing = new Set<string>();
  const secrets = new Set<string>();
  const expand = (raw: string): string => {
    const res = expandMcpEnvString(raw, lookup);
    for (const v of res.missingVars) missing.add(v);
    for (const s of res.substitutedValues) secrets.add(s);
    return res.value;
  };

  const shared = {
    ...(server.tools ? { tools: server.tools } : {}),
    ...(server.read_only_tools ? { read_only_tools: server.read_only_tools } : {}),
    ...(server.timeout_ms !== undefined ? { timeout_ms: server.timeout_ms } : {}),
  };

  if (server.transport === 'stdio') {
    const command = expand(server.command);
    const args = server.args?.map(expand);
    const env = server.env
      ? Object.fromEntries(Object.entries(server.env).map(([k, v]) => [k, expand(v)]))
      : undefined;
    return {
      config: {
        transport: 'stdio',
        command,
        ...(args ? { args } : {}),
        ...(env ? { env } : {}),
        ...shared,
      },
      missingVars: [...missing],
      expandedSecrets: [...secrets],
    };
  }

  const url = expand(server.url);
  const headers = server.headers
    ? Object.fromEntries(Object.entries(server.headers).map(([k, v]) => [k, expand(v)]))
    : undefined;
  return {
    config: {
      transport: 'http',
      url,
      ...(headers ? { headers } : {}),
      ...shared,
    },
    missingVars: [...missing],
    expandedSecrets: [...secrets],
  };
}

export function normalizeWorkspaceTrustPath(workspaceRoot: string): string {
  const resolved = path.resolve(workspaceRoot);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function redactValueForDisplay(value: string): string {
  const ref = /^\$\{([A-Za-z_][A-Za-z0-9_]*)(:-[^}]*)?\}$/.exec(value);
  if (!ref) return '[redacted]';
  return ref[2] ? '${' + ref[1] + ':-[redacted]}' : value;
}

function redactMcpUrl(address: string, headers: Readonly<Record<string, string>> = {}): string {
  try {
    const url = new URL(address);
    const parts = url.pathname.split('/');
    const sensitive = /^(?:access[-_]?token|token|api[-_]?key|key|auth|secret|password|credential)$/i;
    const credentials = Object.values(headers).flatMap((value) => [value, value.replace(/^Bearer\s+/i, '')]);
    const pathname = parts.map((part, index) => {
      const decoded = decodeURIComponent(part);
      if (
        sensitive.test(parts[index - 1] ?? '') ||
        /(?:token|api[-_]?key|secret|password|credential)[=:]/i.test(decoded) ||
        /^(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|eyJ)/i.test(decoded) ||
        /^[A-Za-z0-9_+~.=-]{24,}$/.test(decoded) ||
        decoded.includes('${') ||
        credentials.some((value) => value && decoded.includes(value))
      )
        return '[redacted]';
      return part;
    });
    return url.origin + pathname.join('/') + (url.search ? '?[redacted]' : '');
  } catch {
    return '[redacted]';
  }
}

export function redactMcpServerForDisplay(server: NormalizedMcpServerConfig): NormalizedMcpServerConfig {
  if (server.transport === 'stdio') {
    if (!server.env) return server;
    return {
      ...server,
      env: Object.fromEntries(Object.entries(server.env).map(([k, v]) => [k, redactValueForDisplay(v)])),
    };
  }
  return {
    ...server,
    url: redactMcpUrl(server.url, server.headers),
    ...(server.headers
      ? {
          headers: Object.fromEntries(
            Object.entries(server.headers).map(([k, v]) => [k, redactValueForDisplay(v)]),
          ),
        }
      : {}),
  };
}
