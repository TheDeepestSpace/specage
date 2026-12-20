import { describe, expect, it } from 'vitest';
import { parseComments } from '@specage/core';
import { byFilter, openCount } from '../src/threads.js';

// Shaped like a real comments.yaml from the spec branch: multiple threads, open and resolved,
// unquoted numeric- and exponent-looking node hashes (valid YAML numbers that must stay strings).
const yaml = `threads:
  - id: t-0001
    node: shoot.burst
    node_hash: 000000000000
    state: open
    comments:
      - id: t-0001.1
        author: owner
        at: 2026-12-01T10:00:00Z
        body: why a burst?
      - id: t-0001.2
        author: the-intern
        at: 2026-12-01T11:00:00Z
        body: spec says so
  - id: t-0002
    node: shoot.cap
    node_hash: 12e456789012
    state: resolved
    resolved_by: owner
    resolved_at: 2026-12-02T09:00:00Z
    comments:
      - id: t-0002.1
        author: owner
        at: 2026-12-02T08:00:00Z
        body: capped at 30?
  - id: t-0003
    node: shoot.cap
    node_hash: 12e456789012
    state: open
    comments:
      - id: t-0003.1
        author: owner
        at: 2026-12-03T08:00:00Z
        body: raise the cap
`;

describe('comment badges from a real-shaped comments.yaml', () => {
  it('parses without issues and counts open threads per node', () => {
    const { threads, issues } = parseComments(yaml);
    expect(issues).toEqual([]);
    expect(threads).toHaveLength(3);
    expect(threads.map((t) => t.node_hash)).toEqual([
      '000000000000',
      '12e456789012',
      '12e456789012',
    ]);
    expect(openCount(threads, 'shoot.burst')).toBe(1);
    expect(openCount(threads, 'shoot.cap')).toBe(1);
    expect(openCount(threads, 'other.node')).toBe(0);
    expect(byFilter(threads, 'open')).toHaveLength(2);
    expect(byFilter(threads, 'resolved')).toHaveLength(1);
    expect(byFilter(threads, 'all')).toHaveLength(3);
  });
});
