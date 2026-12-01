import { expect, it } from 'vitest';
import { credentialRefSchema, parseDotenvText, providerIdSchema } from './index.js';

it('validates layered provider identifiers with the existing length and separators', () => {
  expect(providerIdSchema.parse('A-proxy_2')).toBe('A-proxy_2');
  expect(providerIdSchema.safeParse('a'.repeat(197)).success).toBe(true);
  for (const invalid of ['', 'a'.repeat(198), 'a--b', 'a ', '-a', 'a/b', undefined]) {
    expect(providerIdSchema.safeParse(invalid).success, String(invalid)).toBe(false);
  }
});

it('accepts the same environment key grammar in references and credential entries', () => {
  for (const key of ['MODEL_KEY', '_secret2', 'mixedCase3']) {
    expect(credentialRefSchema.parse(`env:${key}`)).toBe(`env:${key}`);
    expect(parseDotenvText(`${key}=fixture-value`).get(key)).toBe('fixture-value');
  }
  for (const key of ['3KEY', 'HAS-DASH', 'HAS.PERIOD', '']) {
    expect(credentialRefSchema.safeParse(`env:${key}`).success).toBe(false);
    expect(() => parseDotenvText(`${key}=fixture-value`)).toThrow();
  }
  expect(credentialRefSchema.safeParse('fixture-value').success).toBe(false);
});
