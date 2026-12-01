import path from 'node:path';
import { Server } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  appendFile,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
  copyFile,
  cp,
  mkdir,
  rename,
} from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createCommandHandler } from '@saturn-universe/runtime';
import {
  LocalArtifactStore,
  collectArtifactRefs,
  openSqliteStore,
  restoreSqliteBackup,
} from '@saturn-universe/storage';
import type { ArtifactRef, CommandId, ToolBinding } from '@saturn-universe/core';
import { createHistoryBuilder } from '@saturn-universe/context';
import { responsesCodecs } from '@saturn-universe/model';
import {
  binding as fixtureBinding,
  capabilities as fixtureCapabilities,
  config,
  hash,
} from './fixtures/event-fixtures.js';
import { toolHarness } from './fixtures/tool-fixtures.js';
import { Sqlite } from '../packages/storage/src/driver.js';
import { writeFixtureBackupManifest } from '../packages/storage/test/backup-fixtures.js';

describe('Content-addressed artifacts', { timeout: 15_000 }, () => {
  it('prepares real tool events for storage without opening a model socket', async () => {
    const listen = vi.spyOn(Server.prototype, 'listen');
    const fetch = vi.spyOn(globalThis, 'fetch');
    let fixture: Awaited<ReturnType<typeof toolHarness>> | undefined;
    try {
      fixture = await toolHarness();
      expect(fixture.toolCalls).toMatchObject([
        { providerCallId: 'call_0', toolName: 'counter', arguments: { kind: 'json', value: { delta: 1 } } },
      ]);
      expect(listen).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      listen.mockRestore();
      fetch.mockRestore();
      await fixture?.close();
    }
  });

  it('recognizes only complete refs and recursively collects nested message and data refs', async () => {
    const root = await mkdtemp(path.resolve('.tmp/m3-ref-collector-'));
    const store = new LocalArtifactStore(path.join(root, 'artifacts'));
    const refs = await Promise.all(
      ['user', 'assistant', 'tool', 'data'].map((value) =>
        store.put(new TextEncoder().encode(value), 'application/octet-stream'),
      ),
    );
    expect(collectArtifactRefs({ data: { artifactId: 'business-id' } })).toEqual([]);
    expect(collectArtifactRefs({ data: { sha256: 'arbitrary' } })).toEqual([]);
    let invalidError: unknown;
    try {
      collectArtifactRefs({ artifactId: 'bad', sha256: 'bad', mediaType: 'image/png', byteLength: 1 });
    } catch (error) {
      invalidError = error;
    }
    expect(invalidError).toMatchObject({ code: 'ARTIFACT_REF_INVALID' });
    const collected = collectArtifactRefs({
      userMessage: { role: 'user', content: [{ type: 'image', artifact: refs[0] }] },
      assistantMessage: { role: 'assistant', content: [{ type: 'file', artifact: refs[1] }] },
      toolResult: { outcome: { status: 'success', data: { nested: { artifact: refs[2] } } } },
      data: { artifactId: 'business-id', nested: [refs[3], refs[0]] },
    });
    expect(collected).toHaveLength(4);
    for (const ref of refs) expect(collected).toContainEqual(ref);
  });

  it('does not reject ordinary JSON data during a real backup', async () => {
    for (const data of [{ artifactId: 'business-id' }, { sha256: 'arbitrary' }]) {
      const binding: ToolBinding = {
        definition: {
          name: 'data',
          version: '1',
          description: 'data',
          inputSchema: { type: 'object' },
          source: { kind: 'builtin' },
          effects: 'read',
          supportsIdempotencyKey: false,
          supportsReconcile: false,
          concurrency: 'parallel',
          timeoutMs: 1000,
        },
        handler: {
          async invoke() {
            return { outcome: { status: 'success', content: [], data }, effect: 'none' } as const;
          },
        },
      };
      const fixture = await toolHarness({ bindings: [binding], calls: [{ name: 'data', args: '{}' }] });
      try {
        await fixture.executor.executeBatch(fixture.input);
        await expect(fixture.store.backup(path.join(fixture.root, 'ordinary.sqlite'))).resolves.toBeTruthy();
      } finally {
        await fixture.close();
      }
    }
    const invalidBinding: ToolBinding = {
      definition: {
        name: 'invalid-data',
        version: '1',
        description: 'invalid data',
        inputSchema: { type: 'object' },
        source: { kind: 'builtin' },
        effects: 'read',
        supportsIdempotencyKey: false,
        supportsReconcile: false,
        concurrency: 'parallel',
        timeoutMs: 1000,
      },
      handler: {
        async invoke() {
          return {
            outcome: {
              status: 'success',
              content: [],
              data: { artifactId: 'bad', sha256: 'bad', mediaType: 'image/png', byteLength: 1 },
            },
            effect: 'none',
          } as const;
        },
      },
    };
    const fixture = await toolHarness({
      bindings: [invalidBinding],
      calls: [{ name: 'invalid-data', args: '{}' }],
    });
    try {
      await fixture.executor.executeBatch(fixture.input);
      await expect(fixture.store.backup(path.join(fixture.root, 'invalid.sqlite'))).rejects.toMatchObject({
        code: 'ARTIFACT_REF_INVALID',
      });
    } finally {
      await fixture.close();
    }
  });

  it('keeps metadata variants in one physical bundle and restores both refs', async () => {
    const root = await mkdtemp(path.resolve('.tmp/m3-media-variants-'));
    const dataDir = path.join(root, '.saturn');
    const store = await openSqliteStore({
      filename: path.join(dataDir, 'runtime.sqlite'),
      artifactRoot: path.join(dataDir, 'artifacts'),
      instanceId: 'm3-variants',
    });
    const bytes = new TextEncoder().encode('same bytes');
    const png = await store.artifactStore.put(bytes, 'image/png');
    const file = await store.artifactStore.put(bytes, 'application/octet-stream');
    const other = await store.artifactStore.put(new TextEncoder().encode('different bytes'), 'image/png');
    const handler = createCommandHandler({
      commit: store,
      reader: store,
      receipt: (id, commandHash) => store.receipt(id, commandHash),
      hash,
      now: () => '2026-11-10T00:00:00.000Z',
      id: randomUUID,
      epoch: store.epoch,
      rootUri: pathToFileURL(root).href,
    });
    try {
      const workspace = (await handler.handle(randomUUID() as CommandId, {
        type: 'workspace.create',
        rootUri: pathToFileURL(root).href,
      })) as { workspaceId: string };
      const session = (await handler.handle(randomUUID() as CommandId, {
        type: 'session.create',
        workspaceId: workspace.workspaceId as never,
        title: 'variants',
      })) as { sessionId: string };
      await handler.handle(randomUUID() as CommandId, {
        type: 'run.submit',
        input: {
          workspaceId: workspace.workspaceId as never,
          sessionId: session.sessionId as never,
          content: [
            { type: 'image', artifact: png },
            { type: 'file', artifact: file, name: 'same.bin' },
            { type: 'image', artifact: png },
            { type: 'image', artifact: other },
          ],
          config,
        },
      });
      const backup = path.join(root, 'variants.sqlite');
      const result = await store.backup(backup);
      const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
        artifacts: readonly { artifactId: string; mediaType: string; path: string }[];
      };
      expect(manifest.artifacts).toHaveLength(3);
      expect(manifest.artifacts.filter((item) => item.mediaType === 'image/png')).toHaveLength(2);
      expect(new Set(manifest.artifacts.map((item) => item.path)).size).toBe(2);
      expect((await readdir(path.join(backup + '.artifacts', 'artifacts', 'sha256'))).sort()).toEqual(
        [png.sha256, other.sha256].sort(),
      );
      const restoredRoot = await mkdtemp(path.resolve('.tmp/m3-media-restored-'));
      const destination = path.join(restoredRoot, 'runtime.sqlite');
      await restoreSqliteBackup({
        source: backup,
        destination,
        artifactRoot: path.join(restoredRoot, 'artifacts'),
        instanceId: 'm3-variants-restore',
      });
      const restored = await openSqliteStore({
        filename: destination,
        artifactRoot: path.join(restoredRoot, 'artifacts'),
        instanceId: 'm3-variants-reopen',
      });
      try {
        expect(await restored.artifactStore.read(png)).toEqual(bytes);
        expect(await restored.artifactStore.read(file)).toEqual(bytes);
        expect(await restored.artifactStore.read(other)).toEqual(new TextEncoder().encode('different bytes'));
        const snapshot = await restored.snapshot();
        const main = Object.values(snapshot.state.bindings)[0]!;
        const turn = Object.values(snapshot.state.turns)[0]!;
        const history = createHistoryBuilder({
          hash,
          codecs: responsesCodecs,
          artifactReader: restored.artifactStore,
          counter: {
            async estimate() {
              return { inputTokens: 20, accuracy: 'conservative_estimate' };
            },
          },
        });
        const encoded = await history.build({
          surface: await restored.surfaceReader.read(main.agentSessionId),
          model: config.model,
          binding: { ...fixtureBinding, codecId: 'saturn-responses' },
          capabilities: { ...fixtureCapabilities, images: true, files: true },
          responsesPolicy: config.responses,
          systemPrompt: '',
          tools: [],
          background: [],
          budget: { contextWindow: 32000, maxInputTokens: 30000, outputReserve: 100, safetyMargin: 64 },
          selection: { requiredTurnId: turn.id, relevantTurnIds: [], keepRecentTurns: 8 },
        });
        expect(encoded.status).toBe('ready');
        if (encoded.status === 'ready') {
          const json = JSON.stringify(encoded.responses.fullInput);
          expect(json).toContain('data:image/png;base64,');
          expect(json).toContain('data:application/octet-stream;base64,');
        }
        const local = new LocalArtifactStore(path.join(restoredRoot, 'artifacts'));
        await writeFile(local.pathFor(png), 'SAME BYTES');
        await expect(restored.artifactStore.read(png)).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' });
        await expect(restored.artifactStore.read(file)).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' });
      } finally {
        await restored.close();
      }
      await expect(
        restoreSqliteBackup({
          source: backup,
          destination,
          artifactRoot: path.join(restoredRoot, 'artifacts'),
          instanceId: 'm3-variants-existing',
        }),
      ).rejects.toMatchObject({ code: 'DESTINATION_EXISTS' });
      const originalManifest = await readFile(result.manifestPath);
      const wrongManifest = JSON.parse(originalManifest.toString('utf8')) as { eventCount: number };
      wrongManifest.eventCount += 1;
      await writeFile(result.manifestPath, JSON.stringify(wrongManifest) + '\n', 'utf8');
      const invalidRoot = await mkdtemp(path.resolve('.tmp/m3-media-invalid-'));
      const invalidDestination = path.join(invalidRoot, 'runtime.sqlite');
      await expect(
        restoreSqliteBackup({
          source: backup,
          destination: invalidDestination,
          artifactRoot: path.join(invalidRoot, 'artifacts'),
          instanceId: 'm3-variants-invalid',
        }),
      ).rejects.toMatchObject({ code: 'INVALID_BACKUP' });
      await expect(stat(invalidDestination)).rejects.toThrow();
      expect((await readdir(invalidRoot)).filter((name) => name.startsWith('.saturn-restore-'))).toEqual([]);
      await writeFile(result.manifestPath, originalManifest);
      const artifactPath = path.join(backup + '.artifacts', 'artifacts', 'sha256', png.sha256);
      const originalBytes = await readFile(artifactPath);
      await rm(artifactPath);
      const missingRoot = await mkdtemp(path.resolve('.tmp/m3-media-missing-'));
      await expect(
        restoreSqliteBackup({
          source: backup,
          destination: path.join(missingRoot, 'runtime.sqlite'),
          artifactRoot: path.join(missingRoot, 'artifacts'),
          instanceId: 'm3-variants-missing',
        }),
      ).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });
      expect((await readdir(missingRoot)).filter((name) => name.startsWith('.saturn-restore-'))).toEqual([]);
      await writeFile(artifactPath, originalBytes);
      await writeFile(
        path.join(backup + '.artifacts', 'artifacts', 'sha256', png.sha256),
        'tampered',
        'utf8',
      );
      const failedRoot = await mkdtemp(path.resolve('.tmp/m3-media-failed-'));
      const failedDestination = path.join(failedRoot, 'runtime.sqlite');
      await expect(
        restoreSqliteBackup({
          source: backup,
          destination: failedDestination,
          artifactRoot: path.join(failedRoot, 'artifacts'),
          instanceId: 'm3-variants-failed',
        }),
      ).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' });
      await expect(stat(failedDestination)).rejects.toThrow();
      expect((await readdir(failedRoot)).filter((name) => name.startsWith('.saturn-restore-'))).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('allows text-only tool success without a reader and preserves applied effect on artifact failure', async () => {
    const textBinding: ToolBinding = {
      definition: {
        name: 'text-only',
        version: '1',
        description: 'text',
        inputSchema: { type: 'object' },
        source: { kind: 'builtin' },
        effects: 'read',
        supportsIdempotencyKey: false,
        supportsReconcile: false,
        concurrency: 'parallel',
        timeoutMs: 1000,
      },
      handler: {
        async invoke() {
          return {
            outcome: { status: 'success', content: [{ type: 'text', text: 'ok' }] },
            effect: 'none',
          } as const;
        },
      },
    };
    const textFixture = await toolHarness({
      bindings: [textBinding],
      calls: [{ name: 'text-only', args: '{}' }],
      artifactReader: false,
    });
    try {
      await expect(textFixture.executor.executeBatch(textFixture.input)).resolves.toMatchObject({
        status: 'settled',
      });
      expect(await textFixture.store.toolReader.read(textFixture.toolCalls[0]!.id)).toMatchObject({
        result: { outcome: { status: 'success' } },
      });
    } finally {
      await textFixture.close();
    }
    let ref: ArtifactRef;
    const imageBinding: ToolBinding = {
      definition: { ...textBinding.definition, name: 'image-result' },
      handler: {
        async invoke() {
          return {
            outcome: { status: 'success', content: [{ type: 'image', artifact: ref!, alt: 'image' }] },
            effect: 'applied',
          } as const;
        },
      },
    };
    const imageFixture = await toolHarness({
      bindings: [imageBinding],
      calls: [{ name: 'image-result', args: '{}' }],
      artifactReader: false,
    });
    try {
      ref = await imageFixture.store.artifactStore.put(new TextEncoder().encode('image'), 'image/png');
      await imageFixture.executor.executeBatch(imageFixture.input);
      expect(await imageFixture.store.toolReader.read(imageFixture.toolCalls[0]!.id)).toMatchObject({
        result: { effect: 'applied', outcome: { status: 'error', error: { code: 'UNSUPPORTED_ARTIFACT' } } },
      });
    } finally {
      await imageFixture.close();
    }
  });

  it('stores empty, text and binary content once and rejects tampering and unsafe refs', async () => {
    const root = await mkdtemp(path.resolve('.tmp/m3-artifact-store-'));
    const store = new LocalArtifactStore(path.join(root, 'artifacts'));
    const empty = await store.put(new Uint8Array(), 'application/octet-stream');
    const text = await store.put(new TextEncoder().encode('hello Saturn'), 'text/plain');
    const binary = await store.put(new Uint8Array([0, 1, 255, 3]), 'application/octet-stream');
    expect(empty).toMatchObject({ artifactId: `sha256:${empty.sha256}`, byteLength: 0 });
    expect(text).toMatchObject({
      artifactId: `sha256:${text.sha256}`,
      byteLength: 12,
      mediaType: 'text/plain',
    });
    expect(await store.put(new TextEncoder().encode('hello Saturn'), 'text/plain')).toEqual(text);
    expect(await store.read(binary)).toEqual(new Uint8Array([0, 1, 255, 3]));
    expect(await stat(store.pathFor(text))).toBeTruthy();
    await writeFile(store.pathFor(text), 'tampered', 'utf8');
    await expect(store.read(text)).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' });
    await expect(store.read({ ...binary, artifactId: '../outside' })).rejects.toMatchObject({
      code: 'ARTIFACT_REF_INVALID',
    });
    await expect(
      store.read({ ...binary, sha256: '0'.repeat(64), artifactId: `sha256:${'0'.repeat(64)}` }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_NOT_FOUND' });
  });

  it('backs up only references at head H and restores the database and artifact bundle', async () => {
    const root = await mkdtemp(path.resolve('.tmp/m3-backup-'));
    const dataDir = path.join(root, '.saturn');
    const artifactRoot = path.join(dataDir, 'artifacts');
    let store = await openSqliteStore({
      filename: path.join(dataDir, 'runtime.sqlite'),
      artifactRoot,
      instanceId: 'm3-source',
    });
    const ref = await store.artifactStore.put(new TextEncoder().encode('image bytes'), 'image/png');
    const handler = createCommandHandler({
      commit: store,
      reader: store,
      receipt: (id, commandHash) => store.receipt(id, commandHash),
      hash,
      now: () => '2026-11-10T00:00:00.000Z',
      id: randomUUID,
      epoch: store.epoch,
      rootUri: pathToFileURL(root).href,
    });
    const workspace = (await handler.handle(randomUUID() as CommandId, {
      type: 'workspace.create',
      rootUri: pathToFileURL(root).href,
    })) as { workspaceId: string };
    const session = (await handler.handle(randomUUID() as CommandId, {
      type: 'session.create',
      workspaceId: workspace.workspaceId as never,
      title: 'M3',
    })) as { sessionId: string };
    await handler.handle(randomUUID() as CommandId, {
      type: 'run.submit',
      input: {
        workspaceId: workspace.workspaceId as never,
        sessionId: session.sessionId as never,
        content: [{ type: 'image', artifact: ref }],
        config,
      },
    });
    const future = await store.artifactStore.put(
      new TextEncoder().encode('future'),
      'application/octet-stream',
    );
    const backup = path.join(root, 'backup', 'runtime.sqlite');
    const result = await store.backup(backup);
    const manifest = JSON.parse(await readFile(result.manifestPath, 'utf8')) as {
      artifactCoverage: string;
      artifacts: readonly { artifactId: string }[];
      eventCount: number;
      through: string;
    };
    expect(manifest.artifactCoverage).toBe('complete');
    expect(manifest.artifacts.map((item) => item.artifactId)).toEqual([ref.artifactId]);
    expect(manifest.artifacts.map((item) => item.artifactId)).not.toContain(future.artifactId);
    const sourceSnapshot = await store.snapshot();
    const main = Object.values(sourceSnapshot.state.bindings)[0]!;
    const turn = Object.values(sourceSnapshot.state.turns).find(
      (value) => value.runId === Object.keys(sourceSnapshot.state.runs)[0],
    )!;
    const history = createHistoryBuilder({
      hash,
      codecs: responsesCodecs,
      artifactReader: store.artifactStore,
      counter: {
        async estimate() {
          return { inputTokens: 20, accuracy: 'conservative_estimate' };
        },
      },
    });
    const encoded = await history.build({
      surface: await store.surfaceReader.read(main.agentSessionId),
      model: config.model,
      binding: { ...fixtureBinding, codecId: 'saturn-responses' },
      capabilities: { ...fixtureCapabilities, images: true, files: true },
      responsesPolicy: config.responses,
      systemPrompt: '',
      tools: [],
      background: [],
      budget: { contextWindow: 32000, maxInputTokens: 30000, outputReserve: 100, safetyMargin: 64 },
      selection: { requiredTurnId: turn!.id, relevantTurnIds: [], keepRecentTurns: 8 },
    });
    const firstInput = encoded.status === 'ready' ? encoded.responses.fullInput[0] : undefined;
    const firstContent =
      firstInput &&
      typeof firstInput === 'object' &&
      'content' in firstInput &&
      Array.isArray(firstInput.content)
        ? firstInput.content[0]
        : undefined;
    expect(firstContent).toMatchObject({ type: 'input_image' });
    const restoredRoot = await mkdtemp(path.resolve('.tmp/m3-restored-'));
    const restored = await restoreSqliteBackup({
      source: backup,
      destination: path.join(restoredRoot, '.saturn', 'runtime.sqlite'),
      artifactRoot: path.join(restoredRoot, '.saturn', 'artifacts'),
      instanceId: 'm3-restore',
    });
    expect(restored).toMatchObject({
      through: manifest.through,
      eventCount: manifest.eventCount,
      artifactCoverage: 'complete',
    });
    const restoredStore = await openSqliteStore({
      filename: path.join(restoredRoot, '.saturn', 'runtime.sqlite'),
      artifactRoot: path.join(restoredRoot, '.saturn', 'artifacts'),
      instanceId: 'm3-reopen',
    });
    try {
      expect(await restoredStore.artifactStore.read(ref)).toEqual(new TextEncoder().encode('image bytes'));
      const before = await restoredStore.snapshot();
      await restoredStore.rebuild();
      expect((await restoredStore.snapshot()).state).toEqual(before.state);
    } finally {
      await restoredStore.close();
    }
    const tampered = await mkdtemp(path.resolve('.tmp/m3-tampered-'));
    await writeFile(path.join(backup + '.artifacts', 'artifacts', 'sha256', ref.sha256), 'tampered', 'utf8');
    await expect(
      restoreSqliteBackup({
        source: backup,
        destination: path.join(tampered, 'runtime.sqlite'),
        instanceId: 'm3-tampered',
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_CORRUPT' });
    await store.close();
  });
});

async function backupFixture(rejectRebuild = false) {
  let refs: readonly ArtifactRef[] = [];
  const binding: ToolBinding = {
    definition: {
      name: 'bundle',
      version: '1',
      description: 'bundle',
      inputSchema: { type: 'object' },
      source: { kind: 'builtin' },
      effects: 'read',
      supportsIdempotencyKey: false,
      supportsReconcile: false,
      concurrency: 'parallel',
      timeoutMs: 1000,
    },
    handler: {
      async invoke() {
        return {
          effect: 'none',
          outcome: {
            status: 'success',
            content: [
              { type: 'image', artifact: refs[0]! },
              { type: 'file', artifact: refs[1]!, name: 'same.bin' },
            ],
            data: { nested: { ...refs[1]! } },
          },
        };
      },
    },
  };
  const fixture = await toolHarness({ bindings: [binding], calls: [{ name: 'bundle', args: '{}' }] });
  try {
    const bytes = new TextEncoder().encode('bundle bytes');
    refs = [
      await fixture.store.artifactStore.put(bytes, 'image/png'),
      await fixture.store.artifactStore.put(bytes, 'application/octet-stream'),
    ];
    await fixture.executor.executeBatch(fixture.input);
    if (rejectRebuild) {
      const database = new Sqlite(path.join(fixture.root, 'runtime.sqlite'));
      try {
        database.exec(
          "CREATE TRIGGER reject_restore_rebuild BEFORE INSERT ON checkpoints WHEN NEW.generation>1 BEGIN SELECT RAISE(ABORT,'staging rebuild failure'); END",
        );
      } finally {
        database.close();
      }
    }
    const source = path.join(fixture.root, 'good.sqlite');
    const backup = await fixture.store.backup(source);
    const manifest = JSON.parse(await readFile(backup.manifestPath, 'utf8')) as Record<string, unknown>;
    return { ...fixture, source, manifest, refs };
  } catch (error) {
    await fixture.close();
    throw error;
  }
}

async function variantBackup(
  fixture: Awaited<ReturnType<typeof backupFixture>>,
  changes: Record<string, unknown>,
) {
  const root = await mkdtemp(path.resolve('.tmp/m3-backup-variant-'));
  const source = path.join(root, 'variant.sqlite');
  await copyFile(fixture.source, source);
  await cp(fixture.source + '.artifacts', source + '.artifacts', { recursive: true });
  await writeFixtureBackupManifest(source, {
    ...fixture.manifest,
    ...changes,
  });
  return source;
}

async function expectEmptyRestore(source: string, code?: string) {
  const root = await mkdtemp(path.resolve('.tmp/m3-rejected-restore-'));
  const pending = restoreSqliteBackup({
    source,
    destination: path.join(root, 'runtime.sqlite'),
    artifactRoot: path.join(root, 'artifacts'),
    instanceId: 'failure-check',
  });
  if (code) await expect(pending).rejects.toMatchObject({ code });
  else await expect(pending).rejects.toThrow();
  expect(await readdir(root)).toEqual([]);
}

describe('Backup and restore failure cleanup', () => {
  it('rejects a version 1 references-only backup before artifact resolution', async () => {
    const fixture = await backupFixture();
    try {
      const source = await variantBackup(fixture, {
        version: 1,
        stateDigest: undefined,
        artifactCoverage: 'references_only',
        artifactIds: [fixture.refs[0]!.artifactId],
        artifacts: undefined,
      });
      await expectEmptyRestore(source, 'INVALID_BACKUP');
    } finally {
      await fixture.close();
    }
  });

  it('reports an invalid manifest cursor as an invalid backup', async () => {
    const fixture = await backupFixture();
    try {
      const source = await variantBackup(fixture, { through: '01' });
      await expectEmptyRestore(source, 'INVALID_BACKUP');
    } finally {
      await fixture.close();
    }
  });

  it('restores each complete ToolResult ref and rejects both variants after object tampering', async () => {
    const fixture = await backupFixture();
    try {
      const root = await mkdtemp(path.resolve('.tmp/m3-restored-tools-'));
      const destination = path.join(root, 'runtime.sqlite');
      const artifactRoot = path.join(root, 'artifacts');
      await restoreSqliteBackup({
        source: fixture.source,
        destination,
        artifactRoot,
        instanceId: 'restored-tool-results',
      });
      const restored = await openSqliteStore({
        filename: destination,
        artifactRoot,
        instanceId: 'read-restored-tools',
      });
      try {
        const call = await restored.toolReader.read(fixture.toolCalls[0]!.id);
        expect(call.result?.outcome.status).toBe('success');
        if (call.result?.outcome.status !== 'success') throw new Error('missing restored tool result');
        const content = call.result.outcome.content;
        expect(content).toHaveLength(2);
        for (const part of content)
          if (part.type !== 'text')
            expect(await restored.artifactStore.read(part.artifact)).toEqual(
              new TextEncoder().encode('bundle bytes'),
            );
        const local = new LocalArtifactStore(artifactRoot);
        await writeFile(local.pathFor(fixture.refs[0]!), 'BUNDLE BYTES');
        for (const part of content)
          if (part.type !== 'text')
            await expect(restored.artifactStore.read(part.artifact)).rejects.toMatchObject({
              code: 'ARTIFACT_CORRUPT',
            });
      } finally {
        await restored.close();
      }
    } finally {
      await fixture.close();
    }
  });

  it('checks byteLength for every metadata variant before publishing a backup', async () => {
    let ref: ArtifactRef;
    const binding: ToolBinding = {
      definition: {
        name: 'data-ref',
        version: '1',
        description: 'data refs',
        inputSchema: { type: 'object' },
        source: { kind: 'builtin' },
        effects: 'read',
        supportsIdempotencyKey: false,
        supportsReconcile: false,
        concurrency: 'parallel',
        timeoutMs: 1000,
      },
      handler: {
        async invoke() {
          return {
            effect: 'none',
            outcome: {
              status: 'success',
              content: [],
              data: [{ ...ref! }, { ...ref!, mediaType: 'text/plain', byteLength: 999 }],
            },
          };
        },
      },
    };
    const fixture = await toolHarness({ bindings: [binding], calls: [{ name: 'data-ref', args: '{}' }] });
    try {
      ref = await fixture.store.artifactStore.put(
        new TextEncoder().encode('bytes'),
        'application/octet-stream',
      );
      await fixture.executor.executeBatch(fixture.input);
      const root = await mkdtemp(path.resolve('.tmp/m3-bad-variant-'));
      await expect(fixture.store.backup(path.join(root, 'runtime.sqlite'))).rejects.toMatchObject({
        code: 'ARTIFACT_CORRUPT',
      });
      expect(await readdir(root)).toEqual([]);
    } finally {
      await fixture.close();
    }
  });

  for (const failure of [
    'marker-missing',
    'marker-hash',
    'manifest-hash',
    'database-hash',
    'database-bytes',
    'missing-artifact',
    'tampered-artifact',
    'references',
    'metadata-variant',
    'event-count',
    'through',
    'state-digest-missing',
    'state-digest',
  ] as const) {
    it(`rejects ${failure} with no published database, artifacts or staging workspace`, async () => {
      const fixture = await backupFixture();
      try {
        const entries = fixture.manifest.artifacts as Record<string, unknown>[];
        const changes: Record<string, unknown> =
          failure === 'database-hash'
            ? { databaseSha256: '0'.repeat(64) }
            : failure === 'references'
              ? { artifacts: entries.slice(0, 1) }
              : failure === 'metadata-variant'
                ? {
                    artifacts: entries.map((entry, index) =>
                      index ? { ...entry, mediaType: 'text/plain' } : entry,
                    ),
                  }
                : failure === 'event-count'
                  ? { eventCount: Number(fixture.manifest.eventCount) + 1 }
                  : failure === 'through'
                    ? { through: '0' }
                    : failure === 'state-digest-missing'
                      ? { stateDigest: undefined }
                      : failure === 'state-digest'
                        ? { stateDigest: '0'.repeat(64) }
                        : {};
        const source = await variantBackup(fixture, changes);
        if (failure === 'marker-missing') await rename(source + '.complete', source + '.marker-evidence');
        if (failure === 'marker-hash')
          await writeFile(
            source + '.complete',
            JSON.stringify({ version: 1, manifestSha256: '0'.repeat(64) }),
          );
        if (failure === 'manifest-hash')
          await writeFile(source + '.manifest.json', JSON.stringify({ ...fixture.manifest, eventCount: 0 }));
        if (failure === 'database-bytes') await appendFile(source, Buffer.from([0xff]));
        const object = path.join(source + '.artifacts', 'artifacts', 'sha256', fixture.refs[0]!.sha256);
        if (failure === 'missing-artifact') await rename(object, object + '.missing-evidence');
        if (failure === 'tampered-artifact') await writeFile(object, 'BUNDLE BYTES');
        const code =
          failure === 'missing-artifact'
            ? 'ARTIFACT_NOT_FOUND'
            : failure === 'tampered-artifact'
              ? 'ARTIFACT_CORRUPT'
              : 'INVALID_BACKUP';
        await expectEmptyRestore(source, code);
      } finally {
        await fixture.close();
      }
    });
  }

  it('cleans staging after a real SQLite projection rebuild failure', async () => {
    const fixture = await backupFixture(true);
    try {
      await expectEmptyRestore(fixture.source);
    } finally {
      await fixture.close();
    }
  });

  it('preserves existing destination files and artifact directories', async () => {
    const fixture = await backupFixture();
    try {
      const root = await mkdtemp(path.resolve('.tmp/m3-existing-restore-'));
      const destination = path.join(root, 'runtime.sqlite');
      await writeFile(destination, 'user database');
      await mkdir(path.join(root, 'artifacts'));
      await writeFile(path.join(root, 'artifacts', 'user.txt'), 'user artifact');
      await expect(
        restoreSqliteBackup({ source: fixture.source, destination, instanceId: 'existing' }),
      ).rejects.toMatchObject({ code: 'DESTINATION_EXISTS' });
      expect(await readFile(destination, 'utf8')).toBe('user database');
      expect(await readFile(path.join(root, 'artifacts', 'user.txt'), 'utf8')).toBe('user artifact');
      expect((await readdir(root)).sort()).toEqual(['artifacts', 'runtime.sqlite']);
    } finally {
      await fixture.close();
    }
  });

  it('rolls back the first backup files when the NTFS manifest publication fails', async () => {
    const fixture = await backupFixture();
    try {
      const root = await mkdtemp(path.resolve('.tmp/m3-backup-publish-failure-'));
      // The database and artifact names fit NTFS; the manifest component exceeds 255 characters.
      const destination = path.join(root, 'b'.repeat(244));
      await expect(fixture.store.backup(destination)).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
      await expect(stat(destination)).rejects.toThrow();
    } finally {
      await fixture.close();
    }
  });

  it('rolls back published artifacts when the final database publication fails', async () => {
    const fixture = await backupFixture();
    try {
      const root = await mkdtemp(path.resolve('.tmp/m3-restore-publish-failure-'));
      await expect(
        restoreSqliteBackup({
          source: fixture.source,
          destination: path.join(root, 'd'.repeat(256)),
          artifactRoot: path.join(root, 'artifacts'),
          instanceId: 'late-publication',
        }),
      ).rejects.toThrow();
      expect(await readdir(root)).toEqual([]);
    } finally {
      await fixture.close();
    }
  });
});
