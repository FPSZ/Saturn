import { toolHarness } from './fixtures/tool-fixtures.js';
import { expect, it } from 'vitest';
import { Writable } from 'node:stream';
import { createHostLogger } from '../apps/runtime-host/src/logger.js';
import { reportDiagnostic } from '@saturn-universe/core';

it('redacts overlapping synthetic secrets before their shorter prefixes', () => {
  let text = '';
  const logger = createHostLogger(
    ['audit-prefix', 'audit-prefix-private-suffix'],
    new Writable({
      write(chunk, _encoding, done) {
        text += String(chunk);
        done();
      },
    }),
  );
  logger.info({ detail: 'audit-prefix-private-suffix / audit-prefix' }, 'audit-prefix-private-suffix');
  expect(JSON.parse(text)).toMatchObject({ detail: '[REDACTED] / [REDACTED]', msg: '[REDACTED]' });
  expect(text).not.toContain('private-suffix');
});

it('trims and deduplicates secrets before applying longest-first redaction', () => {
  let text = '';
  const logger = createHostLogger(
    ['  audit-token  ', 'audit-token', 'audit-token-long'],
    new Writable({
      write(chunk, _encoding, done) {
        text += String(chunk);
        done();
      },
    }),
  );
  logger.info({ detail: 'audit-token-long / audit-token' }, 'audit-token-long');
  expect(text).not.toContain('audit-token');
  expect(text.match(/\[REDACTED\]/g)?.length).toBe(3);
});

it('retains safe diagnostic context while redacting secrets and bounding data', () => {
  let text = '';
  const output = new Writable({
    write(chunk, _encoding, done) {
      text += String(chunk);
      done();
    },
  });
  const logger = createHostLogger(['fixture-api-key'], output);
  logger.info(
    {
      runId: 'run',
      arguments: { password: 'private' },
      headers: { Authorization: 'Bearer credential' },
      long: 'x'.repeat(8000),
    },
    'tool started',
  );
  reportDiagnostic(
    logger,
    new Error('failed with fixture-api-key and Bearer credential'),
    'diagnostic',
    'TOOL_FAILED',
    { runId: 'run', attemptId: 'attempt' },
  );
  const rows = text
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toMatchObject({ arguments: '[REDACTED]', headers: '[REDACTED]' });
  expect(String(rows[0]!.long).length).toBe(4096);
  expect(rows[1]).toMatchObject({
    runId: 'run',
    attemptId: 'attempt',
    diagnosticId: 'diagnostic',
    code: 'TOOL_FAILED',
    errorName: 'Error',
  });
  expect(rows[1]!.stack).toBeTruthy();
  expect(text).not.toContain('fixture-api-key');
  expect(text).not.toContain('credential');
  expect(text).not.toContain('private');
});

it('delivers ToolContext logs and records only a safe diagnostic reference in real SQLite on throw', async () => {
  let text = '';
  const output = new Writable({
    write(chunk, _encoding, done) {
      text += String(chunk);
      done();
    },
  });
  const logger = createHostLogger(['fixture-api-key'], output);
  const fixture = await toolHarness({
    logger,
    bindings: [
      {
        definition: {
          name: 'diagnostic',
          version: '1',
          description: 'diagnostic fixture',
          inputSchema: { type: 'object' },
          source: { kind: 'builtin' },
          effects: 'read',
          supportsIdempotencyKey: false,
          supportsReconcile: false,
          concurrency: 'parallel',
          timeoutMs: 1000,
        },
        handler: {
          async invoke(_input, context) {
            context.logger.info({ arguments: { key: 'fixture-api-key' } }, 'inside tool');
            throw new Error('private tool diagnostic fixture-api-key');
          },
        },
      },
    ],
    calls: [{ name: 'diagnostic', args: '{}' }],
  });
  try {
    await fixture.executor.executeBatch(fixture.input);
    const rows = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(rows[0]).toMatchObject({
      msg: 'inside tool',
      runId: fixture.input.runId,
      turnId: fixture.input.turnId,
      arguments: '[REDACTED]',
    });
    expect(rows[0]!.attemptId).toBeTruthy();
    expect(rows[1]).toMatchObject({ code: 'TOOL_INVOCATION_FAILED', runId: fixture.input.runId });
    expect(rows[1]!.stack).toBeTruthy();
    const events = await fixture.store.readGlobal(
      '0' as import('@saturn-universe/core').EventPosition,
      await fixture.store.head(),
      1000,
    );
    expect(JSON.stringify(events)).not.toContain('private tool diagnostic');
    expect(JSON.stringify(events)).not.toContain('fixture-api-key');
    expect(text).not.toContain('fixture-api-key');
    expect(events.find((event) => event.type === 'tool.call.outcome_unknown')?.payload).toMatchObject({
      reason: expect.stringContaining(String(rows[1]!.diagnosticId)),
    });
  } finally {
    await fixture.close();
  }
});
