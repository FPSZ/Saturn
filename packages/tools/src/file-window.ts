import type { FileHandle } from 'node:fs/promises';

/** Reads up to length bytes at an absolute offset without advancing the handle's cursor. */
export async function readFileWindow(handle: FileHandle, offset: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await handle.read(buffer, read, length - read, offset + read);
    if (!bytesRead) break;
    read += bytesRead;
  }
  return buffer.subarray(0, read);
}
