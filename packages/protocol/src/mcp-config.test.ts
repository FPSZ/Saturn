import { describe, expect, it } from 'vitest';
import {
  expandMcpServerConfig,
  normalizeMcpServerEntry,
  parseProjectMcpJson,
  redactMcpServerForDisplay,
} from './mcp-config.js';

describe('MCP config normalization, expansion, and redaction', () => {
  it('normalizes Claude Desktop / Cursor / Claude Code server shapes including streamable-http', () => {
    expect(
      normalizeMcpServerEntry({
        type: 'streamable-http',
        url: 'https://api.example.com/mcp',
        headers: { Authorization: 'Bearer ${API_TOKEN}' },
        readOnlyTools: ['search'],
        timeoutMs: 15000,
      }),
    ).toEqual({
      transport: 'http',
      url: 'https://api.example.com/mcp',
      headers: { Authorization: 'Bearer ${API_TOKEN}' },
      read_only_tools: ['search'],
      timeout_ms: 15000,
    });

    expect(
      normalizeMcpServerEntry({
        command: 'npx',
        args: ['-y', '@modelcontextprotocol/server-github'],
        env: { GITHUB_TOKEN: '${GH_TOKEN}' },
      }),
    ).toEqual({
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@modelcontextprotocol/server-github'],
      env: { GITHUB_TOKEN: '${GH_TOKEN}' },
    });
  });

  it('expands ${VAR} and ${VAR:-default} and reports missing variables', () => {
    const parsed = parseProjectMcpJson(
      JSON.stringify({
        mcpServers: {
          remote: {
            type: 'streamable-http',
            url: 'https://${MCP_HOST:-mcp.local}/endpoint',
            headers: {
              Authorization: 'Bearer ${MCP_SECRET}',
            },
          },
        },
      }),
    );

    const missing = expandMcpServerConfig(parsed.remote!, () => undefined);
    expect(missing.missingVars).toEqual(['MCP_SECRET']);

    const resolved = expandMcpServerConfig(parsed.remote!, (name) =>
      name === 'MCP_SECRET' ? 'super-secret-token' : undefined,
    );
    expect(resolved.missingVars).toEqual([]);
    expect(resolved.expandedSecrets).toEqual(['super-secret-token']);
    expect(resolved.config).toEqual({
      transport: 'http',
      url: 'https://mcp.local/endpoint',
      headers: { Authorization: 'Bearer super-secret-token' },
    });
  });

  it('redacts literal secrets while preserving pure ${VAR} templates for display', () => {
    const redactedHttp = redactMcpServerForDisplay({
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: {
        Authorization: 'Bearer literal-secret',
        'X-Api-Key': '${API_KEY}',
      },
    });
    expect(redactedHttp).toEqual({
      transport: 'http',
      url: 'https://example.com/mcp',
      headers: {
        Authorization: '[redacted]',
        'X-Api-Key': '${API_KEY}',
      },
    });

    const redactedStdio = redactMcpServerForDisplay({
      transport: 'stdio',
      command: 'node',
      env: { SECRET: 'raw-secret', TOKEN: '${TOKEN_REF:-dev}' },
    });
    expect(redactedStdio).toEqual({
      transport: 'stdio',
      command: 'node',
      env: { SECRET: '[redacted]', TOKEN: '${TOKEN_REF:-[redacted]}' },
    });
  });
});
