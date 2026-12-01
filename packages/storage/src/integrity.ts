import { createHash } from 'node:crypto';
import { canonicalJson } from '@saturn-universe/core';

export function canonicalDigest(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
