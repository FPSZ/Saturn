import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { fixtureProcessEnvironment, listenLoopbackFixture } from './fixtures/fixture-server.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

const { startHost } = await import(
  pathToFileURL(path.resolve('tests/fixtures/host-process-fixture.mjs')).href
);
const { invokeCli } = await import(
  pathToFileURL(path.resolve('tests/fixtures/cli-process-fixture.mjs')).href
);

const { respond } = await import(pathToFileURL(path.resolve('tests/fixtures/mcp-ledger.mjs')).href);

it.each(['stdio', 'http'])(
  'preserves the selected extensions and requires an independent %s write approval across restart',
  async (transport) => {
    const root = await mkdtemp(path.resolve('.tmp/m6-cli-'));
    const config = path.join(root, '.saturn/config.toml');
    const ledger = path.join(root, 'ledger.txt');
    const skill = path.join(root, 'skills', 'qa', 'SKILL.md');
    const fixture = await modelFixture((_body, index) => ({
      response: nativeResponse([
        index ? textItem('Done') : callItem('mcp_ledger_record', '{"message":"approved"}'),
      ]),
    }));
    const env = { ...fixtureProcessEnvironment(), M6_TEST_KEY: 'local-fixture' };
    const cli = (...args: string[]) => invokeCli(root, args, env);
    const children = new Set();
    let host: ReturnType<typeof startHost> | undefined;
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const reply = await respond(JSON.parse(raw), ledger);
      if (!reply) {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    });
    try {
      await mkdir(path.dirname(config));
      await mkdir(path.dirname(skill), { recursive: true });
      await writeFile(
        skill,
        '---\nname: qa\ndescription: Accept fixture results\n---\nUse QA instruction alpha.\n',
      );
      const catalog = parseProviderCatalog({
        version: 1,
        default_profile: 'fixture',
        counter: { approval: 'allow' },
        profiles: {
          fixture: {
            provider_id: 'fixture',
            revision: '1',
            codec_version: 1,
            base_url: fixture.baseURL,
            model_id: 'fixed',
            credential_ref: 'env:M6_TEST_KEY',
            capabilities: fixture.profile.models.fixed,
          },
        },
        mcp_servers: {
          ledger:
            transport === 'http'
              ? {
                  transport,
                  url: 'http://127.0.0.1:' + (await listenLoopbackFixture(server)).port + '/mcp',
                  tools: ['record'],
                }
              : {
                  transport: 'stdio',
                  command: process.execPath,
                  args: [path.resolve('tests/fixtures/mcp-ledger.mjs'), ledger],
                  tools: ['record'],
                },
        },
        modes: { 'audit@1': { instructions: 'Audit mode alpha.', allowed_tools: ['mcp_ledger_record'] } },
        skills: { 'qa@1': { path: 'skills/qa/SKILL.md' } },
      });
      await writeFile(config, formatProviderCatalog(catalog));
      host = startHost(root, config, env, children, ['--mode', 'audit@1']);
      await host.ready;
      const submit = await cli(
        'submit',
        '--text',
        'Record the approval.',
        '--mode',
        'audit@1',
        '--skill',
        'qa@1',
      );
      expect(submit.frames[0]).toMatchObject({ ok: true });
      const { runId } = submit.frames[0].result;
      const observe = () => cli('attach', runId, '--reconnect', '--poll-ms', '30', '--timeout-ms', '20000');
      expect((await observe()).frames.at(-1)?.result.status).toBe('paused');
      const first = fixture.requests[0]!.body;
      expect((first.tools as { name: string }[]).map((tool) => tool.name)).toEqual(['mcp_ledger_record']);
      expect(JSON.stringify(first)).toContain('Audit mode alpha.');
      expect(JSON.stringify(first)).toContain('QA instruction alpha');
      const pending = (await cli('query', runId)).frames[0].result.tools[0];
      expect(pending.approval.status).toBe('pending');
      await expect(readFile(ledger)).rejects.toHaveProperty('code', 'ENOENT');
      await cli('shutdown');
      await host.exited;
      await writeFile(skill, 'Changed after the Run was admitted.');
      host = startHost(root, config, env, children, ['--mode', 'audit@1']);
      await host.ready;
      const approved = await cli(
        'approval',
        runId,
        '--tool-call',
        pending.call.id,
        '--approval',
        pending.approval.request.approvalId,
        '--approve',
      );
      expect(approved.frames[0]).toMatchObject({ ok: true });
      expect((await observe()).frames.at(-1)?.result.status).toBe('completed');
      expect(await readFile(ledger, 'utf8')).toBe('approved\n');
      const next = JSON.stringify(fixture.requests[1]!.body);
      expect(next).toContain('QA instruction alpha');
      expect(next).not.toContain('Changed after the Run');
      expect(next).toContain('Ledger saved');
    } finally {
      if (host && host.child.exitCode === null && host.child.signalCode === null) {
        host.child.kill();
        await host.exited;
      }
      await fixture.close();
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  60000,
);
