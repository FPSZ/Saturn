import { appendFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

// A local MCP server whose one observable side effect survives a Host restart.
export async function respond({ id, method, params }, ledger) {
  if (id === undefined) return;
  const reply = { jsonrpc: '2.0', id };
  if (method === 'initialize') {
    reply.result = {
      protocolVersion: '2025-11-25',
      capabilities: { tools: {} },
      serverInfo: { name: 'ledger', version: '1' },
    };
  } else if (method === 'tools/list') {
    reply.result = {
      tools: [
        {
          name: 'record',
          description: 'Record an acceptance marker',
          inputSchema: {
            type: 'object',
            properties: { message: { type: 'string' } },
            required: ['message'],
            additionalProperties: false,
          },
        },
      ],
    };
  } else if (method === 'tools/call' && params.name === 'record') {
    await appendFile(ledger, params.arguments.message + '\n');
    reply.result = { content: [{ type: 'text', text: 'Ledger saved' }] };
  } else {
    reply.error = { code: -32601, message: 'Method not found' };
  }
  return reply;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  for await (const line of createInterface({ input: process.stdin })) {
    const reply = await respond(JSON.parse(line), process.argv[2]);
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n');
  }
}
