import { describe, expect, it } from 'vitest';
import type { Invocation } from '@specage/core';
import { buildGraphs, visibleGraphs } from '../src/activity.js';

const inv = (id: string, kind: Invocation['kind'], o: Partial<Invocation> = {}): Invocation => ({
  id,
  kind,
  status: 'success',
  nodes: [],
  ...o,
});

describe('activity graphs', () => {
  it('roots at planners; children by parent, siblings share a column', () => {
    const g = buildGraphs([
      inv('p', 'planner', { started: '1' }),
      inv('w1', 'worker', { parent: 'p', started: '2' }),
      inv('w2', 'worker', { parent: 'p', started: '3' }),
      inv('r', 'reviewer', { parent: 'w1', started: '4' }),
    ]);
    expect(g).toHaveLength(1);
    expect(g[0].root).toBe('p');
    expect(g[0].columns.map((c) => c.map((i) => i.id))).toEqual([['p'], ['w1', 'w2'], ['r']]);
    expect(g[0].edges).toEqual({ w1: 'p', w2: 'p', r: 'w1' });
  });
  it('falls back to the planner sharing a node', () => {
    const g = buildGraphs([
      inv('p', 'planner', { nodes: ['a'] }),
      inv('w', 'worker', { nodes: ['a'] }),
    ]);
    expect(g).toHaveLength(1);
    expect(g[0].columns[1][0].id).toBe('w');
  });
  it('orders graphs by last activity, newest first', () => {
    const g = buildGraphs([
      inv('p1', 'planner', { started: '1' }),
      inv('p2', 'planner', { started: '2' }),
      inv('w', 'worker', { parent: 'p1', started: '3', finished: '5' }),
    ]);
    expect(g.map((x) => x.root)).toEqual(['p1', 'p2']);
  });
  it('shows 10 by default, all when expanded', () => {
    const g = buildGraphs(
      Array.from({ length: 12 }, (_, i) =>
        inv(`p${i}`, 'planner', { started: String(i).padStart(2, '0') }),
      ),
    );
    expect(visibleGraphs(g, false)).toHaveLength(10);
    expect(visibleGraphs(g, true)).toHaveLength(12);
    expect(visibleGraphs(g, false)[0].root).toBe('p11');
  });
  it('tolerates parent cycles', () => {
    expect(() =>
      buildGraphs([inv('a', 'worker', { parent: 'b' }), inv('b', 'worker', { parent: 'a' })]),
    ).not.toThrow();
  });
});
