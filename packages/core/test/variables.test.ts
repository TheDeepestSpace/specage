import { describe, expect, it } from 'vitest';
import { flatten, lint, parse } from '../src/index.js';

const byText = (src: string, t: string) => {
  const n = flatten(parse(src)).find((x) => x.text.startsWith(t));
  if (!n) throw new Error('missing ' + t);
  return n;
};

describe('variables', () => {
  it('declaration: @name=<statement>', () => {
    const s = parse('@abc1=hello world;');
    expect(s.diagnostics).toEqual([]);
    const n = s.roots[0];
    expect(n.variable).toBe('abc1');
    expect(n.text).toBe('hello world');
  });

  it('declaration may be a block', () => {
    const s = parse('@v=outer { inner; };');
    expect(s.diagnostics).toEqual([]);
    expect(s.roots[0].variable).toBe('v');
    expect(s.roots[0].children).toHaveLength(1);
  });

  it('@ mid-text and trailing @id stay distinct', () => {
    const s = parse('text @id;\n@x=foo @fid;');
    expect(s.roots[0].variable).toBeUndefined();
    expect(s.roots[0].id).toBe('id');
    expect(s.roots[1].variable).toBe('x');
    expect(s.roots[1].id).toBe('fid');
  });

  it('visible in own scope and child scopes', () => {
    const s = '@v=val; sibling uses $v; blk { child uses $v; deep { d $v; }; };';
    expect(byText(s, 'sibling').varRefs).toEqual(['v']);
    expect(byText(s, 'child').varRefs).toEqual(['v']);
    expect(byText(s, 'd ').varRefs).toEqual(['v']);
  });

  it('not visible in sibling scopes or parents', () => {
    const s = 'a { @v=val; x; }; b { uses $v; }; outside $v;';
    expect(byText(s, 'uses').varRefs).toBeUndefined();
    expect(byText(s, 'outside').varRefs).toBeUndefined();
    expect(byText(s, 'uses').refs).toEqual(['v']);
  });

  it('child declaration shadows; variables win over $id refs', () => {
    const s = parse('@v=a; blk { @v=b; u $v; }; u2 $v; @t=x @v;');
    expect(s.diagnostics).toEqual([]);
    expect(flatten(s).find((n) => n.text === 'u $v')!.varRefs).toEqual(['v']);
    expect(flatten(s).find((n) => n.text === 'u2 $v')!.refs).toEqual([]);
  });

  it('$name without variable stays an id ref; $5/$Home plain text', () => {
    const n = byText('costs $5 and $Home and $foo;', 'costs');
    expect(n.varRefs).toBeUndefined();
    expect(n.refs).toEqual(['foo']);
  });

  it('spaces allowed between name and =', () => {
    for (const src of ['@a =x;', '@a = x;', '@a\t=x;']) {
      const s = parse(src);
      expect(s.diagnostics).toEqual([]);
      expect(s.roots[0].variable).toBe('a');
      expect(s.roots[0].text).toBe('x');
    }
  });

  it('dotted names declare and resolve', () => {
    const s = parse('@a.b=val; use $a.b here;');
    expect(s.roots[0].variable).toBe('a.b');
    const u = byText('@a.b=val; use $a.b here;', 'use');
    expect(u.varRefs).toEqual(['a.b']);
    expect(u.refs).toEqual([]);
    expect(s.diagnostics).toEqual([]);
  });

  it('trailing period is not part of the name', () => {
    const n = byText('@a.b=v; see $a.b. And $a.b.;', 'see');
    expect(n.varRefs).toEqual(['a.b']);
    const m = byText('@a=v; see $a.;', 'see');
    expect(m.varRefs).toEqual(['a']);
  });

  it('dotted name scoped to its block', () => {
    const s = 'blk { @x.y=1; in $x.y; }; out $x.y;';
    expect(byText(s, 'in').varRefs).toEqual(['x.y']);
    expect(byText(s, 'out').varRefs).toBeUndefined();
  });

  describe('unknown references', () => {
    const lintCodes = (src: string) => lint(parse(src)).filter((d) => d.code === 'E007');
    it('unknown name is an error', () => {
      const d = lintCodes('see $nope;');
      expect(d).toHaveLength(1);
      expect(d[0].level).toBe('error');
    });
    it('variable declared in a sibling scope is unknown', () => {
      expect(lintCodes('a { @v=x; }; b { use $v; };')).toHaveLength(1);
    });
    it('known variable and known id do not error', () => {
      expect(lintCodes('@v=x; use $v;')).toEqual([]);
      expect(lintCodes('a @a-1; see $a-1;')).toEqual([]);
    });
  });
});

import { resolvePlannerAgent } from '../src/index.js';
describe('resolvePlannerAgent', () => {
  it('reads @backend/@model from the planner agent block', () => {
    const s = parse(
      'x { planner agent { @backend = claude; @model = claude-opus-5-5; is dispatched; }; };',
    );
    expect(resolvePlannerAgent(s)).toEqual({ backend: 'claude', model: 'claude-opus-5-5' });
  });
  it('empty when absent', () => {
    expect(resolvePlannerAgent(parse('a; b;'))).toEqual({});
  });
});

describe('hyphenated variable names', () => {
  it('declares and resolves my-var', () => {
    const s = parse('@my-var=foo;\nuses $my-var;');
    expect(s.roots[0].variable).toBe('my-var');
    expect(byText('@my-var=foo;\nuses $my-var;', 'uses').varRefs).toEqual(['my-var']);
    expect(lint(s).filter((d) => d.code === 'E007')).toEqual([]);
  });
  it('dotted namespacing with hyphens', () => {
    const src = '@a-b.c-d=foo;\nuses $a-b.c-d;';
    expect(parse(src).roots[0].variable).toBe('a-b.c-d');
    expect(byText(src, 'uses').varRefs).toEqual(['a-b.c-d']);
  });
  it.each(['@-a=x;', '@a-=x;', '@a--b=x;'])('%s is not a declaration', (src) => {
    expect(parse(src).roots[0].variable).toBeUndefined();
  });
  it('malformed hyphen refs do not resolve as hyphenated', () => {
    expect(byText('@v=x; u $-v;', 'u').varRefs ?? []).toEqual([]);
    expect(byText('@v=x; u $v--w;', 'u').varRefs ?? []).toEqual([]);
  });
  it('trailing hyphen is not swallowed', () => {
    expect(byText('@v=x; u $v-;', 'u').varRefs).toEqual(['v']);
  });
});
