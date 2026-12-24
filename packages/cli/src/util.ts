import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, type Spec } from '@specage/core';

export class CliError extends Error {
  constructor(
    message: string,
    public code: 1 | 2 | 3 = 2,
  ) {
    super(message);
  }
}

export interface Args {
  _: string[];
  flags: Record<string, string | boolean>;
}

const BOOL = new Set(['json', 'dry-run', 'upgrade', 'rulesets', 'help', 'unfired', 'write']);

export function parseArgs(argv: string[]): Args {
  const out: Args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-m') {
      out.flags.m = argv[++i] ?? '';
    } else if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      if (v !== undefined) out.flags[k] = v;
      else if (BOOL.has(k)) out.flags[k] = true;
      else {
        const nxt = argv[++i];
        if (nxt === undefined) throw new CliError(`--${k} needs a value`);
        out.flags[k] = nxt;
      }
    } else out._.push(a);
  }
  return out;
}

export const str = (a: Args, k: string): string | undefined =>
  typeof a.flags[k] === 'string' ? (a.flags[k] as string) : undefined;

export function git(args: string[], cwd?: string): string {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e: any) {
    throw new CliError(`git ${args.join(' ')}: ${String(e.stderr ?? e.message).trim()}`, 3);
  }
}

export function gh(args: string[], input?: string): string {
  const r = spawnSync('gh', args, { encoding: 'utf8', input });
  if (r.status !== 0)
    throw new CliError(`gh ${args.join(' ')}: ${(r.stderr || r.error?.message || '').trim()}`, 3);
  return r.stdout;
}

export function repoRoot(): string {
  // dist/ -> cli -> packages -> repo root
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
}

export function readSpecFile(p: string): Spec {
  if (!existsSync(p)) throw new CliError(`file not found: ${p}`);
  return parse(readFileSync(p, 'utf8'));
}

export const DEFAULT_DATA_REPO = 'TheDeepestSpace/specage-data';
export const specBranch = (project: string) => `specages/${project}/spec`;
export const trailBranch = (project: string) => `specages/${project}/trail`;

/** Dispatch tags are `dispatch/<project>/<ts>`; scoped to one project when given. */
export function listDispatchTags(cwd?: string, project?: string): string[] {
  return git(['tag', '-l', project ? `dispatch/${project}/*` : 'dispatch/*'], cwd)
    .split('\n')
    .filter(Boolean)
    .sort();
}

/** Tag preceding `before` (exclusive), or the latest tag if `before` is omitted.
 *  The project is taken from `before` (`dispatch/<project>/<ts>`) unless given. */
export function cursorTag(before?: string, cwd?: string, project?: string): string | null {
  const p = project ?? /^dispatch\/(.+)\/[^/]+$/.exec(before ?? '')?.[1];
  const tags = listDispatchTags(cwd, p).filter((t) => !before || t < before);
  return tags.length ? tags[tags.length - 1] : null;
}

export function specFileAt(ref: string, hint: string | undefined, cwd?: string): string {
  if (hint) return hint;
  // blobs only: the `.specage/` config directory also ends in `.specage`
  const files = git(['ls-tree', ref], cwd)
    .split('\n')
    .map((l) => /^\d+ blob \w+\t(.+)$/.exec(l)?.[1])
    .filter((f): f is string => !!f && f.endsWith('.specage'));
  if (files.length !== 1) throw new CliError(`cannot find a single .specage file at ${ref}`, 3);
  return files[0];
}

/** Resolve `empty`, a file path, `dispatch/latest`, or a git ref to a Spec. */
export function loadSpecRef(
  ref: string,
  opts: { specFile?: string; to?: string; cwd?: string; project?: string },
): Spec {
  if (ref === 'empty') return { roots: [], diagnostics: [] };
  if (existsSync(ref)) return readSpecFile(ref);
  let r = ref;
  if (ref === 'dispatch/latest') {
    const c = cursorTag(
      opts.to && opts.to.startsWith('dispatch/') ? opts.to : undefined,
      opts.cwd,
      opts.project,
    );
    if (!c) return { roots: [], diagnostics: [] };
    r = c;
  }
  const file = specFileAt(r, opts.specFile, opts.cwd);
  return parse(git(['show', `${r}:${file}`], opts.cwd));
}

export function listFiles(dir: string): string[] {
  return existsSync(dir) ? readdirSync(dir).sort() : [];
}

export const templatesDir = () => join(repoRoot(), 'templates');
export const protocolDir = () => join(repoRoot(), 'protocol');

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** GitHub links a commit to a bot only via `<id>+<slug>[bot]@users.noreply.github.com`; bare `x[bot]@`/`bot@` resolve to unrelated users. */
export function isBadNoreplyEmail(email: string): boolean {
  const m = /^(.*)@users\.noreply\.github\.com$/i.exec(email.trim());
  return !!m && !/^\d+\+[^@+\s]+$/.test(m[1]);
}
export const reviewBranch = (project: string) => `specages/${project}/review`;
