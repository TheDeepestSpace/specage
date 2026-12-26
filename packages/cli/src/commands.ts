import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import YAML from 'yaml';
import {
  OutboxSchema,
  InvocationKinds,
  QuestionsSchema,
  anchorQuestion,
  implementEntry,
  orphanedQuestions,
  reanchorQuestions,
  undispatchedItems,
  todoIds,
  type OutboxEntry,
  parseYaml,
  dispatchBlocked,
  buildData,
  diff,
  flatten,
  hasErrors,
  lint,
  loadState,
  parseComments,
  parseExamples,
  ExampleArtifactSchema,
  loadComments,
  pendingThreads,
  summarize,
  walk,
  type Diagnostic,
  type SpecNode,
  parseJurisdiction,
  matchJurisdiction,
  jurisdictionForProject,
  type JurisdictionContext,
} from '@specage/core';
import { setInvocation, setWorkState } from './callback.js';
import { syncMerged } from './sync.js';
import {
  buildDispatch,
  dispatchCommand,
  invocationKind,
  type DispatchContext,
} from './dispatch.js';
import { decide, verifyPr, type CallbackPayload, type PrFacts } from './verify.js';
import {
  CHECK_NAME,
  EVENTS,
  checkRunBody,
  claimsFor,
  closedIssue,
  fixerDispatched,
  invocationItems,
  parseReviewLog,
  reviewDecision,
  verifyTracked,
  type ProviderEvent,
  type ReviewDecision,
} from './policy.js';
import {
  CliError,
  cursorTag,
  git,
  gh,
  listFiles,
  loadSpecRef,
  readSpecFile,
  repoRoot,
  sleep,
  str,
  type Args,
  isBadNoreplyEmail,
} from './util.js';

type Out = (s: string) => void;
export const ctx: { out: Out } = { out: (s) => process.stdout.write(s + '\n') };
const out = (s: string) => ctx.out(s);

function nodeSummary(n: SpecNode): any {
  return {
    id: n.id,
    type: n.type,
    marker: n.marker,
    text: n.text,
    hash: n.hash,
    subtree_hash: n.subtreeHash,
    parent: n.parent,
    lineage: n.lineage,
    refs: n.refs,
    line: n.line,
    children: n.children.map(nodeSummary),
  };
}

export function cmdParse(a: Args): number {
  const file = a._[1];
  if (!file) throw new CliError('usage: specage parse <file> [--json]');
  const spec = readSpecFile(file);
  const errs = spec.diagnostics.filter((d) => d.level === 'error');
  if (a.flags.json)
    out(
      JSON.stringify(
        { nodes: spec.roots.map(nodeSummary), diagnostics: spec.diagnostics },
        null,
        2,
      ),
    );
  else {
    const p = (n: SpecNode, d: number) => {
      out(
        `${'  '.repeat(d)}${n.id}${n.type === 'block' ? ' {}' : ''}  ${n.hash}  ${n.text.slice(0, 60)}`,
      );
      n.children.forEach((c) => p(c, d + 1));
    };
    spec.roots.forEach((r) => p(r, 0));
  }
  return errs.length ? 1 : 0;
}

export function formatDiag(file: string, d: Diagnostic): string {
  return `${file}:${d.line}:${d.column} ${d.level === 'error' ? 'error' : 'warning'} ${d.code} ${d.message}${d.node ? ` [${d.node}]` : ''}`;
}

export function cmdLint(a: Args): number {
  const file = a._[1];
  if (!file) throw new CliError('usage: specage lint <file> [--state <dir>] [--json]');
  const spec = readSpecFile(file);
  const text = readFileSync(file, 'utf8');
  let ls;
  const sd = str(a, 'state');
  if (sd) {
    const { state, issues } = loadState(sd);
    if (issues.length)
      throw new CliError(
        `invalid state: ${issues.map((i) => `${i.file} ${i.message}`).join('; ')}`,
        1,
      );
    ls = { retiredIds: state.trace.retired_ids, consumedLineage: state.trace.consumed_lineage };
  }
  const diags = lint(spec, { ...ls, source: text });
  if (a.flags.json)
    out(
      JSON.stringify(
        diags.map((d) => ({ file, ...d, node: d.node ?? null })),
        null,
        2,
      ),
    );
  else {
    diags.forEach((d) => out(formatDiag(file, d)));
    const e = diags.filter((d) => d.level === 'error').length;
    out(`${e} error(s), ${diags.length - e} warning(s)`);
  }
  return hasErrors(diags) ? 1 : 0;
}

export function cmdHash(a: Args): number {
  const file = a._[1];
  if (!file) throw new CliError('usage: specage hash <file> [--json]');
  const spec = readSpecFile(file);
  const rows: { id: string; hash: string; subtree_hash: string }[] = [];
  walk(spec.roots, (n) => rows.push({ id: n.id, hash: n.hash, subtree_hash: n.subtreeHash }));
  if (a.flags.json)
    out(
      JSON.stringify(
        Object.fromEntries(rows.map((r) => [r.id, { hash: r.hash, subtree_hash: r.subtree_hash }])),
        null,
        2,
      ),
    );
  else rows.forEach((r) => out(`${r.id}\t${r.hash}\t${r.subtree_hash}`));
  return spec.diagnostics.some((d) => d.level === 'error') ? 1 : 0;
}

