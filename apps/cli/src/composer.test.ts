import { expect, it } from 'vitest';
import { resolvePaletteState } from './composer.js';

it('keeps all matching slash commands and argument options available for navigation', () => {
  const options = Array.from({ length: 25 }, (_, index) => ({ value: `option-${index}`, summary: '' }));
  const commands = options.map(({ value }) => ({ command: '/' + value, summary: '' }));
  const hints = [{ command: '/list', summary: '', argOptions: () => options }, ...commands];
  const context = { skillRefs: [] };
  expect(resolvePaletteState('/', hints, context)).toMatchObject({
    kind: 'commands',
    items: [expect.objectContaining({ command: '/list' }), ...commands],
  });
  expect(resolvePaletteState('/list ', hints, context)).toMatchObject({ kind: 'args', options });
});
