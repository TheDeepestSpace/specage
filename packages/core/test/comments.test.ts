import { describe, it, expect } from 'vitest';

import { assertAppendOnly } from '../src/comments.js';
describe('assertAppendOnly', () => {
  const th = (id: string, n = 1) =>
    ({ id, comments: Array.from({ length: n }, () => ({})) }) as any;
  it('allows growth, rejects dropped threads or comments', () => {
    expect(() => assertAppendOnly([th('t-1')], [th('t-1', 2), th('t-2')])).not.toThrow();
    expect(() => assertAppendOnly([th('t-1'), th('t-2')], [th('t-1')])).toThrow(/t-2/);
    expect(() => assertAppendOnly([th('t-1', 2)], [th('t-1')])).toThrow(/comments/);
    expect(() => assertAppendOnly([th('t-1')], [])).toThrow(/drop/);
  });
});
