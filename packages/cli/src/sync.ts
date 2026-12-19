import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { parseYaml } from '@specage/core';

export interface MergedPr {
  merged: boolean;
  /** merge commit SHA on the base branch */
  mergeSha?: string;
  /** full commit messages of the PR (plus its body; `Spec:` lines are read from both) */
  messages: string[];
}

const TRAILER = /^Spec:\s*([a-z][a-z0-9_-]*(?:\.[a-z][a-z0-9_-]*)*)@([0-9a-f]{12})\s*$/;

/**
 * Deterministic merge sync for `<dir>` (a trail checkout): every work item with a `pr` that is not
 * yet `merged` and whose PR is merged gets its claims whose `Spec: id@hash` trailer matches marked
 * `done`, the item set to `merged`, the traces `implemented`, and `pr` evidence pinned to the merge
 * commit. Stale-hash trailers change nothing. Idempotent. Returns the PR numbers that were synced.
 */
export function syncMerged(dir: string, getPr: (n: number) => MergedPr | null): number[] {
  const workFile = join(dir, 'work.yaml');
  if (!existsSync(workFile)) return [];
  const work = parseYaml(readFileSync(workFile, 'utf8')) as { items?: any[] } | undefined;
  const traceFile = join(dir, 'trace.yaml');
  const trace = (existsSync(traceFile) ? parseYaml(readFileSync(traceFile, 'utf8')) : undefined) as
    { nodes?: Record<string, any> } | undefined;
  const synced: number[] = [];
  let traceChanged = false;
  for (const it of work?.items ?? []) {
    if (!it.pr || it.state === 'merged') continue;
    const pr = getPr(it.pr);
    if (!pr?.merged) continue;
    const have = new Map<string, string>();
    for (const m of pr.messages)
      for (const l of m.split('\n')) {
        const t = TRAILER.exec(l);
        if (t) have.set(t[1], t[2]);
      }
    const hit = Object.entries<any>(it.claims ?? {}).filter(([id, c]) => have.get(id) === c.hash);
    if (!hit.length) continue;
    for (const [id, c] of hit) {
      c.status = 'done';
      const node = trace?.nodes?.[id];
      if (!node || node.spec_hash !== c.hash) continue;
      node.status = 'implemented';
      node.evidence ??= [];
      if (!node.evidence.some((e: any) => e.kind === 'pr' && String(e.ref) === String(it.pr))) {
        node.evidence.push({
          kind: 'pr',
          ref: String(it.pr),
          ...(pr.mergeSha ? { commit: pr.mergeSha } : {}),
          tier: 'asserted',
        });
      }
      traceChanged = true;
    }
    it.state = 'merged';
    synced.push(it.pr);
  }
  if (synced.length) writeFileSync(workFile, YAML.stringify(work));
  if (traceChanged) writeFileSync(traceFile, YAML.stringify(trace));
  return synced;
}
