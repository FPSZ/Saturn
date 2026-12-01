import { constants as bufferLimits } from 'node:buffer';
import { constants, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

// The encoded columns hold JSON objects. A tagged JSON string is disjoint from
// those objects and still satisfies the SQLite json_valid checks.
const params = { [constants.ZSTD_c_checksumFlag]: 1 };
const prefix = '"zstd1:';
export function packStoredJson(text: string): string {
  if (Buffer.byteLength(text) < 1024 || !text.startsWith('{')) return text;
  const input = Buffer.from(text);
  const compressed = zstdCompressSync(input, { params });
  if (prefix.length + 4 * Math.ceil(compressed.length / 3) + 1 >= input.length) return text;
  return prefix + compressed.toString('base64') + '"';
}

export function unpackStoredJson(text: string): string {
  if (!text.startsWith(prefix)) return text;
  return zstdDecompressSync(Buffer.from(text.slice(prefix.length, -1), 'base64'), {
    maxOutputLength: 3 * bufferLimits.MAX_STRING_LENGTH,
  }).toString('utf8');
}