export function cmdDiff(a: Args): number {
  const from = str(a, 'from');
  const to = str(a, 'to');
  if (!from || !to)
    throw new CliError('usage: specage diff --from <ref|file|empty> --to <ref|file> [--json]');
  const opts = {
    specFile: str(a, 'spec-file'),
    to,
    cwd: str(a, 'cwd'),
    project: str(a, 'project'),
  };
  const d = diff(loadSpecRef(from, opts), loadSpecRef(to, opts));
  out(a.flags.json ? JSON.stringify(d, null, 2) : summarize(d));
  return 0;
}

/**
 * `specage question anchor <removed-id> --from <old> --to <new>`: where a question about a removed node attaches.
 * `specage question reanchor <trail dir> --spec <file|ref> [--from <old>] [--write]`: re-tie questions whose
 * node no longer exists (migration; idempotent; without --write only reports).
 */
export function cmdQuestion(a: Args): number {
  const opts = {
    specFile: str(a, 'spec-file'),
    to: str(a, 'to'),
    cwd: str(a, 'cwd'),
    project: str(a, 'project'),
  };
  if (a._[1] === 'reanchor') {
    const dir = a._[2];
    const spec = str(a, 'spec');
    if (!dir || !spec)
      throw new CliError(
        'usage: specage question reanchor <trail dir> --spec <file|ref> [--from <old>] [--write]',
      );
    const from = str(a, 'from');
    const qs = loadQuestions(undefined, dir);
    const r = reanchorQuestions(
      qs,
      loadSpecRef(spec, opts),
      from ? loadSpecRef(from, opts) : undefined,
    );
    r.changed.forEach((c) => out(`${c.id}: ${c.from} -> ${c.to || '(top-level)'}`));
    if (!r.changed.length) out('no orphaned questions');
    else if (a.flags['write'])
      writeFileSync(join(dir, 'questions.yaml'), YAML.stringify(r.questions));
    return 0;
  }
  const id = a._[2];
  const from = str(a, 'from');
  const to = str(a, 'to');
  if (a._[1] !== 'anchor' || !id || !from || !to)
    throw new CliError('usage: specage question anchor <removed-id> --from <old> --to <new>');
  out(JSON.stringify(anchorQuestion(loadSpecRef(from, opts), loadSpecRef(to, opts), id)));
  return 0;
}

function loadOutbox(dir: string): OutboxEntry[] {
  const d = join(dir, 'outbox');
  return listFiles(d)
    .filter((f) => f.endsWith('.json'))
    .flatMap((f) => {
      const r = OutboxSchema.safeParse(JSON.parse(readFileSync(join(d, f), 'utf8')));
      return r.success ? [r.data] : [];
    });
}

/**
 * `specage plan undispatched <trail dir> --spec <file|ref> [--write] [--created <ts>]`: filed issues that
 * never got an outbox entry (see core `undispatchedItems`). --write enqueues an `implement` entry each.
 */
export function cmdPlan(a: Args): number {
  const dir = a._[2];
  const spec = str(a, 'spec');
  if (a._[1] !== 'undispatched' || !dir || !spec)
    throw new CliError('usage: specage plan undispatched <trail dir> --spec <file|ref> [--write]');
  const { state, issues } = loadState(dir);
  if (issues.length) {
    issues.forEach((i) => out(`${i.file}: ${i.message}`));
    return 1;
  }
  const items = undispatchedItems(
    state.work,
    loadOutbox(dir),
    state.questions,
    loadSpecRef(spec, {
      specFile: str(a, 'spec-file'),
      cwd: str(a, 'cwd'),
      project: str(a, 'project'),
    }),
  );
  const created = str(a, 'created') ?? new Date().toISOString();
  for (const u of items) {
    out(`#${u.issue} ${u.work_id}: ${u.spec_ids.join(', ')}`);
    if (a.flags['write']) {
      mkdirSync(join(dir, 'outbox'), { recursive: true });
      const e = implementEntry(u, created);
      writeFileSync(join(dir, 'outbox', `${e.id}.json`), JSON.stringify(e, null, 2) + '\n');
    }
  }
  if (!items.length) out('nothing undispatched');
  return 0;
}

/**
 * `specage threads pending <trail dir> --spec-dir <spec checkout> [--json]`: open comment threads whose last
 * comment is from a human (no agent reply yet). Independent of the spec diff, so comment-only commits count.
 */
export function cmdThreads(a: Args): number {
  const dir = a._[2];
  const specDir = str(a, 'spec-dir');
  if (a._[1] !== 'pending' || !dir || !specDir)
    throw new CliError('usage: specage threads pending <trail dir> --spec-dir <dir> [--json]');
  const { state, issues } = loadState(dir);
  const c = loadComments(specDir);
  const all = [...issues.map((i) => `${i.file}: ${i.message}`), ...c.issues];
  if (all.length) {
    all.forEach((m) => out(m));
    return 1;
  }
  const pending = pendingThreads(c.threads, state.thread_events);
  if (a.flags['json']) out(JSON.stringify(pending, null, 2));
  else if (!pending.length) out('no threads need a reply');
  else
    for (const t of pending) {
      const last = t.comments[t.comments.length - 1];
      out(
        `${t.id} on ${t.node}: ${last.author}: ${last.body}${last.images?.length ? ` [${last.images.length} image(s); use --json]` : ''}`,
      );
    }
  return 0;
}

