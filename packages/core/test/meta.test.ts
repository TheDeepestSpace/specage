import { describe, expect, it } from 'vitest';
import { parse, lint, buildIssueBody } from '../src/index.js';

const codes = (src: string) =>
  lint(parse(src), { source: src })
    .filter((d) => d.code === 'W110' || d.code === 'E005')
    .map((d) => d.code);

describe('meta directives', () => {
  it('parses !!proof as meta marker, hash stable across reformatting', () => {
    const a = parse('!!proof screenshots of the UI state;\nfoo;');
    const b = parse('!!proof   screenshots\n  of the UI   state ;\nfoo;');
    const n = a.roots[0];
    expect(n.marker).toEqual({ name: 'meta', meta: 'proof', unknown: false });
    expect(b.roots[0].hash).toBe(n.hash);
    expect(a.diagnostics).toEqual([]);
    expect(codes('!!proof x;\nfoo;')).toEqual([]);
  });
  it('unknown !!name is E005', () => {
    expect(codes('!!bogus x;\nfoo;')).toContain('E005');
  });
  it('warns in the middle only', () => {
    expect(codes('a;\n!!proof x;\nb;')).toEqual(['W110']);
    expect(codes('a;\nb;\n!!proof x;\n!!proof y;')).toEqual([]);
    expect(codes('!!proof x;\n!!proof y;\na;\nb;')).toEqual([]);
    expect(codes('!!proof x;\na;\n!!proof y;\nb;')).toEqual(['W110']);
  });
  it('allowed at depth; single-bang markers unchanged', () => {
    const s = parse('!todo x;\n!proof video: y;\n!example z;');
    expect(s.roots.map((n) => n.marker?.name)).toEqual(['todo', 'proof', 'example']);
  });
  it('issue body lists spec-wide directives', () => {
    const b = buildIssueBody({
      summary: 's',
      spec_commit: 'a'.repeat(40),
      claims: [{ id: 'x', hash: 'h', text: 't' }],
      specWide: ['!!proof screenshots'],
    });
    expect(b).toContain('## Spec-wide\n- !!proof screenshots');
  });
});
