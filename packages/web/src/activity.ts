import type { Invocation } from '@specage/core';
import { h } from './dom.js';

export const DEFAULT_GRAPHS = 10;

export interface Graph {
  root: string;
  /** invocations by depth column; column 0 holds the root(s) */
  columns: Invocation[][];
  /** parent id by child id (resolved edges) */
  edges: Record<string, string>;
  last: string;
}

const stamp = (i: Invocation) => i.finished ?? i.started ?? '';

/**
 * Group invocations into graphs rooted at planner invocations.
 * Parent = explicit `parent`; else the planner sharing a node (for a non-planner without a parent).
 * Unreachable invocations without any planner become their own root.
 * Graphs are ordered by latest activity, newest first.
 */
export function buildGraphs(invs: Invocation[]): Graph[] {
  const byId = new Map(invs.map((i) => [i.id, i]));
  const parentOf = new Map<string, string>();
  for (const i of invs) {
    if (i.kind === 'planner') continue;
    let p = i.parent && i.parent !== i.id && byId.has(i.parent) ? i.parent : undefined;
    if (!p) {
      p = invs
        .filter((x) => x.kind === 'planner' && x.nodes.some((n) => i.nodes.includes(n)))
        .sort((a, b) => stamp(b).localeCompare(stamp(a)))[0]?.id;
    }
    if (p) parentOf.set(i.id, p);
  }
  const rootOf = (id: string): string => {
    const seen = new Set<string>();
    while (parentOf.has(id) && !seen.has(id)) {
      seen.add(id);
      id = parentOf.get(id)!;
    }
    return id;
  };
  const depth = (id: string): number => {
    let d = 0;
    const seen = new Set<string>();
    while (parentOf.has(id) && !seen.has(id)) {
      seen.add(id);
      id = parentOf.get(id)!;
      d++;
    }
    return d;
  };
  const groups = new Map<string, Invocation[]>();
  for (const i of invs) {
    const r = rootOf(i.id);
    groups.set(r, [...(groups.get(r) ?? []), i]);
  }
  const graphs: Graph[] = [...groups].map(([root, items]) => {
    const columns: Invocation[][] = [];
    for (const i of items) (columns[depth(i.id)] ??= []).push(i);
    for (let k = 0; k < columns.length; k++) columns[k] ??= [];
    for (const c of columns) c.sort((a, b) => stamp(a).localeCompare(stamp(b)));
    const edges: Record<string, string> = {};
    for (const i of items)
      if (parentOf.has(i.id) && i.id !== root) edges[i.id] = parentOf.get(i.id)!;
    const last = items.map(stamp).sort().pop() ?? '';
    return { root, columns: Array.from(columns, (c) => c ?? []), edges, last };
  });
  return graphs.sort((a, b) => b.last.localeCompare(a.last));
}

/** The graphs shown: the latest 10 unless `all`. */
export const visibleGraphs = (g: Graph[], all: boolean): Graph[] =>
  all ? g : g.slice(0, DEFAULT_GRAPHS);

const KIND: Record<Invocation['kind'], string> = {
  planner: 'planner',
  worker: 'worker',
  reviewer: 'reviewer',
  ci_fixer: 'CI fixer',
  conflict_resolver: 'conflict resolver',
};

const SVG = 'http://www.w3.org/2000/svg';

/** Draw a connector from each parent card to its child card (`Graph.edges`) in an `.act-graph`. */
export function drawEdges(graph: HTMLElement, edges: Record<string, string>): void {
  graph.querySelector('svg.act-edges')?.remove();
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('class', 'act-edges');
  const box = graph.getBoundingClientRect();
  const card = (id: string) =>
    graph.querySelector<HTMLElement>(`[data-invocation="${CSS.escape(id)}"]`);
  svg.setAttribute('width', String(graph.scrollWidth));
  svg.setAttribute('height', String(graph.scrollHeight));
  for (const [child, parent] of Object.entries(edges)) {
    const a = card(parent)?.getBoundingClientRect();
    const b = card(child)?.getBoundingClientRect();
    if (!a || !b) continue;
    const x1 = a.right - box.left + graph.scrollLeft;
    const y1 = a.top + a.height / 2 - box.top + graph.scrollTop;
    const x2 = b.left - box.left + graph.scrollLeft;
    const y2 = b.top + b.height / 2 - box.top + graph.scrollTop;
    const mx = (x1 + x2) / 2;
    const path = document.createElementNS(SVG, 'path');
    path.setAttribute('class', 'act-edge');
    path.setAttribute('data-from', parent);
    path.setAttribute('data-to', child);
    path.setAttribute('d', `M${x1},${y1} C${mx},${y1} ${mx},${y2} ${x2},${y2}`);
    svg.append(path);
  }
  graph.prepend(svg);
}

const isRunning = (i: Invocation) => i.status === 'queued' || i.status === 'in_progress';

/** The Activity tab body. Re-render on every state update; `expanded` is kept by the caller. */
export function renderActivity(
  invs: Invocation[],
  expanded: boolean,
  onExpand: () => void,
): HTMLElement {
  const graphs = buildGraphs(invs);
  const shown = visibleGraphs(graphs, expanded);
  const el = h('div', { class: 'activity-list' });
  if (!graphs.length) el.append(h('p', { class: 'mut' }, 'No dispatches yet.'));
  for (const g of shown) {
    const cols = g.columns.map((c) =>
      h(
        'div',
        { class: 'act-col' },
        ...c.map((i) => {
          const url = i.run_url && /^https:\/\/github\.com\//.test(i.run_url) ? i.run_url : null;
          return h(
            'div',
            { class: `inv-card act-card inv-${i.status}`, 'data-invocation': i.id },
            h('strong', {}, KIND[i.kind]),
            ' ',
            h(
              'span',
              { class: 'inv-status' },
              isRunning(i) ? `running (${i.status.replace('_', ' ')})` : `completed (${i.status})`,
            ),
            ...(url
              ? [' ', h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, 'run')]
              : []),
          );
        }),
      ),
    );
    const gel = h('div', { class: 'act-graph', 'data-root': g.root }, ...cols);
    el.append(gel);
    // positions need layout: draw once attached, and again whenever the graph resizes
    if (typeof ResizeObserver !== 'undefined')
      new ResizeObserver(() => drawEdges(gel, g.edges)).observe(gel);
  }
  if (graphs.length > shown.length) {
    const b = h(
      'button',
      { class: 'act-more' },
      `Show ${graphs.length - shown.length} older graph(s)`,
    );
    b.addEventListener('click', onExpand);
    el.append(b);
  }
  return el;
}