/**
 * specage example add <trail dir> --id <stmt id> --hash <h> --path <p> --commit <sha> --kind text|image|gif --url <https url> [--text-file <f>]
 * Upserts the artifact for the `!example` statement in <trail dir>/examples.yaml (one entry per id).
 */
export function cmdExample(a: Args): number {
  const dir = a._[2];
  if (a._[1] !== 'add' || !dir)
    throw new CliError(
      'usage: specage example add <trail dir> --id … --hash … --path … --commit … --kind … --url … [--text-file f]',
    );
  const tf = str(a, 'text-file');
  const r = ExampleArtifactSchema.safeParse({
    id: str(a, 'id'),
    hash: str(a, 'hash'),
    path: str(a, 'path'),
    commit: str(a, 'commit'),
    kind: str(a, 'kind'),
    url: str(a, 'url'),
    ...(tf ? { text: readFileSync(tf, 'utf8') } : {}),
  });
  if (!r.success)
    throw new CliError(r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
  const file = join(dir, 'examples.yaml');
  const cur = parseExamples(existsSync(file) ? readFileSync(file, 'utf8') : null).examples;
  const examples = [...cur.filter((e) => e.id !== r.data.id), r.data];
  writeFileSync(file, YAML.stringify({ examples }));
  out(`recorded example for ${r.data.id}`);
  return 0;
}

/** specage invocation --id <id> --status <s> [--kind <k>] [--nodes a,b] [--run-url <u>] [--parent <inv>] [--state-dir <trail checkout>] */
export function cmdInvocation(a: Args): number {
  const id = str(a, 'id');
  const status = str(a, 'status');
  if (!id || !status || !['queued', 'in_progress', 'success', 'failure'].includes(status))
    throw new CliError(
      'usage: specage invocation --id <id> --status queued|in_progress|success|failure [--kind <k>] [--nodes a,b] [--run-url <u>] [--state-dir <dir>]',
    );
  const kind = str(a, 'kind');
  if (kind && !InvocationKinds.includes(kind as never))
    throw new CliError(`--kind must be one of ${InvocationKinds.join(', ')}`);
  try {
    setInvocation(str(a, 'state-dir') ?? '.', {
      id,
      status,
      kind,
      nodes: str(a, 'nodes')?.split(',').filter(Boolean),
      runUrl: str(a, 'run-url'),
      parent: str(a, 'parent'),
    });
  } catch (e) {
    throw new CliError((e as Error).message);
  }
  return 0;
}

export function cmdCursor(a: Args): number {
  const c = cursorTag(str(a, 'tag'), str(a, 'cwd'), str(a, 'project'));
  out(c ?? '');
  return 0;
}

export function cmdState(a: Args): number {
  const sub = a._[1];
  if (sub === 'validate') {
    const dir = a._[2];
    if (!dir) throw new CliError('usage: specage state validate <dir> [--spec <file|ref>]');
    const { state, issues } = loadState(dir);
    const dirOutbox = join(dir, 'outbox');
    for (const f of listFiles(dirOutbox).filter((f) => f.endsWith('.json'))) {
      const r = OutboxSchema.safeParse(JSON.parse(readFileSync(join(dirOutbox, f), 'utf8')));
      if (!r.success)
        issues.push({
          file: `outbox/${f}`,
          message: r.error.issues.map((i) => i.message).join('; '),
        });
    }
    // a withdrawn item must not keep an unfired outbox entry (it would implement a retired node)
    const withdrawn = new Set(
      state.work.items.filter((w) => w.state === 'withdrawn' && w.issue).map((w) => w.issue),
    );
    for (const f of listFiles(dirOutbox).filter((f) => f.endsWith('.json'))) {
      const e = OutboxSchema.safeParse(JSON.parse(readFileSync(join(dirOutbox, f), 'utf8')));
      if (e.success && !e.data.fired && withdrawn.has(e.data.target))
        issues.push({
          file: `outbox/${f}`,
          message: `unfired entry targets withdrawn issue #${e.data.target}; delete it`,
        });
    }
    // every question must be anchored to a node that exists in the current spec (or be top-level)
    const specRef = str(a, 'spec');
    if (specRef)
      for (const q of orphanedQuestions(
        state.questions,
        loadSpecRef(specRef, {
          specFile: str(a, 'spec-file'),
          cwd: str(a, 'cwd'),
          project: str(a, 'project'),
        }),
      ))
        issues.push({
          file: 'questions.yaml',
          message: `question ${q.id} references missing node "${q.node}"; run \`specage question reanchor\``,
        });
    issues.forEach((i) => out(`${i.file}: ${i.message}`));
    if (!issues.length) out('state ok');
    return issues.length ? 1 : 0;
  }
  if (sub === 'commit') {
    const msg = str(a, 'm');
    if (!msg) throw new CliError('usage: specage state commit -m <msg> [--dir <state checkout>]');
    const dir = resolve(str(a, 'dir') ?? '.');
    const { issues } = loadState(dir);
    if (issues.length) {
      issues.forEach((i) => out(`${i.file}: ${i.message}`));
      return 1;
    }
    git(['add', '-A'], dir);
    if (!git(['status', '--porcelain'], dir).trim()) {
      out('nothing to commit');
      return 0;
    }
    let email = '';
    try {
      email = git(['config', 'user.email'], dir).trim();
    } catch {
      // unset: git will complain on its own
    }
    if (isBadNoreplyEmail(email))
      throw new CliError(
        `refusing to commit as ${email}: GitHub noreply emails must be <id>+<slug>[bot]@users.noreply.github.com`,
      );
    git(['commit', '-m', msg], dir);
    const remote = str(a, 'remote') ?? 'origin';
    // default to the checked-out trail branch (specages/<project>/trail)
    const branch = str(a, 'branch') ?? git(['rev-parse', '--abbrev-ref', 'HEAD'], dir).trim();
    let last = '';
    for (let i = 0; i < 5; i++) {
      try {
        git(['pull', '--rebase', remote, branch], dir);
        git(['push', remote, `HEAD:${branch}`], dir);
        out(`pushed to ${remote}/${branch}`);
        return 0;
      } catch (e: any) {
        last = e.message;
        sleepSync(1000 * 2 ** i);
      }
    }
    throw new CliError(`push failed after 5 tries: ${last}`, 3);
  }
  if (sub === 'sync') {
    const dir = a._[2];
    const repo = str(a, 'repo');
    if (!dir || !repo)
      throw new CliError('usage: specage state sync <trail dir> --repo <owner/repo>');
    const synced = syncMerged(
      dir,
      (n) => {
        const pr = JSON.parse(gh(['api', `repos/${repo}/pulls/${n}`]));
        if (!pr.merged) return { merged: false, messages: [] };
        const commits = JSON.parse(gh(['api', '--paginate', `repos/${repo}/pulls/${n}/commits`]));
        return {
          merged: true,
          mergeSha: pr.merge_commit_sha ?? undefined,
          messages: [...commits.map((c: any) => c.commit.message as string), pr.body ?? ''],
          body: pr.body ?? '',
        };
      },
      (path, commit) => {
        try {
          return gh([
            'api',
            '-H',
            'Accept: application/vnd.github.raw+json',
            `repos/${repo}/contents/${path.split('/').map(encodeURIComponent).join('/')}?ref=${commit}`,
          ]);
        } catch {
          return null;
        }
      },
    );
    out(
      synced.length
        ? `synced merged PRs: ${synced.map((n) => `#${n}`).join(' ')}`
        : 'nothing to sync',
    );
    return 0;
  }
  throw new CliError(
    'usage: specage state validate <dir> | commit -m <msg> | sync <dir> --repo <o/r>',
  );
}

function sleepSync(ms: number) {
  if (process.env.SPECAGE_NO_SLEEP) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}
void sleep;

/** Outbox entries added between two commits of the trail branch. */
export function addedOutbox(range: string, cwd: string): string[] {
  const [a, b] = range.split('..');
  if (!a || !b) throw new CliError('--range must be <a>..<b>');
  const zero = /^0+$/.test(a);
  const names = zero
    ? git(['ls-tree', '-r', '--name-only', b], cwd).split('\n')
    : git(['diff', '--name-only', '--diff-filter=A', a, b], cwd).split('\n');
  return names.filter((n) => /^outbox\/[^/]+\.json$/.test(n));
}

function loadQuestions(rev: string | undefined, cwd: string) {
  let raw: string;
  try {
    raw = rev
      ? git(['show', `${rev}:questions.yaml`], cwd)
      : readFileSync(join(cwd, 'questions.yaml'), 'utf8');
  } catch {
    return [];
  }
  const r = QuestionsSchema.safeParse(parseYaml(raw) ?? []);
  if (!r.success) throw new CliError('questions.yaml is invalid; refusing to fire the outbox');
  return r.data;
}

export function cmdOutbox(a: Args): number {
  if (a._[1] !== 'fire')
    throw new CliError(
      'usage: specage outbox fire --range <a>..<b> --repo <o/r> --intern <o/r> --project <p> --data-repo <o/r>',
    );
  const range = str(a, 'range');
  const repo = str(a, 'repo');
  const intern = str(a, 'intern');
  const unfired = !!a.flags['unfired'];
  if ((!range && !unfired) || !repo || !intern)
    throw new CliError('outbox fire needs --range (or --unfired), --repo and --intern');
  const workflow = str(a, 'workflow') ?? 'dispatcher.yml';
  const backend = str(a, 'backend') ?? 'claude';
  const cwd = str(a, 'cwd') ?? '.';
  const project = str(a, 'project');
  const dataRepo = str(a, 'data-repo');
  const specageRepo = str(a, 'specage-repo') ?? 'TheDeepestSpace/specage';
  if (!project || !dataRepo) throw new CliError('outbox fire needs --project and --data-repo');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo))
    throw new CliError(`--repo must be owner/repo, got "${repo}"`);
  if (repo.toLowerCase() === dataRepo.toLowerCase())
    throw new CliError(`--repo equals the data repo (${dataRepo}); refusing to dispatch there`);
  const b = range?.split('..')[1];
  let failed = 0;
  // `!todo` leaves are planned, never dispatched: hold implement entries that claim one
  const specRef = str(a, 'spec');
  const todo = specRef
    ? todoIds(
        loadSpecRef(specRef, { specFile: str(a, 'spec-file'), cwd: str(a, 'cwd') ?? '.', project }),
      )
    : new Set<string>();
  // unresolved planner questions hold back the issue they gate; the entry stays queued (no fired mark)
  const questions = loadQuestions(unfired ? undefined : b, cwd);
  // --unfired: every outbox/*.json in the working tree without a `fired` mark (idempotent; marks are written back)
  const files = unfired
    ? listFiles(join(cwd, 'outbox'))
        .filter((f) => f.endsWith('.json'))
        .map((f) => `outbox/${f}`)
    : addedOutbox(range!, cwd);
  for (const f of files) {
    const raw = unfired ? readFileSync(join(cwd, f), 'utf8') : git(['show', `${b}:${f}`], cwd);
    const entry = OutboxSchema.parse(JSON.parse(raw));
    if (unfired && entry.fired) continue;
    if (dispatchBlocked(questions, entry.target)) {
      out(`held ${entry.id} -> #${entry.target}: unresolved question(s)`);
      continue;
    }
    const implement = entry.kind === 'implement';
    if (implement && entry.spec_ids.some((s) => todo.has(s.split('@')[0]))) {
      out(`held ${entry.id} -> #${entry.target}: claims a !todo leaf`);
      continue;
    }
    try {
      const invocation = `inv-${randomUUID().slice(0, 8)}`;
      const dispatch = buildDispatch({
        invocation,
        kind: implement ? 'implement' : 'amend',
        repo,
        data_repo: dataRepo,
        specage_repo: specageRepo,
        prompt_ref: str(a, 'prompt-ref') ?? 'main',
        project,
        spec_ids: entry.spec_ids,
        ...(implement ? { issue: entry.target } : { pr: entry.target }),
        backend: entry.backend ?? backend,
        model: entry.model ?? str(a, 'model'),
        effort: entry.effort ?? str(a, 'effort'),
        max_attempts: Number(str(a, 'max-attempts')) || undefined,
        correction: implement ? undefined : entry.body,
      });
      const cmd = dispatchCommand(intern, workflow, dispatch);
      if (a.flags['dry-run']) out(`gh ${cmd.map((c) => JSON.stringify(c)).join(' ')}`);
      else {
        gh(cmd);
        out(`fired ${entry.id} -> #${entry.target}`);
        // check-in: the dispatch is queued until callback.yml checks it out
        setInvocation(cwd, {
          id: invocation,
          status: 'queued',
          kind: invocationKind(implement ? 'implement' : 'amend'),
          nodes: entry.spec_ids.map((s) => s.split('@')[0]),
          parent: str(a, 'parent'),
        });
        if (unfired)
          writeFileSync(
            join(cwd, f),
            JSON.stringify({ ...JSON.parse(raw), fired: new Date().toISOString() }, null, 2) + '\n',
          );
      }
    } catch (e: any) {
      failed++;
      out(`FAILED ${entry.id}: ${e.message}`);
    }
  }
  return failed ? 3 : 0;
}

