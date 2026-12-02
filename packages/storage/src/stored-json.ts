import { constants as bufferLimits } from 'node:buffer';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

// The encoded columns hold JSON objects. A tagged JSON string is disjoint from
// those objects and still satisfies the SQLite json_valid checks.
export const largeJsonBytes = 1024;
const params = { [constants.ZSTD_c_checksumFlag]: 1 };
const prefix = '"zstd1:';
export function packStoredJson(text: string): string {
  if (Buffer.byteLength(text) < largeJsonBytes || !text.startsWith('{')) return text;
  const input = Buffer.from(text);
  const compressed = compressStoredJson(input);
  if (prefix.length + 4 * Math.ceil(compressed.length / 3) + 1 >= input.length) return text;
  return prefix + compressed.toString('base64') + '"';
}

export function unpackStoredJson(text: string): string {
  if (!text.startsWith(prefix)) return text;
  return decompressStoredJson(Buffer.from(text.slice(prefix.length, -1), 'base64')).toString('utf8');
}

export function compressStoredJson(input: Buffer): Buffer {
  return zstdCompressSync(input, { params });
}

export function decompressStoredJson(compressed: Buffer): Buffer {
  return zstdDecompressSync(compressed, { maxOutputLength: 3 * bufferLimits.MAX_STRING_LENGTH });
}
