import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { ExampleArtifact } from '@specage/core/browser';
import { exampleModel } from '../src/examples.js';

(globalThis as any).location ??= { href: 'https://specage.test/', origin: 'https://specage.test' };

const base = {
  id: 's-x',
  hash: 'a'.repeat(12),
  path: 'docs/ex.txt',
  commit: 'b'.repeat(40),
  url: 'https://github.com/o/r/blob/bbbbbbb/docs/ex.txt',
};
const art = (kind: ExampleArtifact['kind'], extra = {}): ExampleArtifact =>
  ({ ...base, kind, ...extra }) as ExampleArtifact;

describe('example dropdown model', () => {
  it('is closed by default, also with no artifact', () => {
    expect(exampleModel(undefined, base.hash)).toMatchObject({ open: false, render: 'none' });
    expect(exampleModel(art('text', { text: 'hi' }), base.hash).open).toBe(false);
  });
  it('renders text as a code block with source link', () => {
    const m = exampleModel(art('text', { text: 'hi' }), base.hash);
    expect(m).toMatchObject({ render: 'text', text: 'hi', href: base.url, stale: false });
    expect(m.label).toBe('docs/ex.txt@bbbbbbb');
  });
  it('renders image and gif via img src plus link', () => {
    const png = exampleModel(
      art('image', { url: 'https://raw.githubusercontent.com/o/r/b/a.png' }),
      base.hash,
    );
    expect(png).toMatchObject({
      render: 'image',
      src: 'https://raw.githubusercontent.com/o/r/b/a.png',
    });
    const gif = exampleModel(art('gif'), base.hash);
    expect(gif).toMatchObject({
      render: 'gif',
      src: 'https://github.com/o/r/raw/bbbbbbb/docs/ex.txt',
      href: base.url,
    });
  });
  it('rewrites blob to raw for img src, keeps href', () => {
    const m = exampleModel(art('image'), base.hash);
    expect(m.src).toBe('https://github.com/o/r/raw/bbbbbbb/docs/ex.txt');
    expect(m.href).toBe(base.url);
  });
  it('leaves raw urls as is and text unaffected', () => {
    const raw = 'https://github.com/o/r/raw/bbbbbbb/a.png';
    expect(exampleModel(art('image', { url: raw }), base.hash).src).toBe(raw);
    const t = exampleModel(art('text', { text: 'hi' }), base.hash);
    expect(t.src).toBeUndefined();
    expect(t.href).toBe(base.url);
  });
  it('flags stale artifacts and refuses non-github hosts', () => {
    expect(exampleModel(art('text'), 'c'.repeat(12)).stale).toBe(true);
    expect(
      exampleModel(art('image', { url: 'https://evil.example/x.png' }), base.hash).src,
    ).toBeUndefined();
  });
});

describe('example dropdown styling', () => {
  const css = readFileSync(new URL('../src/style.css', import.meta.url), 'utf8');
  const rule = (sel: string) =>
    css.match(new RegExp(`${sel.replace(/[.>]/g, '\\$&')} \\{([^}]*)\\}`))?.[1] ?? '';
  it('is inline with the statement line', () => {
    expect(rule('details.example')).toMatch(/display:\s*inline-block/);
  });
  it('boxes the artifact with rounded borders', () => {
    const r = rule('details.example .example-box');
    expect(r).toMatch(/border:\s*1px solid/);
    expect(r).toMatch(/border-radius:\s*[1-9]/);
  });
  it('rounds images', () => {
    expect(rule('details.example img')).toMatch(/border-radius:\s*[1-9]/);
  });
});
