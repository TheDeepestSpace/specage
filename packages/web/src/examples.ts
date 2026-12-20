import type { ExampleArtifact } from '@specage/core/browser';
import { h, safeUrl } from './dom.js';

export interface ExampleModel {
  /** always false: the dropdown starts closed */
  open: false;
  summary: string;
  /** how the artifact is shown: code block, still image, playing gif, or nothing yet */
  render: 'text' | 'image' | 'gif' | 'none';
  text?: string;
  /** image/gif source (vetted https URL) */
  src?: string;
  /** clickable source link (vetted https URL) */
  href?: string;
  label?: string;
  /** artifact was made for an earlier wording of the statement */
  stale: boolean;
}

/** GitHub `blob` pages are HTML; `<img>` needs the `raw` form. Other URLs pass through. */
function rawSrc(url: string | undefined): string | undefined {
  return url?.replace(/^(https:\/\/github\.com\/[^/]+\/[^/]+)\/blob\//, '$1/raw/');
}

/** What the dropdown under an `!example` line shows. `hash` is the statement's current hash. */
export function exampleModel(a: ExampleArtifact | undefined, hash: string): ExampleModel {
  if (!a) return { open: false, summary: 'example', render: 'none', stale: false };
  const href = safeUrl(a.url) ?? undefined;
  return {
    open: false,
    summary: `example (${a.kind})`,
    render: a.kind,
    text: a.kind === 'text' ? (a.text ?? '') : undefined,
    src: a.kind === 'text' ? undefined : rawSrc(href),
    href,
    label: `${a.path}@${a.commit.slice(0, 7)}`,
    stale: a.hash !== hash,
  };
}

/** Closed-by-default dropdown for an `!example` line. */
export function exampleDropdown(a: ExampleArtifact | undefined, hash: string): HTMLElement {
  const m = exampleModel(a, hash);
  return h(
    'details',
    { class: 'example' },
    h('summary', {}, m.summary),
    h(
      'div',
      { class: 'example-box' },
      m.render === 'none' ? h('p', { class: 'note' }, 'No artifact submitted yet.') : null,
      m.render === 'text' ? h('pre', { class: 'example-text' }, m.text) : null,
      m.src ? h('img', { class: `example-${m.render}`, src: m.src, alt: a?.path }) : null,
      m.href
        ? h(
            'a',
            { class: 'example-url', href: m.href, target: '_blank', rel: 'noopener noreferrer' },
            m.label,
          )
        : null,
      m.stale
        ? h('p', { class: 'note example-stale' }, 'Made for an earlier wording of this line.')
        : null,
    ),
  );
}
