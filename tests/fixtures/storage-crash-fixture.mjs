import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { openSqliteStore } from '@saturn-universe/storage';
import { createCommandHandler, createRuntimeJournal } from '@saturn-universe/runtime';
import { config, hash } from './event-fixtures.ts';

const root = process.argv[2];
if (!root || !process.send) throw new Error('Run through the crash recovery test with an output directory');
const filename = path.join(root, 'runtime.sqlite');
const store = await openSqliteStore({ filename, instanceId: randomUUID(), checkpointInterval: 4 });
const deps = {
  reader: store,
  commit: store,
  receipt: (id, digest) => store.receipt(id, digest),
  epoch: store.epoch,
  stateReader: store.stateReader,
  now: () => '2026-11-10T00:00:00Z',
  id: randomUUID,
  hash,
  rootUri: root,
};
const handler = createCommandHandler(deps);
const journal = createRuntimeJournal(deps);
const workspace = await handler.handle(randomUUID(), { type: 'workspace.create', rootUri: root });
const session = await handler.handle(randomUUID(), {
  type: 'session.create',
  workspaceId: workspace.workspaceId,
  title: 'Crash fixture',
});
const task = await handler.handle(randomUUID(), {
  type: 'run.submit',
  input: {
    workspaceId: workspace.workspaceId,
    sessionId: session.sessionId,
    content: [{ type: 'text', text: 'Crash tail' }],
    config,
  },
});
const { route } = await store.environmentReader.load(task.runId);
await journal.append(randomUUID(), [
  journal.event(
    'run.started',
    { kind: 'run', workspaceId: route.workspaceId, sessionId: route.sessionId, runId: route.runId },
    { startedAt: deps.now() },
  ),
  journal.event('turn.started', route, { turnId: task.turnId, startedAt: deps.now() }),
]);
const snapshot = await store.snapshot();
const Database = createRequire(import.meta.url)('better-sqlite3');
const db = new Database(filename, { readonly: true });
const checkpoint = db
  .prepare('SELECT CAST(through_position AS TEXT) cursor FROM checkpoints WHERE generation=?')
  .get(snapshot.generation).cursor;
db.close();
process.send({
  runId: task.runId,
  through: snapshot.state.through,
  checkpoint,
  generation: snapshot.generation,
  digest: hash(snapshot.state),
});
// The parent terminates this process without close(), leaving a committed WAL tail.
setInterval(() => {}, 1000);
