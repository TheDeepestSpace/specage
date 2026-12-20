import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { WRAP_COLUMN, rewrap, rewrapCurrent, vimAutoWrap, wrapLine } from '../src/linewrap.js';
import { vimExt } from '../src/vimext.js';

const insertMode = { value: true };
vi.mock('@replit/codemirror-vim', async (orig) => ({
  ...(await orig<object>()),
  getCM: () => ({ state: { vim: { insertMode: insertMode.value } } }),
}));

/** Minimal view stand-in: real state, dispatch applies the transaction spec. */
function fakeView(doc: string, head = doc.length) {
  const view = {
    state: EditorState.create({ doc, selection: { anchor: head }, extensions: vimAutoWrap }),
    dispatch(spec: Parameters<EditorState['update']>[0]) {
      view.state = view.state.update(spec).state;
    },
  };
  return view;
}
const type = (view: ReturnType<typeof fakeView>, text: string, at = view.state.doc.length) => {
  const h = view.state.facet(EditorView.inputHandler)[0]!;
  return h(view as unknown as EditorView, at, at, text, () => ({}) as never);
};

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

describe('vimAutoWrap', () => {
  it('is an input handler', () => {
    expect(
      EditorState.create({ extensions: vimAutoWrap }).facet(EditorView.inputHandler),
    ).toHaveLength(1);
  });
  it('wraps when typing past the column in insert mode', () => {
    const v2 = fakeView(`${'a '.repeat(49)}aa`);
    expect(v2.state.doc.length).toBe(WRAP_COLUMN);
    expect(type(v2, 'b')).toBe(true);
    const lines = v2.state.doc.toString().split('\n');
    expect(lines.length).toBe(2);
    expect(lines[0]!.endsWith(' \\')).toBe(true);
    expect(lines.every((l) => l.length <= WRAP_COLUMN)).toBe(true);
    expect(v2.state.selection.main.head).toBe(v2.state.doc.length);
    expect(lines[1]!.endsWith('b')).toBe(true);
  });
  it('ignores input within the column, mid-line, and outside insert mode', () => {
    expect(type(fakeView('short'), 'x')).toBe(false);
    const long = `${'a '.repeat(49)}aa`;
    expect(type(fakeView(long), 'bc')).toBe(false);
    expect(type(fakeView(long), 'b', 5)).toBe(false);
    insertMode.value = false;
    try {
      expect(type(fakeView(long), 'b')).toBe(false);
    } finally {
      insertMode.value = true;
    }
  });
  it('does not grow the continuation indent on repeated wraps', () => {
    const first = `${'a '.repeat(49)}aa`;
    const v = fakeView(`${first} \\\n  ${'b '.repeat(48)}bb`);
    expect(v.state.doc.line(2).length).toBe(WRAP_COLUMN);
    expect(type(v, 'c')).toBe(true);
    const lines = v.state.doc.toString().split('\n');
    expect(lines.length).toBe(3);
    expect(lines[2]!.startsWith('  ')).toBe(true);
    expect(lines[2]!.startsWith('   ')).toBe(false);
  });
});

describe('rewrapCurrent', () => {
  it('re-wraps the statement under the cursor', () => {
    const v = fakeView(['a \\', `  ${words(30)}`, 'other;'].join('\n'), 1);
    expect(rewrapCurrent(v as unknown as EditorView)).toBe(true);
    const lines = v.state.doc.toString().split('\n');
    expect(lines.at(-1)).toBe('other;');
    expect(lines.slice(0, -1).every((l) => l.length <= WRAP_COLUMN)).toBe(true);
  });
  it('returns false when nothing changes', () => {
    expect(rewrapCurrent(fakeView('short') as unknown as EditorView)).toBe(false);
  });
});

describe('qqq mapping', () => {
  it('maps qqq to a rewrap action in normal mode', () => {
    const src = readFileSync(new URL('../src/editor.ts', import.meta.url), 'utf8');
    expect(src).toContain("Vim.defineEx('rewrap', 'rewrap'");
    expect(src).toContain("Vim.mapCommand('q', 'action', 'rewrapOnThirdQ'");
  });
});

describe('wiring', () => {
  it('auto-wrap is part of vimExt()', () => {
    expect(vimExt().length).toBe(4);
  });
});

describe('rewrap comment blocks', () => {
  const run = (doc: string, line: number, max = WRAP_COLUMN) => {
    const state = EditorState.create({ doc });
    const r = rewrap(state, line, max);
    return r ? doc.slice(0, r.from) + r.insert + doc.slice(r.to) : null;
  };
  it('reflows a short block into fewer lines', () => {
    expect(run('# a b\n# c d\n# e', 2)).toBe('# a b c d e');
  });
  it('wraps an over-long block to <= 100 cols', () => {
    const out = run(`# ${words(30)}\n# ${words(30)}`, 1)!;
    const ls = out.split('\n');
    expect(ls.length).toBeGreaterThan(2);
    for (const l of ls) {
      expect(l.length).toBeLessThanOrEqual(WRAP_COLUMN);
      expect(l.startsWith('# ')).toBe(true);
    }
    expect(ls.join(' ').replace(/# /g, '').split(' ').length).toBe(60);
  });
  it('stops at a blank line', () => {
    expect(run('# a\n# b\n\n# c\n# d', 1)).toBe('# a b\n\n# c\n# d');
  });
  it('stops at #-only lines on both sides', () => {
    expect(run('# x\n#\n# a\n# b\n#  \n# y', 3)).toBe('# x\n#\n# a b\n#  \n# y');
  });
  it('stops at a statement line', () => {
    expect(run('foo bar\n# a\n# b\nbaz', 2)).toBe('foo bar\n# a b\nbaz');
  });
  it('keeps indent and ignores differently indented comments', () => {
    expect(run('  # a\n  # b\n# c', 1)).toBe('  # a b\n# c');
  });
  it('returns null when already wrapped, and on a bare #', () => {
    const full = `# ${words(14)}`;
    expect(run(`${full}\n# next`, 1, 60)).not.toBeNull();
    expect(run('# a b c d', 1)).toBeNull();
    expect(run('# a\n#\n# b', 2)).toBeNull();
  });
});