function prFacts(repo: string, n: number): PrFacts {
  const pr = JSON.parse(gh(['api', `repos/${repo}/pulls/${n}`]));
  const commits = JSON.parse(gh(['api', '--paginate', `repos/${repo}/pulls/${n}/commits`]));
  const headSha: string | undefined = pr.head?.sha ?? undefined;
  const head = commits.find((c: any) => c.sha === headSha) ?? commits[commits.length - 1];
  return {
    number: n,
    state: pr.state,
    merged: !!pr.merged,
    body: pr.body ?? '',
    branch: pr.head?.ref ?? '',
    commits: commits.map((c: any) => c.commit.message as string),
    draft: !!pr.draft,
    head_sha: headSha,
    head_date: head?.commit?.committer?.date ?? undefined,
  };
}

const RUN_STATUSES = ['success', 'failure', 'cancelled', 'skipped'] as const;
const WORKER_KINDS = new Set(['implement', 'amend', 'ci_fixer', 'conflict_resolver']);

/** Post (or, with --dry-run, print) a `specage/verify` check run. Never fatal: a missing Checks permission must not break the callback. */
function postCheckRun(a: Args, repo: string, body: Record<string, unknown>): void {
  const args = ['api', '-X', 'POST', `repos/${repo}/check-runs`, '--input', '-'];
  if (a.flags['dry-run']) {
    out(`check-run ${JSON.stringify(body)}`);
    return;
  }
  try {
    gh(args, JSON.stringify(body));
    out(`posted ${CHECK_NAME}: ${body.conclusion ?? body.status}`);
  } catch (e) {
    out(`${CHECK_NAME} not posted: ${(e as Error).message}`);
  }
}

