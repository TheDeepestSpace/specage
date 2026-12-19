import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');

describe('thread action buttons', () => {
  it('has a gap between Reply/Resolve and wraps on narrow widths', () => {
    const rule = /\.thread-actions\s*{([^}]*)}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/display:\s*flex/);
    expect(rule).toMatch(/flex-wrap:\s*wrap/);
    expect(rule).toMatch(/gap:\s*[\d.]+(rem|px)/);
  });
});
