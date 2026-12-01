import type { JsonValue } from '@saturn-universe/core';
import { headerValue } from './mcp-http.js';
import { McpError, object } from './mcp-wire.js';
import type { Fields } from './mcp-wire.js';

export function parameterHeaders(schema: Fields) {
  const locations = new Map<string, { path: string[]; type: JsonValue }>();
  function visit(node: JsonValue, path: string[] | undefined, depth: number) {
    if (depth > 48) throw new McpError('MCP schema nesting exceeds limit');
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const value of node) visit(value, undefined, depth + 1);
      return;
    }
    if (!object(node)) return;
    if ('x-mcp-header' in node) {
      const name = node['x-mcp-header'];
      if (
        typeof name !== 'string' ||
        !/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(name) ||
        !path?.length ||
        locations.has(name.toLowerCase()) ||
        (node.type !== 'string' && node.type !== 'integer' && node.type !== 'boolean')
      )
        throw new McpError('Invalid MCP parameter header definition');
      locations.set(name.toLowerCase(), { path, type: node.type });
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === 'properties' && object(value)) {
        for (const [property, child] of Object.entries(value))
          visit(child, path && [...path, property], depth + 1);
      } else visit(value, undefined, depth + 1);
    }
  }
  visit(schema, [], 0);
  return (input: JsonValue): Record<string, string> => {
    const headers: Record<string, string> = {};
    for (const [name, { path, type }] of locations) {
      let value: JsonValue | undefined = input;
      for (const key of path) value = object(value) && Object.hasOwn(value, key) ? value[key] : undefined;
      if (value === null || value === undefined) continue;
      if (type === 'integer' ? !Number.isSafeInteger(value) : typeof value !== type)
        throw new McpError('Invalid MCP parameter header value');
      headers['Mcp-Param-' + name] = headerValue(String(value));
    }
    return headers;
  };
}
