import { randomUUID } from 'node:crypto';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const windowsReplaceRetryMs = [25, 50, 100, 200] as const;

async function replaceConfigFile(temporary: string, target: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(temporary, target);
      return;
    } catch (error) {
      const wait = windowsReplaceRetryMs[attempt];
      // A Windows reader can briefly prevent replacing the target file.
      if (
        process.platform !== 'win32' ||
        (error as NodeJS.ErrnoException).code !== 'EPERM' ||
        wait === undefined
      ) {
        throw error;
      }
      await delay(wait);
    }
  }
}

export async function atomicWriteText(target: string, data: string, mode: number): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.tmp`;
  const file = await open(temporary, 'wx', mode);
  try {
    try {
      await file.writeFile(data, 'utf8');
      if (process.platform !== 'win32') await file.chmod(mode);
    } finally {
      await file.close();
    }
    await replaceConfigFile(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
