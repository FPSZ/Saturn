import { expect, it } from 'vitest';
import { redactExportValue } from './redaction.js';

it('redacts explicit secrets in object keys, values, and their encoded forms', () => {
  const secret = 'private fixture"';
  const escaped = JSON.stringify(secret).slice(1, -1);
  const encoded = encodeURIComponent(secret);
  expect(redactExportValue({ [secret]: [secret, escaped, encoded], note: 'keep' }, [secret])).toEqual({
    '[REDACTED]': ['[REDACTED]', '[REDACTED]', '[REDACTED]'],
    note: 'keep',
  });
});
