import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { atomicWriteText } from './config-file.js';

vi.mock('node:crypto', async (original) => {
  const actual = await original<typeof import('node:crypto')>();
  return { ...actual, randomUUID: vi.fn(actual.randomUUID) };
});

const { open, rename, delay } = vi.hoisted(() => ({
  open: vi.fn<typeof import('node:fs/promises').open>(),
  rename: vi.fn<(source: string, target: string) => Promise<void>>(),
  delay: vi.fn<(milliseconds: number) => Promise<void>>(),
}));
vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  open,
  rename,
}));
vi.mock('node:timers/promises', async (original) => ({
  ...(await original<typeof import('node:timers/promises')>()),
  setTimeout: delay,
}));

let root: string;
let target: string;

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  open.mockReset().mockImplementation(actual.open);
  rename.mockReset().mockImplementation((source, destination) => actual.rename(source, destination));
  delay.mockReset().mockResolvedValue(undefined);
  root = await mkdtemp(path.resolve('.tmp/config-file-'));
  target = path.join(root, 'config.toml');
  await writeFile(target, 'original\n');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('leaves an occupied staging path intact when exclusive creation fails', async () => {
  const id = '00000000-0000-4000-8000-000000000001';
  const occupied = `${target}.${id}.tmp`;
  await writeFile(occupied, 'another writer\n');
  vi.mocked(randomUUID).mockReturnValueOnce(id);

  await expect(atomicWriteText(target, 'updated\n', 0o600)).rejects.toMatchObject({ code: 'EEXIST' });
  expect(await readFile(target, 'utf8')).toBe('original\n');
  expect(await readFile(occupied, 'utf8')).toBe('another writer\n');
  expect(rename).not.toHaveBeenCalled();
});

it('cleans incomplete owned staging data and preserves the target on a write failure', async () => {
  const { open: openFile } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const error = Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  open.mockImplementationOnce(async (...args) => {
    const file = await openFile(...args);
    const write = file.writeFile.bind(file);
    vi.spyOn(file, 'writeFile').mockImplementationOnce(async () => {
      await write('partial\n');
      throw error;
    });
    return file;
  });

  await expect(atomicWriteText(target, 'updated\n', 0o600)).rejects.toBe(error);
  expect(await readFile(target, 'utf8')).toBe('original\n');
  expect(await readdir(root)).toEqual(['config.toml']);
  expect(rename).not.toHaveBeenCalled();
});

it('leaves a staging path available to its next owner after publication', async () => {
  const { rename: publish } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  const id = '00000000-0000-4000-8000-000000000001';
  const reused = `${target}.${id}.tmp`;
  vi.mocked(randomUUID).mockReturnValueOnce(id);
  rename.mockImplementationOnce(async (source, destination) => {
    await publish(source, destination);
    await writeFile(source, 'next writer\n', { flag: 'wx' });
  });

  await atomicWriteText(target, 'published\n', 0o600);
  expect(await readFile(target, 'utf8')).toBe('published\n');
  expect(await readFile(reused, 'utf8')).toBe('next writer\n');
});

it.runIf(process.platform === 'win32')('reuses the staged contents after a sharing error', async () => {
  rename.mockRejectedValueOnce(Object.assign(new Error('locked'), { code: 'EPERM' }));
  delay.mockImplementationOnce(async () => expect(await readFile(target, 'utf8')).toBe('original\n'));

  await atomicWriteText(target, 'updated\n', 0o600);

  expect(rename).toHaveBeenCalledTimes(2);
  expect(rename.mock.calls[0]).toEqual(rename.mock.calls[1]);
  expect(delay.mock.calls).toEqual([[25]]);
  expect(await readFile(target, 'utf8')).toBe('updated\n');
  expect(await readdir(root)).toEqual(['config.toml']);
});

it.each(['EPERM', 'EACCES'])('preserves the previous config after a persistent %s error', async (code) => {
  const error = Object.assign(new Error('replace failed'), { code });
  rename.mockRejectedValue(error);

  await expect(atomicWriteText(target, 'failed update\n', 0o600)).rejects.toBe(error);

  const expectedWaits = process.platform === 'win32' && code === 'EPERM' ? [[25], [50], [100], [200]] : [];
  expect(rename).toHaveBeenCalledTimes(1 + expectedWaits.length);
  expect(delay.mock.calls).toEqual(expectedWaits);
  expect(await readFile(target, 'utf8')).toBe('original\n');
  expect(await readdir(root)).toEqual(['config.toml']);
});
import { randomUUID } from 'node:crypto';
