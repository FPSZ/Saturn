import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { maxProcessOutputBytes, maxProcessOutputSpillBytes, ProcessOutput } from './process-output.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

describe('ProcessOutput', () => {
  it('caps spill files and marks output that exceeded the spill limit', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'saturn-process-output-'));
    tempDirs.push(root);
    const output = new ProcessOutput(root, ['spill-limit']);

    await output.append(Buffer.alloc(maxProcessOutputBytes + 1, 0x41), 0);
    await output.append(Buffer.alloc(maxProcessOutputSpillBytes + 1, 0x42), 0);
    const capture = await output.finish();

    expect(capture.spillLimitExceeded).toBe(true);
    expect(capture.spillError).toBeUndefined();
    const spillDirectory = path.join(root, '.saturn', 'tmp');
    const files = await readdir(spillDirectory);
    expect(files).toHaveLength(1);
    await expect(stat(path.join(spillDirectory, files[0]!))).resolves.toMatchObject({
      size: maxProcessOutputSpillBytes,
    });
  });
});
