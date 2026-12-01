import { beforeEach, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { LocalArtifactStore, publishArtifactDirectory } from './artifacts.js';

vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) };
});

const { rename, delay } = vi.hoisted(() => ({
  rename: vi.fn<(source: string, destination: string) => Promise<void>>(),
  delay: vi.fn<(milliseconds: number) => Promise<void>>(),
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  rename,
}));
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:timers/promises')>()),
  setTimeout: delay,
}));

beforeEach(() => {
  rename.mockReset();
  delay.mockReset();
  delay.mockResolvedValue(undefined);
});

function fsError(code: string) {
  return Object.assign(new Error(code), { code });
}

it('leaves an occupied object staging path intact when exclusive creation fails', async () => {
  const root = await mkdtemp(path.resolve('.tmp/artifact-publication-'));
  const store = new LocalArtifactStore(root);
  const id = '00000000-0000-4000-8000-000000000001';
  const occupiedName = `.tmp-${id}`;
  const occupied = path.join(store.objectsRoot, occupiedName);
  await mkdir(store.objectsRoot);
  await writeFile(occupied, 'another writer\n');
  vi.mocked(randomUUID).mockReturnValueOnce(id);

  await expect(store.put(Buffer.from('artifact content'), 'text/plain')).rejects.toMatchObject({
    code: 'ARTIFACT_WRITE_FAILED',
  });
  expect(await readFile(occupied, 'utf8')).toBe('another writer\n');
  expect(await readdir(store.objectsRoot)).toEqual([occupiedName]);
  expect(rename).not.toHaveBeenCalled();
});

it('leaves a reused object staging path with its next owner after publication', async () => {
  const { rename: publish } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const root = await mkdtemp(path.resolve('.tmp/artifact-publication-'));
  const store = new LocalArtifactStore(root);
  const id = '00000000-0000-4000-8000-000000000001';
  const reused = path.join(store.objectsRoot, `.tmp-${id}`);
  vi.mocked(randomUUID).mockReturnValueOnce(id);
  rename.mockImplementationOnce(async (source, destination) => {
    await publish(source, destination);
    await writeFile(source, 'next writer\n', { flag: 'wx' });
  });

  const bytes = new TextEncoder().encode('artifact content');
  const ref = await store.put(bytes, 'text/plain');
  expect(await store.read(ref)).toEqual(bytes);
  expect(await readFile(reused, 'utf8')).toBe('next writer\n');
});

it.runIf(process.platform === 'win32')('retries a Windows sharing error and bounds the wait', async () => {
  const root = await mkdtemp(path.resolve('.tmp/artifact-publication-'));
  const destination = path.join(root, 'published');
  const source = path.join(root, 'staged');
  const error = fsError('EPERM');
  rename.mockRejectedValueOnce(error).mockResolvedValueOnce(undefined);

  await publishArtifactDirectory(source, destination);
  expect(rename.mock.calls).toEqual([
    [source, destination],
    [source, destination],
  ]);
  expect(delay.mock.calls).toEqual([[25]]);

  rename.mockClear();
  delay.mockClear();
  rename.mockRejectedValue(error);
  await expect(publishArtifactDirectory(source, destination)).rejects.toBe(error);
  expect(rename).toHaveBeenCalledTimes(5);
  expect(delay.mock.calls).toEqual([[25], [50], [100], [200]]);
});

it.runIf(process.platform === 'win32')(
  'stops when another writer creates the destination during a wait',
  async () => {
    const root = await mkdtemp(path.resolve('.tmp/artifact-publication-'));
    const destination = path.join(root, 'published');
    const error = fsError('EPERM');
    rename.mockRejectedValue(error);
    delay.mockImplementationOnce(() => mkdir(destination));

    await expect(publishArtifactDirectory(path.join(root, 'staged'), destination)).rejects.toBe(error);
    expect(rename).toHaveBeenCalledOnce();
    expect(delay).toHaveBeenCalledOnce();
  },
);

it('propagates other filesystem errors without retrying', async () => {
  const error = fsError('EACCES');
  rename.mockRejectedValue(error);
  await expect(publishArtifactDirectory('staged', 'published')).rejects.toBe(error);
  expect(rename).toHaveBeenCalledOnce();
  expect(delay).not.toHaveBeenCalled();
});

it.skipIf(process.platform === 'win32')(
  'leaves EPERM handling outside Windows to the operating system',
  async () => {
    const error = fsError('EPERM');
    rename.mockRejectedValue(error);
    await expect(publishArtifactDirectory('staged', 'published')).rejects.toBe(error);
    expect(rename).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  },
);
