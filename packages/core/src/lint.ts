import type { Diagnostic, Spec } from './model.js';
import { PROOF_KINDS, flatten } from './parse.js';

export interface LintState {
  retiredIds?: string[];
  consumedLineage?: string[];
  /** spec source text; enables line-based lints (W109) */
  source?: string;
}

export const RULER_COL = 100;

export function lint(spec: Spec, state?: LintState): Diagnostic[] {
  const out: Diagnostic[] = [...spec.diagnostics];
  const push = (
    code: string,
    level: 'error' | 'warn',
    message: string,
    n: { line: number; column: number; id: string },
  ) => out.push({ code, level, message, line: n.line, column: n.column, node: n.id || undefined });
  const nodes = flatten(spec);
  const seen = new Map<string, number>();
  const ids = new Set(nodes.filter((n) => !n.derived).map((n) => n.id));
  const retired = new Set(state?.retiredIds ?? []);
  const consumed = new Set(state?.consumedLineage ?? []);

  for (const n of nodes) {
    if (!n.derived) {
      if (seen.has(n.id))
        push('E003', 'error', `duplicate ID "${n.id}" (first on line ${seen.get(n.id)})`, n);
      else seen.set(n.id, n.line);
    }
    if (!n.derived && retired.has(n.id))
      push('E004', 'error', `ID "${n.id}" was retired and cannot be reused`, n);
    for (const r of n.refs) {
      if (!ids.has(r)) push('E007', 'error', `unresolved reference "$${r}"`, n);
      else if (r === n.id) push('W108', 'warn', `statement references itself ("$${r}")`, n);
    }
    if (n.marker?.unknown)
      push(
        'E005',
        'error',
        `unknown ${n.marker.name === 'meta' ? 'meta directive "!!' + n.marker.meta + '"' : 'marker "' + n.marker.name + '"'}`,
        n,
      );
    for (const old of n.lineage) {
      if (ids.has(old)) push('E006', 'error', `"<- ${old}" names an ID that still exists`, n);
    }
    if (!n.derived && n.parent && !n.id.startsWith(n.parent + '.'))
      push('W101', 'warn', `ID "${n.id}" does not extend parent "${n.parent}"`, n);
    if (n.type === 'leaf') {
      if (n.text.length > 280)
        push('W102', 'warn', `leaf is ${n.text.length} characters (>280): spec or pseudocode?`, n);
      if (
        /https?:\/\/\S+/.test(n.text) ||
        /(^|\s)#\d+\b/.test(n.text) ||
        /(^|[\s(])(\.{0,2}\/)?[\w-]+(\/[\w.-]+)*\/[\w-]+\.[a-z]{1,5}\b/i.test(n.text)
      )
        push(
          'W103',
          'warn',
          'leaf contains a file path, issue reference or URL (belongs in the trace)',
          n,
        );
    } else if (n.marker && !n.marker.unknown) {
      push('W106', 'warn', 'marker on a block is ignored in v0', n);
    }
    if (n.marker?.name === 'meta' && n.type === 'block')
      push('W106', 'warn', 'meta directive on a block is ignored', n);
    if (n.marker?.name === 'todo' && !/^!todo\s+\S/.test(n.text))
      push('E008', 'error', '!todo needs words after it (the statement)', n);
    if (n.marker?.name === 'proof' && !PROOF_KINDS.includes(n.marker.kind ?? ''))
      push('W104', 'warn', `unknown !proof kind "${n.marker.kind ?? ''}"`, n);
    if (!n.derived && n.lineage.length && consumed.has(n.id))
      push('W105', 'warn', `"<-" clause on "${n.id}" survived the dispatch that consumed it`, n);
  }
  // W110: meta directives belong in the leading or trailing run of metas (document order)
  const isMeta = (n: { marker: { name: string } | null }) => n.marker?.name === 'meta';
  let lead = 0;
  while (lead < nodes.length && isMeta(nodes[lead])) lead++;
  let trail = nodes.length;
  while (trail > lead && isMeta(nodes[trail - 1])) trail--;
  nodes.forEach((n, i) => {
    if (isMeta(n) && i >= lead && i < trail)
      push('W110', 'warn', 'meta directive should be at the very start or very end of the spec', n);
  });
  if (state?.source !== undefined) {
    state.source.split(/\r\n|\n|\r/).forEach((text, i) => {
      const len = [...text].length;
      if (len > RULER_COL)
        out.push({
          code: 'W109',
          level: 'warn',
          message: `line is ${len} symbols (>${RULER_COL})`,
          line: i + 1,
          column: RULER_COL + 1,
          endLine: i + 1,
          endColumn: len + 1,
        });
    });
  }
  return out
    .map((d) => ({ ...d, endLine: d.endLine ?? d.line, endColumn: d.endColumn ?? d.column + 1 }))
    .sort((a, b) => a.line - b.line || a.column - b.column);
}

export function hasErrors(d: Diagnostic[]): boolean {
  return d.some((x) => x.level === 'error');
}