const readState = (dir: string | undefined, file: string): string | null =>
  dir && existsSync(join(dir, file)) ? readFileSync(join(dir, file), 'utf8') : null;

interface Target {
  repo: string;
  project: string;
  data_repo: string;
  spec_ids: string[];
  issue?: number;
}

/** Fire a dispatch built from `opts`, check it in as queued with its PR/head SHA (the dedupe record). */
function fireTracked(
  a: Args,
  t: Target,
  o: {
    kind: 'review' | 'ci_fixer' | 'conflict_resolver';
    pr: number;
    headSha: string;
    parent?: string;
  },
): void {
  const specage = str(a, 'specage-repo');
  const intern = str(a, 'intern');
  if (!specage || !intern)
    throw new CliError(`${o.kind} dispatch needs --specage-repo and --intern`);
  const invocation = `inv-${randomUUID().slice(0, 8)}`;
  const dispatch = buildDispatch({
    invocation,
    kind: o.kind,
    repo: t.repo,
    data_repo: t.data_repo,
    specage_repo: specage,
    prompt_ref: str(a, 'prompt-ref') ?? 'main',
    project: t.project,
    spec_ids: t.spec_ids,
    issue: t.issue,
    pr: o.pr,
    head_sha: o.headSha,
    backend: str(a, 'backend'),
    model: str(a, 'model'),
    max_attempts: 1,
  });
  const cmd = dispatchCommand(intern, str(a, 'workflow') ?? 'dispatcher.yml', dispatch);
  if (a.flags['dry-run']) {
    out(`gh ${cmd.map((c) => JSON.stringify(c)).join(' ')}`);
    return;
  }
  gh(cmd);
  out(`dispatched ${o.kind} of #${o.pr} @ ${o.headSha.slice(0, 7)}`);
  const dir = str(a, 'state-dir');
  if (dir)
    setInvocation(dir, {
      id: invocation,
      status: 'queued',
      kind: invocationKind(o.kind),
      nodes: t.spec_ids.map((s) => s.split('@')[0]),
      parent: o.parent,
      pr: o.pr,
      headSha: o.headSha,
    });
}

