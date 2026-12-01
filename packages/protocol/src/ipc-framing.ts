export const maxFrameBytes = 8 * 1024 * 1024;
const delimiter = '\n';
export const maxReplyBodyBytes = maxFrameBytes - Buffer.byteLength(delimiter);

export function encodeIpcFrame(value: unknown): string {
  return JSON.stringify(value) + delimiter;
}

export class IpcFrameReader {
  private buffer = '';

  constructor(private readonly maxBodyBytes: number) {}

  append(chunk: string): void {
    this.buffer += chunk;
  }

  // Undefined means incomplete. Null means oversized.
  take(): string | undefined | null {
    const end = this.buffer.indexOf(delimiter);
    const body = end < 0 ? this.buffer : this.buffer.slice(0, end);
    if (Buffer.byteLength(body) > this.maxBodyBytes) {
      this.buffer = '';
      return null;
    }
    if (end < 0) return undefined;
    this.buffer = this.buffer.slice(end + delimiter.length);
    return body;
  }
}
