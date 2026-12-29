import YAML from 'yaml';
import type { Spec } from './model.js';
import { diff } from './diff.js';

export interface InvocationUpdate {
  id: string;
  kind?: string;
  status: string;
  nodes?: string[];
  runUrl?: string;
  /** invoking invocation id */
  parent?: string;
  /** PR / head SHA the run targets (dedupe record for review requests and fixer dispatches) */
  pr?: number;
  headSha?: string;
  now?: string;
}

/** Pure check-in / check-out: upsert one record into the text of `invocations.yaml`. */
export function upsertInvocation(text: string | null, u: InvocationUpdate): string {
  const root = (text ? YAML.parse(text) : null) as { items?: any[] } | null;
  const items = root?.items ?? [];
  const at = u.now ?? new Date().toISOString();
  let it = items.find((i) => i.id === u.id);
  if (!it) {
    if (!u.kind) throw new Error('--kind is required for a new invocation');
    it = { id: u.id, kind: u.kind, status: u.status, nodes: u.nodes ?? [] };
    items.push(it);
  }
  it.status = u.status;
  if (u.kind) it.kind = u.kind;
  if (u.nodes?.length) it.nodes = u.nodes;
  if (u.runUrl) it.run_url = u.runUrl;
  if (u.parent) it.parent = u.parent;
  if (u.pr) it.pr = u.pr;
  if (u.headSha) it.head_sha = u.headSha;
  if (u.status === 'in_progress' || u.status === 'queued') it.started ??= at;
  if (u.status === 'success' || u.status === 'failure') it.finished = at;
  return YAML.stringify({ items });
}

/** Ids of the nodes a spec diff touches (the nodes a planner invocation attaches to). */
export function changedNodeIds(oldSpec: Spec, newSpec: Spec): string[] {
  const ids = new Set<string>();
  for (const e of diff(oldSpec, newSpec).entries) {
    const x = e as any;
    if (Array.isArray(x.ids)) x.ids.forEach((i: string) => ids.add(i));
    if (typeof x.id === 'string') ids.add(x.id);
  }
  return [...ids];
}
