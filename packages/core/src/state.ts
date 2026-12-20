import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import {
  CommentsFileSchema,
  ExamplesFileSchema,
  ExampleArtifactSchema,
  type ExampleArtifact,
  QuestionsSchema,
  InvocationsSchema,
  ThreadEventsSchema,
  TraceNodeSchema,
  TraceSchema,
  WorkSchema,
  type State,
  type Thread,
} from './schemas.js';

export interface StateIssue {
  file: string;
  message: string;
}

const HASH_KEYS = new Set(['spec_hash', 'hash', 'node_hash']);

/**
 * YAML.parse that keeps hash values as strings. A 12-hex-digit hash such as 123456789012 or
 * 12e456789012 is a valid YAML number, and would otherwise lose its text (and fail the schema).
 */
export function parseYaml(text: string): unknown {
  const doc = YAML.parseDocument(text);
  YAML.visit(doc, {
    Pair(_, pair) {
      const k = pair.key as any;
      const v = pair.value as any;
      if (
        HASH_KEYS.has(String(k?.value)) &&
        YAML.isScalar(v) &&
        typeof v.value === 'number' &&
        v.source !== undefined
      )
        v.value = v.source;
    },
  });
  return doc.toJS() ?? undefined;
}

function readYaml(p: string): unknown {
  return existsSync(p) ? parseYaml(readFileSync(p, 'utf8')) : undefined;
}

export function parseState(raw: {
  trace?: unknown;
  work?: unknown;
  invocations?: unknown;
  questions?: unknown;
  thread_events?: unknown;
}): {
  state: State;
  issues: StateIssue[];
} {
  const issues: StateIssue[] = [];
  const run = <T>(
    file: string,
    schema: { safeParse(v: unknown): any },
    v: unknown,
    dflt: unknown,
  ): T => {
    const r = schema.safeParse(v ?? dflt);
    if (r.success) return r.data as T;
    for (const i of r.error.issues)
      issues.push({ file, message: `${i.path.join('.')}: ${i.message}` });
    return schema.safeParse(dflt).data as T;
  };
  // One bad node must not blank the whole trace: drop only the invalid nodes (reported as issues).
  let trace = raw.trace;
  const nodes = (trace as any)?.nodes;
  if (nodes && typeof nodes === 'object' && !Array.isArray(nodes)) {
    const good: Record<string, unknown> = {};
    for (const [id, n] of Object.entries(nodes)) {
      const r = TraceNodeSchema.safeParse(n);
      if (r.success) good[id] = n;
      else
        for (const i of r.error.issues)
          issues.push({
            file: 'trace.yaml',
            message: `nodes.${id}${i.path.length ? '.' + i.path.join('.') : ''}: ${i.message} (node ignored)`,
          });
    }
    trace = { ...(trace as object), nodes: good };
  }
  return {
    state: {
      trace: run('trace.yaml', TraceSchema, trace, {}),
      work: run('work.yaml', WorkSchema, raw.work, {}),
      invocations: run<{ items: any[] }>('invocations.yaml', InvocationsSchema, raw.invocations, {})
        .items,
      questions: run('questions.yaml', QuestionsSchema, raw.questions, []),
      thread_events: run('thread-events.yaml', ThreadEventsSchema, raw.thread_events, []),
    },
    issues,
  };
}

/** Load and validate a trail-branch checkout directory. */
export function loadState(dir: string) {
  const r = parseState({
    trace: readYaml(join(dir, 'trace.yaml')),
    work: readYaml(join(dir, 'work.yaml')),
    invocations: readYaml(join(dir, 'invocations.yaml')),
    questions: readYaml(join(dir, 'questions.yaml')),
    thread_events: readYaml(join(dir, 'thread-events.yaml')),
  });
  // outbox entries
  return r;
}

export function parseComments(text: string | null | undefined): {
  threads: Thread[];
  issues: string[];
} {
  if (!text) return { threads: [], issues: [] };
  let raw: unknown;
  try {
    // parseDocument collects syntax errors instead of throwing; a half-parsed file must not look valid.
    const doc = YAML.parseDocument(text);
    if (doc.errors.length) throw doc.errors[0];
    raw = parseYaml(text);
  } catch (e) {
    return { threads: [], issues: [`comments.yaml: ${(e as Error).message}`] };
  }
  // A non-empty file must carry a `threads` list (stringifyComments always writes one); anything
  // else (e.g. a mangled file) is invalid rather than "no threads", so callers never overwrite it.
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as any).threads))
    return { threads: [], issues: ['comments.yaml: missing threads list'] };
  const r = CommentsFileSchema.safeParse(raw);
  if (r.success) return { threads: r.data.threads, issues: [] };
  return {
    threads: [],
    issues: r.error.issues.map((i) => `comments.yaml ${i.path.join('.')}: ${i.message}`),
  };
}

export function stringifyComments(threads: Thread[]): string {
  return YAML.stringify({ threads });
}

/** Load `comments.yaml` from a spec-branch checkout directory (absent file = no threads). */
export function loadComments(dir: string) {
  const p = join(dir, 'comments.yaml');
  return parseComments(existsSync(p) ? readFileSync(p, 'utf8') : null);
}

/** Parse `examples.yaml`; invalid entries are dropped and reported. */
export function parseExamples(text: string | null | undefined): {
  examples: ExampleArtifact[];
  issues: string[];
} {
  if (!text) return { examples: [], issues: [] };
  let raw: any;
  try {
    raw = parseYaml(text);
  } catch (e) {
    return { examples: [], issues: [`examples.yaml: ${(e as Error).message}`] };
  }
  if (!Array.isArray(raw?.examples)) {
    const ok = ExamplesFileSchema.safeParse(raw ?? {}).success;
    return { examples: [], issues: ok ? [] : ['examples.yaml: examples must be a list'] };
  }
  const examples: ExampleArtifact[] = [];
  const issues: string[] = [];
  raw.examples.forEach((e: unknown, i: number) => {
    const r = ExampleArtifactSchema.safeParse(e);
    if (r.success) examples.push(r.data);
    else
      issues.push(
        `examples.yaml examples.${i}: ${r.error.issues.map((x) => `${x.path.join('.')}: ${x.message}`).join('; ')} (entry ignored)`,
      );
  });
  return { examples, issues };
}