/** Request a review of the PR head unless `reviewDecision` says it is already covered. */
function maybeRequestReview(
  a: Args,
  t: Target,
  pr: PrFacts | null,
  problems: string[] | null,
  kind: DispatchContext['kind'] | 'policy',
  status: (typeof RUN_STATUSES)[number],
  parent?: string,
): ReviewDecision {
  const dir = str(a, 'state-dir');
  let reviewedShas: string[] = [];
  let reviewLog: { date: string; subject: string }[] = [];
  if (pr && pr.state === 'open' && !pr.merged && pr.head_sha && problems?.length === 0) {
    try {
      reviewedShas = JSON.parse(
        gh(['api', '--paginate', `repos/${t.repo}/pulls/${pr.number}/reviews`]),
      ).map((r: any) => r.commit_id as string);
    } catch {
      /* unreadable reviews: the invocation record still dedupes our own requests */
    }
    if (dir)
      try {
        reviewLog = parseReviewLog(
          git(
            ['log', '-n', '200', '--format=%cI%x09%s', `origin/specages/${t.project}/review`],
            dir,
          ),
        );
      } catch {
        /* no review branch yet */
      }
  }
  const d = reviewDecision({
    repo: t.repo,
    kind,
    status,
    pr,
    problems,
    reviewedShas,
    reviewLog,
    invocations: invocationItems(readState(dir, 'invocations.yaml')),
  });
  if (d.request)
    fireTracked(a, t, { kind: 'review', pr: pr!.number, headSha: pr!.head_sha!, parent });
  return d;
}

