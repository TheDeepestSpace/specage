import { EditorState } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { WRAP_COLUMN, rewrap, wrapLine } from '../src/linewrap.js';
import { vimExt } from '../src/vimext.js';

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(' ');

describe('wrapLine', () => {
  it('leaves short lines alone', () => {
    expect(wrapLine('short statement;')).toEqual(['short statement;']);
  });
  it('wraps a long statement with back-slashes and indents continuations', () => {
    const out = wrapLine(`  ${words(30)}`);
    expect(out.length).toBeGreaterThan(1);
    for (const l of out.slice(0, -1)) {
      expect(l.endsWith(' \\')).toBe(true);
      expect(l.length).toBeLessThanOrEqual(WRAP_COLUMN);
    }
    expect(out[1]!.startsWith('    ')).toBe(true);
    expect(out.map((l) => l.replace(/ \\$/, '').trim()).join(' ')).toBe(words(30));
  });
  it('wraps directives the same way', () => {
    const out = wrapLine(`!constraint ${words(30)}`);
    expect(out[0]!.endsWith(' \\')).toBe(true);
  });
  it('wraps comments with # not back-slashes', () => {
    const out = wrapLine(`# ${words(30)}`);
    expect(out.length).toBeGreaterThan(1);
    for (const l of out) {
      expect(l.startsWith('# ')).toBe(true);
      expect(l.endsWith('\\')).toBe(false);
      expect(l.length).toBeLessThanOrEqual(WRAP_COLUMN);
    }
  });
  it('leaves an overlong token alone', () => {
    const t = 'x'.repeat(150);
    expect(wrapLine(t)).toEqual([t]);
  });
  it('never breaks inside quotes or after an escape', () => {
    const q = `"${'a b '.repeat(30)}"`;
    expect(wrapLine(`${q} tail`).join('')).toContain(q);
    const out = wrapLine(`${'a'.repeat(97)}\\; tail more`);
    expect(out[0]).toBe(`${'a'.repeat(97)}\\; \\`);
  });
});

describe('rewrap', () => {
  it('re-joins and re-wraps a continued statement', () => {
    const doc = ['first \\', `  ${words(30)} \\`, '  end;', 'other;'].join('\n');
    const state = EditorState.create({ doc });
    const r = rewrap(state, 2)!;
    expect(r.from).toBe(0);
    expect(r.insert.split('\n').every((l) => l.length <= WRAP_COLUMN)).toBe(true);
    expect(r.insert).toContain('end;');
    expect(r.insert).not.toContain('other');
  });
  it('returns null when already wrapped', () => {
    expect(rewrap(EditorState.create({ doc: 'short' }), 1)).toBeNull();
  });
});

describe('wiring', () => {
  it('auto-wrap is part of vimExt()', () => {
    expect(vimExt().length).toBe(4);
  });
});
