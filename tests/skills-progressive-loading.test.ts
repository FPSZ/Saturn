import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CommandId, EventPosition, RunId, SessionId, WorkspaceId } from '@saturn-universe/core';
import { openSqliteStore } from '@saturn-universe/storage';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeRuntime } from '../apps/runtime-host/src/composition.js';
import * as envProbe from '../apps/runtime-host/src/env-probe.js';
import { formatProviderCatalog, parseProviderCatalog } from '../apps/runtime-host/src/provider-catalog.js';
import { callItem, modelFixture, nativeResponse, textItem } from './fixtures/responses-fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function requestOutputs(body: Record<string, unknown>) {
  return (Array.isArray(body.input) ? body.input : [])
    .filter((item): item is { type: string; call_id: string; output?: string } =>
      Boolean(
        item && typeof item === 'object' && (item as { type?: string }).type === 'function_call_output',
      ),
    )
    .map((item) => [item.call_id, item.output ?? ''] as const);
}

describe('Agent Skills progressive disclosure integration', () => {
  it('injects bounded <available_skills> index, loads SKILL.md and sibling resources via native skill tool, blocks escapes, and respects disabledSkills', async () => {
    const directory = await mkdtemp(path.resolve('.tmp/skills-e2e-'));
    const root = path.join(directory, 'workspace');
    const home = path.join(directory, 'saturn-home');
    const outsideDir = path.join(directory, 'outside');
    await mkdir(path.join(root, '.saturn', 'skills', 'repo-audit', 'references'), { recursive: true });
    await mkdir(path.join(home, 'skills', 'repo-audit'), { recursive: true });
    await mkdir(path.join(home, 'skills', 'user-only'), { recursive: true });
    await mkdir(outsideDir, { recursive: true });

    const outsideSecret = path.join(outsideDir, 'secret.txt');
    await writeFile(outsideSecret, 'TOP_SECRET_NEVER_EXPOSE', 'utf8');
    const projectManifest =
      '---\nname: repo-audit\ndescription: Project audit workflow\n---\n# Project Audit\n' +
      'Project review step\n'.repeat(750) +
      'PROJECT_BODY_TOKEN\n';

    // Project overrides user skill of the same name
    await writeFile(path.join(root, '.saturn', 'skills', 'repo-audit', 'SKILL.md'), projectManifest, 'utf8');
    await writeFile(
      path.join(root, '.saturn', 'skills', 'repo-audit', 'references', 'check.md'),
      '# Reference Check\nREF_TOKEN_OK\n',
      'utf8',
    );
    await writeFile(
      path.join(home, 'skills', 'repo-audit', 'SKILL.md'),
      '---\nname: repo-audit\ndescription: User audit workflow\n---\n# User Audit\nUSER_BODY_TOKEN\n',
      'utf8',
    );
    await writeFile(
      path.join(home, 'skills', 'user-only', 'SKILL.md'),
      '---\nname: user-only\ndescription: User only helper\n---\n# User Only\n',
      'utf8',
    );

    const symlinkTarget = path.join(root, '.saturn', 'skills', 'repo-audit', 'references', 'escape.txt');
    try {
      await symlink(outsideSecret, symlinkTarget, 'file');
    } catch {
      // Fallback on Windows when unprivileged file symlink is disallowed
      await symlink(
        outsideDir,
        path.join(root, '.saturn', 'skills', 'repo-audit', 'references', 'escape-dir'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
    }

    vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
      platform: process.platform,
      arch: process.arch,
      pathSep: path.sep,
      workspaceRoot: root,
      availableReadonlyCommands: [],
      missingReadonlyCommands: [],
      availableRuntimes: [],
      isGitRepo: false,
    });
    vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValue({
      workspaceEntries: [],
      isGitRepo: false,
    });
    vi.stubEnv('SATURN_HOME', home);
    vi.stubEnv('SATURN_SKILL_TEST_KEY', 'test-key');

    const fixture = await modelFixture((body) => {
      const outputs = new Map(requestOutputs(body));
      if (!outputs.has('s-list')) {
        return {
          response: nativeResponse([
            callItem('skill', JSON.stringify({ action: 'list' }), 's-list'),
            callItem('skill', JSON.stringify({ action: 'load', skill: 'repo-audit' }), 's-load'),
            callItem(
              'skill',
              JSON.stringify({ action: 'read_resource', skill: 'repo-audit', path: 'references/check.md' }),
              's-ref',
            ),
            callItem(
              'skill',
              JSON.stringify({ action: 'read_resource', skill: 'repo-audit', path: '../outside/secret.txt' }),
              's-dotdot',
            ),
          ]),
        };
      }
      return { response: nativeResponse([textItem('Done', 'final_answer', 'done')]) };
    });

    const configFile = path.join(home, 'config.toml');
    await writeFile(
      configFile,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'fixture',
          workspace_tools: true,
          profiles: {
            fixture: {
              provider_id: 'fixture',
              revision: '1',
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: 'fixed',
              credential_ref: 'env:SATURN_SKILL_TEST_KEY',
              capabilities: { ...fixture.profile.models.fixed, streaming: false },
            },
          },
        }),
      ),
      'utf8',
    );

    const store = await openSqliteStore({
      filename: path.join(root, 'runtime.sqlite'),
      instanceId: randomUUID(),
    });
    const host = await composeRuntime(store, root, { configFile });
    try {
      await host.recover();
      expect(host.status.discoveredSkills).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: 'repo-audit',
            scope: 'project',
            description: 'Project audit workflow',
          }),
          expect.objectContaining({ name: 'user-only', scope: 'user' }),
        ]),
      );

      const ws = (await host.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command: { type: 'workspace.create', rootUri: pathToFileURL(root).href },
      })) as { workspaceId: WorkspaceId };
      const sess = (await host.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command: { type: 'session.create', workspaceId: ws.workspaceId, title: 'skills' },
      })) as { sessionId: SessionId };

      const run1 = (await host.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command: {
          type: 'run.submit',
          input: {
            workspaceId: ws.workspaceId,
            sessionId: sess.sessionId,
            permissionMode: 'strict',
            content: [{ type: 'text', text: 'Run with skills' }],
          },
        },
      })) as { runId: RunId };

      // Poll until completed
      for (let i = 0; i < 100; i += 1) {
        const details = (await host.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID() as CommandId,
          command: { type: 'run.query', runId: run1.runId },
        })) as {
          status: string;
          tools: { call: { providerCallId: string }; result?: { outcome: unknown } }[];
        };
        if (details.status === 'completed') {
          const byCall = new Map(details.tools.map((t) => [t.call.providerCallId, t.result?.outcome]));
          expect(byCall.get('s-load')).toMatchObject({
            status: 'success',
            data: expect.objectContaining({ skill: 'repo-audit', scope: 'project' }),
          });
          expect(JSON.stringify(byCall.get('s-load'))).toContain('PROJECT_BODY_TOKEN');
          expect(JSON.stringify(byCall.get('s-load'))).not.toContain('USER_BODY_TOKEN');
          expect(JSON.stringify(byCall.get('s-ref'))).toContain('REF_TOKEN_OK');
          expect(byCall.get('s-dotdot')).toMatchObject({
            status: 'error',
            error: expect.objectContaining({ code: 'PATH_TRAVERSAL_DENIED' }),
          });
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }

      // Initial prompt contains <available_skills> index ONLY (no full body / reference)
      const progress = await host.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command: {
          type: 'run.progress',
          runId: run1.runId,
          after: '0' as EventPosition,
          limit: 128,
          interactive: true,
        },
      });
      expect(progress).toMatchObject({
        events: expect.arrayContaining([
          expect.objectContaining({
            type: 'tool.call.settled',
            toolName: 'skill',
            toolBlock: { kind: 'skill', action: 'load', skill: 'repo-audit', lines: 756 },
            toolOutput: projectManifest,
          }),
          expect.objectContaining({
            type: 'tool.call.settled',
            toolName: 'skill',
            toolBlock: { kind: 'skill', action: 'read', skill: 'repo-audit', path: 'references/check.md' },
          }),
          expect.objectContaining({
            type: 'tool.call.settled',
            toolName: 'skill',
            toolBlock: { kind: 'skill', action: 'list', count: 2 },
          }),
        ]),
      });
      const firstInstructions = String(fixture.requests[0]!.body.instructions ?? '');
      expect(firstInstructions).toContain('<available_skills>');
      expect(firstInstructions).toContain('repo-audit [project]: Project audit workflow');
      expect(firstInstructions).toContain('user-only [user]: User only helper');
      expect(firstInstructions).not.toContain('PROJECT_BODY_TOKEN');
      expect(firstInstructions).not.toContain('REF_TOKEN_OK');

      // Second run with disabledSkills omits disabled skill from <available_skills>
      const reqCountBefore = fixture.requests.length;
      const run2 = (await host.handle({
        protocolVersion: 1,
        requestId: randomUUID(),
        commandId: randomUUID() as CommandId,
        command: {
          type: 'run.submit',
          input: {
            workspaceId: ws.workspaceId,
            sessionId: sess.sessionId,
            permissionMode: 'strict',
            config: { disabledSkills: ['user-only'] },
            content: [{ type: 'text', text: 'Second run' }],
          },
        },
      })) as { runId: RunId };
      for (let i = 0; i < 100; i += 1) {
        const details = (await host.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID() as CommandId,
          command: { type: 'run.query', runId: run2.runId },
        })) as { status: string };
        if (details.status === 'completed') break;
        await new Promise((r) => setTimeout(r, 25));
      }
      const secondInstructions = String(fixture.requests[reqCountBefore]!.body.instructions ?? '');
      expect(secondInstructions).toContain('repo-audit [project]');
      expect(secondInstructions).not.toContain('user-only [user]');
    } finally {
      await host.close();
      await store.close();
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('discovers native <available_skills> consistently in both review@1 and default@1 without security skill index', async () => {
    const directory = await mkdtemp(path.resolve('.tmp/skills-review-avail-'));
    const root = path.join(directory, 'workspace');
    const home = path.join(directory, 'saturn-home');
    const agentsHome = path.join(directory, 'agents-home');
    await mkdir(root, { recursive: true });
    await mkdir(path.join(home, 'skills', 'project-review'), { recursive: true });
    await mkdir(path.join(agentsHome, 'skills', 'helper-skill'), { recursive: true });

    await writeFile(
      path.join(home, 'skills', 'project-review', 'SKILL.md'),
      '---\nname: project-review\ndescription: Binary exploitation methodology\n---\n# Saturn Pwn\n',
      'utf8',
    );
    await writeFile(
      path.join(agentsHome, 'skills', 'helper-skill', 'SKILL.md'),
      '---\nname: helper-skill\ndescription: General helper workflow\n---\n# Helper\n',
      'utf8',
    );

    vi.spyOn(envProbe, 'probeHostEnvironment').mockResolvedValue({
      platform: process.platform,
      arch: process.arch,
      pathSep: path.sep,
      workspaceRoot: root,
      availableReadonlyCommands: [],
      missingReadonlyCommands: [],
      availableRuntimes: [],
      isGitRepo: false,
    });
    vi.spyOn(envProbe, 'collectWorkspaceSnapshot').mockResolvedValue({
      workspaceEntries: [],
      isGitRepo: false,
    });
    vi.stubEnv('SATURN_HOME', home);
    vi.stubEnv('SATURN_AGENTS_HOME', agentsHome);
    vi.stubEnv('SATURN_SKILL_TEST_KEY', 'test-key');

    const fixture = await modelFixture(() => ({
      response: nativeResponse([textItem('Done', 'final_answer', 'done')]),
    }));

    const configFile = path.join(home, 'config.toml');
    await writeFile(
      configFile,
      formatProviderCatalog(
        parseProviderCatalog({
          version: 1,
          default_profile: 'fixture',
          workspace_tools: true,
          modes: {
            'review@1': {
              sandbox: { backend: 'host', scope: 'none' },
            },
          },
          profiles: {
            fixture: {
              provider_id: 'fixture',
              revision: '1',
              codec_version: 1,
              base_url: fixture.baseURL,
              model_id: 'fixed',
              credential_ref: 'env:SATURN_SKILL_TEST_KEY',
              capabilities: { ...fixture.profile.models.fixed, streaming: false },
            },
          },
        }),
      ),
      'utf8',
    );

    const runInMode = async (mode: string) => {
      const store = await openSqliteStore({
        filename: path.join(directory, `runtime-${mode.replace('@', '_')}.sqlite`),
        instanceId: randomUUID(),
      });
      const host = await composeRuntime(store, root, { configFile, mode });
      const reqStart = fixture.requests.length;
      try {
        await host.recover();
        const ws = (await host.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID() as CommandId,
          command: { type: 'workspace.create', rootUri: pathToFileURL(root).href },
        })) as { workspaceId: WorkspaceId };
        const sess = (await host.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID() as CommandId,
          command: { type: 'session.create', workspaceId: ws.workspaceId, title: mode },
        })) as { sessionId: SessionId };
        const run = (await host.handle({
          protocolVersion: 1,
          requestId: randomUUID(),
          commandId: randomUUID() as CommandId,
          command: {
            type: 'run.submit',
            input: {
              workspaceId: ws.workspaceId,
              sessionId: sess.sessionId,
              permissionMode: 'full',
              content: [{ type: 'text', text: 'Inspect target' }],
            },
          },
        })) as { runId: RunId };
        for (let i = 0; i < 100; i += 1) {
          const details = (await host.handle({
            protocolVersion: 1,
            requestId: randomUUID(),
            commandId: randomUUID() as CommandId,
            command: { type: 'run.query', runId: run.runId },
          })) as { status: string };
          if (details.status === 'completed') break;
          await new Promise((r) => setTimeout(r, 25));
        }
        return String(fixture.requests[reqStart]!.body.instructions ?? '');
      } finally {
        await host.close();
        await store.close();
      }
    };

    try {
      const reviewInstructions = await runInMode('review@1');
      expect(reviewInstructions).not.toContain('<security_skills_index>');
      const reviewAvailMatch = /<available_skills>[\s\S]*?<\/available_skills>/.exec(reviewInstructions);
      expect(reviewAvailMatch?.[0]).toContain('project-review');
      expect(reviewAvailMatch?.[0]).toContain('helper-skill');

      const defaultInstructions = await runInMode('default@1');
      expect(defaultInstructions).not.toContain('<security_skills_index>');
      const defaultAvailMatch = /<available_skills>[\s\S]*?<\/available_skills>/.exec(defaultInstructions);
      expect(defaultAvailMatch?.[0]).toContain('project-review');
      expect(defaultAvailMatch?.[0]).toContain('helper-skill');
    } finally {
      await fixture.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
