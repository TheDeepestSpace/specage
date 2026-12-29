// specage's jurisdiction index: the source of truth for which project repos (and branches) specage
// owns, and the context (project, data repo) the-intern hands to agents and echoes in callbacks.
// The format is the-intern's policy-provider index (the-intern/docs/policy-providers.md); the rules
// here mirror its validator so a file that passes here passes there. Onboarding a project = adding
// an entry to `jurisdiction.yaml` at the root of this repo; project repos carry no files.
import YAML from 'yaml';

export interface JurisdictionAccess {
  repo: string;
  scope: 'read' | 'read/write';
}

/** specage's part of the opaque `context` map; the-intern passes it through untouched. */
export interface JurisdictionContext {
  project: string;
  /** the project's code repo; equals the entry's `repo` (callback payloads carry no repo of their own) */
  repo: string;
  data_repo: string;
  [k: string]: unknown;
}

export interface JurisdictionEntry {
  repo: string;
  /** head-branch globs; null = the whole repo (issues too) */
  branches: string[] | null;
  context: JurisdictionContext;
  access: JurisdictionAccess[];
}

const REPO = /^[\w.-]+\/[\w.-]+$/;
const PROJECT = /^[A-Za-z0-9_.-]+$/;
const INDEX_KEYS = ['version', 'entries'];
const ENTRY_KEYS = ['repo', 'branches', 'context', 'access'];
const SCOPES = ['read', 'read/write'];
export const MAX_CONTEXT = 8000;
const MAX_ENTRY_ACCESS = 10;
const isObj = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const lc = (s: string) => s.toLowerCase();

/** Same glob dialect as the-intern: `*` stays within a path segment, `**` crosses them. */
export function globToRegExp(glob: string): RegExp {
  const src = glob
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/?/g, (m) => (m.endsWith('/') ? '<DSTAR/>' : '<DSTAR>'))
    .replace(/\*/g, '[^/]*')
    .replace(/<DSTAR\/>/g, '(?:.*/)?')
    .replace(/<DSTAR>/g, '.*');
  return new RegExp(`^${src}$`);
}

/**
 * Parse and validate an index (YAML or JSON text). Throws on anything malformed: the-intern treats
 * a broken index as a failed check, never a partial one, so we refuse it the same way. On top of
 * the-intern's rules, every specage entry needs `context.{project,repo,data_repo}` with
 * `context.repo` equal to the entry's repo, and a project maps to one code repo only.
 */
export function parseJurisdiction(text: string): JurisdictionEntry[] {
  let doc: unknown;
  try {
    doc = YAML.parse(text);
  } catch (e) {
    throw new Error(`jurisdiction index: ${(e as Error).message}`, { cause: e });
  }
  if (!isObj(doc)) throw new Error('jurisdiction index must be a map');
  for (const k of Object.keys(doc))
    if (!INDEX_KEYS.includes(k)) throw new Error(`jurisdiction index: unknown key '${k}'`);
  if (doc.version !== 1) throw new Error('jurisdiction index: version must be 1');
  if (!Array.isArray(doc.entries)) throw new Error('jurisdiction index: entries must be a list');
  const projects = new Map<string, string>();
  return doc.entries.map((e: unknown, i: number) => {
    const w = `jurisdiction index entries[${i}]`;
    if (!isObj(e)) throw new Error(`${w}: must be a map`);
    for (const k of Object.keys(e))
      if (!ENTRY_KEYS.includes(k)) throw new Error(`${w}: unknown key '${k}'`);
    if (typeof e.repo !== 'string' || !REPO.test(e.repo))
      throw new Error(`${w}.repo: owner/repo required`);
    if (
      e.branches !== undefined &&
      !(
        Array.isArray(e.branches) &&
        e.branches.length &&
        e.branches.every((b) => typeof b === 'string' && b)
      )
    )
      throw new Error(`${w}.branches: non-empty list of globs required`);
    if (!isObj(e.context)) throw new Error(`${w}.context: must be a map`);
    if (JSON.stringify(e.context).length > MAX_CONTEXT)
      throw new Error(`${w}.context: larger than ${MAX_CONTEXT} characters`);
    const c = e.context;
    if (typeof c.project !== 'string' || !PROJECT.test(c.project))
      throw new Error(`${w}.context.project: [A-Za-z0-9_.-]+ required`);
    if (typeof c.repo !== 'string' || lc(c.repo) !== lc(e.repo))
      throw new Error(`${w}.context.repo: must equal repo (${e.repo})`);
    if (typeof c.data_repo !== 'string' || !REPO.test(c.data_repo))
      throw new Error(`${w}.context.data_repo: owner/repo required`);
    if (lc(c.data_repo) === lc(e.repo))
      throw new Error(`${w}.context.data_repo: must not be the code repo`);
    const prev = projects.get(c.project);
    if (prev && lc(prev) !== lc(e.repo))
      throw new Error(`${w}.context.project: "${c.project}" is already mapped to ${prev}`);
    projects.set(c.project, e.repo);
    const access = e.access === undefined ? [] : e.access;
    if (!Array.isArray(access) || access.length > MAX_ENTRY_ACCESS)
      throw new Error(`${w}.access: list of at most ${MAX_ENTRY_ACCESS} required`);
    for (const a of access)
      if (
        !isObj(a) ||
        Object.keys(a).some((k) => k !== 'repo' && k !== 'scope') ||
        typeof a.repo !== 'string' ||
        !REPO.test(a.repo) ||
        !SCOPES.includes(a.scope as string)
      )
        throw new Error(`${w}.access: malformed entry ${JSON.stringify(a)}`);
    return {
      repo: e.repo,
      branches: (e.branches as string[] | undefined) ?? null,
      context: c as JurisdictionContext,
      access: (access as JurisdictionAccess[]).map((a) => ({ repo: a.repo, scope: a.scope })),
    };
  });
}

/**
 * First entry covering repo (+ head branch). An entry with `branches` only covers PRs/branches whose
 * name matches; one without covers the whole repo, issues included. Same rule as the-intern.
 */
export function matchJurisdiction(
  entries: JurisdictionEntry[],
  target: { repo: string; branch?: string | null },
): JurisdictionEntry | null {
  return (
    entries.find(
      (e) =>
        lc(e.repo) === lc(target.repo) &&
        (!e.branches ||
          (!!target.branch && e.branches.some((g) => globToRegExp(g).test(target.branch!)))),
    ) ?? null
  );
}

/** The entry for a project (callbacks name the project in their context). */
export function jurisdictionForProject(
  entries: JurisdictionEntry[],
  project: string,
): JurisdictionEntry | null {
  return entries.find((e) => e.context.project === project) ?? null;
}