/** `specage callback`: the-intern's callback workflow. Re-reads GitHub, verifies, redispatches or marks state. */
export function cmdCallback(a: Args): number {
  const status = str(a, 'status') as (typeof RUN_STATUSES)[number];
  if (!RUN_STATUSES.includes(status))
    throw new CliError('callback needs --status success|failure|cancelled|skipped');
  const event = str(a, 'event') || undefined;
  if (event && !EVENTS.includes(event as ProviderEvent))
    throw new CliError(`--event must be one of ${EVENTS.join(', ')}`);
  let ctx: DispatchContext;
  try {
    ctx = JSON.parse(str(a, 'context') ?? '');
  } catch {
    throw new CliError('callback needs --context <json>');
  }
  if (!ctx || typeof ctx !== 'object') throw new CliError('callback needs --context <json>');
  if (!/^[\w.-]+\/[\w.-]+$/.test(ctx.repo ?? ''))
    throw new CliError('context.repo missing or invalid');
  const owner = str(a, 'owner');
  if (owner && ctx.repo.split('/')[0] !== owner)
    throw new CliError(`context.repo is outside ${owner}`);
  // a dispatch context carries `kind`; a policy-provider callback carries the jurisdiction context
  if (ctx.kind === undefined) return providerCallback(a, status, event as ProviderEvent, ctx);
  if (status === 'skipped') throw new CliError('a dispatch run cannot be skipped');
  const prNum = Number(str(a, 'pr')) || undefined;
  const issue = Number(str(a, 'issue')) || ctx.issue;
  const payload: CallbackPayload = {
    status,
    run_url: str(a, 'run-url'),
    pr: prNum,
    issue,
    context: ctx,
  };
  if (!Number.isInteger(ctx.attempt) || !Number.isInteger(ctx.max_attempts))
    throw new CliError('context.attempt / max_attempts missing');
  if (ctx.kind === 'planner') {
    // a planner session has no PR to verify and no work item; the run's outcome is all there is
    out(JSON.stringify({ action: 'none', kind: 'planner', status }));
    return status === 'success' ? 0 : 1;
  }
  const pr = status === 'success' && prNum ? prFacts(ctx.repo, prNum) : null;
  const d = decide(payload, pr, issue);
  out(JSON.stringify(d));
  const stateDir = str(a, 'state-dir');
  const at = { issue, pr: prNum };
  const data = str(a, 'data-repo') ?? ctx.data_repo;
  const worker = WORKER_KINDS.has(ctx.kind);
  // enforcement on the PR head: a check run, so the result is visible (and actionable for the-intern's
  // CI fixer) without any file in the project repo. While specage itself redispatches, it stays in progress.
  if (worker && pr && pr.state === 'open' && !pr.merged && pr.head_sha)
    postCheckRun(
      a,
      ctx.repo,
      d.action === 'redispatch'
        ? {
            name: CHECK_NAME,
            head_sha: pr.head_sha,
            status: 'in_progress',
            output: {
              title: `specage is redispatching (attempt ${d.attempt}/${ctx.max_attempts})`,
              summary: d.problems.map((p) => `- ${p}`).join('\n'),
            },
          }
        : checkRunBody(pr.head_sha, verifyPr(pr, ctx, issue), {
            project: ctx.project,
            runUrl: payload.run_url,
          }),
    );
  if (d.action === 'redispatch') {
    const specage = str(a, 'specage-repo');
    const intern = str(a, 'intern');
    if (!specage || !data || !intern)
      throw new CliError('redispatch needs --specage-repo, --data-repo and --intern');
    const invocation = `inv-${randomUUID().slice(0, 8)}`;
    const dispatch = buildDispatch({
      invocation,
      kind:
        prNum && ctx.kind !== 'ci_fixer' && ctx.kind !== 'conflict_resolver' ? 'amend' : ctx.kind,
      repo: ctx.repo,
      data_repo: data,
      specage_repo: specage,
      prompt_ref: str(a, 'prompt-ref') ?? 'main',
      project: ctx.project,
      spec_ids: ctx.spec_ids,
      issue,
      pr: prNum,
      backend: str(a, 'backend'),
      model: str(a, 'model'),
      attempt: d.attempt,
      max_attempts: ctx.max_attempts,
      correction: d.correction,
    });
    const cmd = dispatchCommand(intern, str(a, 'workflow') ?? 'dispatcher.yml', dispatch);
    if (a.flags['dry-run']) out(`gh ${cmd.map((c) => JSON.stringify(c)).join(' ')}`);
    else gh(cmd);
    if (stateDir) {
      setWorkState(stateDir, at, 'in_progress');
      if (!a.flags['dry-run'])
        setInvocation(stateDir, {
          id: invocation,
          status: 'queued',
          kind: invocationKind(
            prNum && ctx.kind !== 'ci_fixer' && ctx.kind !== 'conflict_resolver'
              ? 'amend'
              : ctx.kind,
          ),
          nodes: ctx.spec_ids.map((s) => s.split('@')[0]),
          parent: ctx.invocation,
        });
    }
    return 0;
  }
  if (stateDir && !setWorkState(stateDir, at, d.state))
    out(`no work item for issue=${issue ?? '-'} pr=${prNum ?? '-'}; state unchanged`);
  // specage requests the review itself (agents no longer push `review …` commits), once per head SHA
  if (worker && d.action === 'ok' && d.state === 'in_review' && data) {
    const r = maybeRequestReview(
      a,
      { repo: ctx.repo, project: ctx.project, data_repo: data, spec_ids: ctx.spec_ids, issue },
      pr,
      pr ? verifyPr(pr, ctx, issue) : null,
      ctx.kind,
      status,
      ctx.invocation,
    );
    out(JSON.stringify({ review: r }));
  }
  return 0;
}

/**
 * A the-intern policy-provider callback (any agent run on an in-jurisdiction PR, see
 * docs/policy-provider.md). The payload is a hint: the project must be in `jurisdiction.yaml` with
 * the same code and data repo, and the PR is re-read from GitHub. Verifies the head (check run),
 * requests a review of it once, and dispatches specage's own fixer for a taken-over CI failure or
 * merge conflict (status `skipped`). Never redispatches on a failed check: the check run is the signal.
 */
