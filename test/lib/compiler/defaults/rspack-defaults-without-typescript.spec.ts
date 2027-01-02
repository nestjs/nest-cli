import { expect, it, vi } from 'vitest';

vi.mock('typescript', () => {
  throw new Error('TypeScript 6 is not installed');
});

it('needs no classic TypeScript', async () => {
  const { rspackDefaultsFactory } =
    await import('../../../../lib/compiler/defaults/rspack-defaults.js');
  expect(rspackDefaultsFactory).toBeTypeOf('function');
});