function providerCallback(
  a: Args,
  status: (typeof RUN_STATUSES)[number],
  event: ProviderEvent | undefined,
  raw: DispatchContext,
): number {
  if (!event) throw new CliError('a policy callback needs --event');
  const ctx = raw as unknown as JurisdictionContext;
  const file = str(a, 'jurisdiction') ?? join(repoRoot(), 'jurisdiction.yaml');
  let entries;
  try {
    entries = parseJurisdiction(readFileSync(file, 'utf8'));
  } catch (e) {
    throw new CliError(`cannot read ${file}: ${(e as Error).message}`, 1);
  }
  const entry =
    typeof ctx.project === 'string' ? jurisdictionForProject(entries, ctx.project) : null;
  const lc = (s: unknown) => String(s ?? '').toLowerCase();
  if (
    !entry ||
    lc(entry.repo) !== lc(ctx.repo) ||
    lc(entry.context.data_repo) !== lc(ctx.data_repo)
  )
    throw new CliError(`context does not match jurisdiction.yaml (project "${ctx.project}")`, 1);
  const prNum = Number(str(a, 'pr')) || undefined;
  const result: Record<string, unknown> = { event, status };
  const done = () => (out(JSON.stringify(result)), 0);
  if (!prNum) return ((result.action = 'none'), (result.reason = 'no pull request'), done());
  const pr = prFacts(entry.repo, prNum);
  if (!matchJurisdiction(entries, { repo: entry.repo, branch: pr.branch }))
    return (
      (result.action = 'none'),
      (result.reason = `branch ${pr.branch} is outside jurisdiction`),
      done()
    );
  const dir = str(a, 'state-dir');
  const claims = claimsFor(readState(dir, 'work.yaml'), {
    pr: prNum,
    issue: Number(str(a, 'issue')) || closedIssue(pr.body),
  });
  const issue = claims?.issue ?? closedIssue(pr.body);
  const t: Target = {
    repo: entry.repo,
    project: entry.context.project,
    data_repo: entry.context.data_repo,
    spec_ids: claims?.spec_ids ?? [],
    issue,
  };
  const live = pr.state === 'open' && !pr.merged && !!pr.head_sha;
  const problems = live ? verifyTracked(pr, claims, issue) : null;
  if (live) {
    const body = checkRunBody(pr.head_sha!, problems, {
      project: t.project,
      runUrl: str(a, 'run-url'),
    });
    result.check = body.conclusion;
    postCheckRun(a, t.repo, body);
  }
  if (event === 'ci_failed' || event === 'merge_conflict') {
    const kind = event === 'ci_failed' ? 'ci_fixer' : 'conflict_resolver';
    // the-intern's generic fixer handles it unless specage took the event over (status `skipped`)
    if (status !== 'skipped') result.action = 'none';
    else if (!live || !claims) result.action = 'none';
    else if (
      fixerDispatched(
        invocationItems(readState(dir, 'invocations.yaml')),
        kind,
        prNum,
        pr.head_sha!,
      )
    )
      result.action = `${kind} already dispatched for this head`;
    else {
      fireTracked(a, t, { kind, pr: prNum, headSha: pr.head_sha! });
      result.action = kind;
    }
    return done();
  }
  result.review = maybeRequestReview(a, t, pr, problems, 'policy', status);
  return done();
}

/** `specage jurisdiction validate [--file f]` | `specage jurisdiction check <owner/repo> [--branch b] [--file f]` */
export function cmdJurisdiction(a: Args): number {
  const file = str(a, 'file') ?? join(repoRoot(), 'jurisdiction.yaml');
  const sub = a._[1];
  if (sub !== 'validate' && sub !== 'check')
    throw new CliError(
      'usage: specage jurisdiction validate [--file f] | check <owner/repo> [--branch b] [--file f]',
    );
  if (!existsSync(file)) throw new CliError(`file not found: ${file}`);
  let entries;
  try {
    entries = parseJurisdiction(readFileSync(file, 'utf8'));
  } catch (e) {
    out((e as Error).message);
    return 1;
  }
  if (sub === 'validate') {
    out(`jurisdiction ok: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}`);
    return 0;
  }
  const repo = a._[2];
  if (!repo) throw new CliError('usage: specage jurisdiction check <owner/repo> [--branch b]');
  const e = matchJurisdiction(entries, { repo, branch: str(a, 'branch') });
  out(JSON.stringify(e ? { in: true, context: e.context, access: e.access } : { in: false }));
  return e ? 0 : 1;
}

export function cmdRender(a: Args): number {
  const specFile = str(a, 'spec');
  const stateDir = str(a, 'state');
  const outDir = str(a, 'out');
  if (!specFile || !outDir)
    throw new CliError('usage: specage render --spec <file> --state <dir> --out <dir>');
  const spec = readSpecFile(specFile);
  const { state, issues } = stateDir ? loadState(stateDir) : loadState('/nonexistent');
  // Render stays lenient: invalid parts are ignored and surfaced as a banner in the page.
  const warnings = issues.map((i) => `${i.file} ${i.message}`);
  let report: string | undefined;
  if (stateDir) {
    const rs = listFiles(join(stateDir, 'dispatches')).filter((f) => f.endsWith('.md'));
    if (rs.length) report = readFileSync(join(stateDir, 'dispatches', rs[rs.length - 1]), 'utf8');
  }
  const commentsFile = str(a, 'comments');
  const cm = parseComments(
    commentsFile && existsSync(commentsFile) ? readFileSync(commentsFile, 'utf8') : null,
  );
  if (cm.issues.length) throw new CliError(`invalid comments: ${cm.issues.join('; ')}`, 1);
  const data = buildData(spec, state, {
    threads: cm.threads,
    project: str(a, 'project') ?? (specFile.split('/').pop() ?? '').replace(/\.specage$/, ''),
    report,
    warnings,
    editUrl: str(a, 'edit-url'),
    repo: str(a, 'repo'),
    specCommit: str(a, 'spec-commit'),
  });
  const webDist = str(a, 'web-dist') ?? join(repoRoot(), 'packages', 'web', 'dist');
  if (!existsSync(join(webDist, 'index.html')))
    throw new CliError(`web build not found at ${webDist}; run "npm run build -w @specage/web"`, 1);
  mkdirSync(outDir, { recursive: true });
  cpSync(webDist, outDir, { recursive: true });
  writeFileSync(join(outDir, 'data.json'), JSON.stringify(data));
  out(`rendered ${flatten(spec).length} nodes to ${outDir}`);
  return 0;
}
