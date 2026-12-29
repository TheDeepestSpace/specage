import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import YAML from 'yaml';
import { describe, expect, it } from 'vitest';
import {
  checkRunBody,
  claimsFor,
  closedIssue,
  reviewDecision,
  type ReviewInputs,
} from '../src/policy.js';
import type { PrFacts } from '../src/verify.js';

const root = resolve(__dirname, '../../..');
const BIN = join(root, 'packages/cli/dist/bin.js');
const HEAD = 'a'.repeat(40);
const HEAD_DATE = '2026-12-01T10:00:00Z';

const pr = (o: Partial<PrFacts> = {}): PrFacts => ({
  number: 9,
  state: 'open',
  merged: false,
  body: 'Closes #7',
  branch: 'specage/burst',
  commits: ['feat\n\nSpec: shoot.burst@aaaaaaaaaaaa'],
  draft: false,
  head_sha: HEAD,
  head_date: HEAD_DATE,
  ...o,
});

describe('specage/verify check run body', () => {
  it('success, failure with an actionable summary, neutral when untracked', () => {
    expect(checkRunBody(HEAD, [], { project: 'p' })).toMatchObject({
      name: 'specage/verify',
      head_sha: HEAD,
      status: 'completed',
      conclusion: 'success',
    });
    const f = checkRunBody(HEAD, ['claim x@111111111111 has no "Spec: x@111111111111" trailer'], {
      project: 'p',
      runUrl: 'https://run',
    }) as any;
    expect(f.conclusion).toBe('failure');
    expect(f.details_url).toBe('https://run');
    expect(f.output.summary).toContain('- claim x@111111111111');
    expect(f.output.summary).toMatch(/never rebase or force-push/);
    expect(checkRunBody(HEAD, null).conclusion).toBe('neutral');
  });
});

describe('claims of the tracking work item', () => {
  const work = YAML.stringify({
    items: [
      {
        id: 'w1',
        issue: 7,
        pr: 9,
        state: 'in_review',
        claims: { a: { hash: '1'.repeat(12), status: 'pending' } },
      },
      {
        id: 'w2',
        issue: 8,
        pr: null,
        state: 'filed',
        claims: { b: { hash: '2'.repeat(12), status: 'pending' } },
      },
    ],
  });
  it('by PR number, else by issue; null when untracked', () => {
    expect(claimsFor(work, { pr: 9 })).toEqual({ issue: 7, spec_ids: [`a@${'1'.repeat(12)}`] });
    expect(claimsFor(work, { pr: 10, issue: 8 })).toEqual({
      issue: 8,
      spec_ids: [`b@${'2'.repeat(12)}`],
    });
    expect(claimsFor(work, { pr: 10 })).toBeNull();
    expect(claimsFor(null, { pr: 9 })).toBeNull();
    expect(closedIssue('Fixes #12 and more')).toBe(12);
    expect(closedIssue('nothing')).toBeUndefined();
  });
});

describe('review request decision (once per head SHA, no loops)', () => {
  const base: ReviewInputs = {
    repo: 'O/app',
    kind: 'implement',
    status: 'success',
    pr: pr(),
    problems: [],
    reviewedShas: [],
    reviewLog: [],
    invocations: [],
  };
  const no = (o: Partial<ReviewInputs>) => reviewDecision({ ...base, ...o });
  it('requests a review of a verified open head', () => {
    expect(reviewDecision(base)).toEqual({ request: true });
    expect(no({ kind: 'policy' })).toEqual({ request: true });
  });
  it.each<[string, Partial<ReviewInputs>]>([
    ['review run', { kind: 'review' }],
    ['planner run', { kind: 'planner' }],
    ['failed run', { status: 'failure' }],
    ['taken-over run', { status: 'skipped' }],
    ['no PR', { pr: null }],
    ['draft', { pr: pr({ draft: true }) }],
    ['closed', { pr: pr({ state: 'closed' }) }],
    ['merged', { pr: pr({ state: 'closed', merged: true }) }],
    ['untracked', { problems: null }],
    ['failing verification', { problems: ['x'] }],
    ['already reviewed', { reviewedShas: [HEAD] }],
    ['already requested', { invocations: [{ kind: 'reviewer', pr: 9, head_sha: HEAD }] }],
    [
      'legacy review commit after the head',
      { reviewLog: [{ date: '2026-12-01T10:05:00Z', subject: 'review O/app#9' }] },
    ],
  ])('skips: %s', (_n, o) => {
    expect(no(o).request).toBe(false);
  });
  it('a new head is reviewed again; older requests do not count', () => {
    expect(no({ reviewedShas: ['b'.repeat(40)] }).request).toBe(true);
    expect(
      no({ invocations: [{ kind: 'reviewer', pr: 9, head_sha: 'b'.repeat(40) }] }).request,
    ).toBe(true);
    expect(
      no({ reviewLog: [{ date: '2026-11-30T00:00:00Z', subject: 'review O/app#9' }] }).request,
    ).toBe(true);
    expect(
      no({ reviewLog: [{ date: '2026-12-02T00:00:00Z', subject: 'review O/app#10' }] }).request,
    ).toBe(true);
  });
});

// End to end through the built CLI, with a stub `gh` on PATH that serves canned API responses and logs every call.
describe('callback as a policy provider (stub gh)', () => {
  const setup = (o: { commits?: string[]; reviews?: any[] } = {}) => {
    const d = mkdtempSync(join(tmpdir(), 'specage-policy-'));
    const bin = join(d, 'bin');
    mkdirSync(bin);
    const state = join(d, 'trail');
    mkdirSync(state);
    const fixtures = {
      'repos/O/app/pulls/9': {
        state: 'open',
        merged: false,
        draft: false,
        body: 'Closes #7',
        head: { ref: 'specage/burst', sha: HEAD },
      },
      'repos/O/app/pulls/9/commits': (o.commits ?? ['feat\n\nSpec: shoot.burst@aaaaaaaaaaaa']).map(
        (m, i, all) => ({
          sha: i === all.length - 1 ? HEAD : 'c'.repeat(40),
          commit: { message: m, committer: { date: HEAD_DATE } },
        }),
      ),
      'repos/O/app/pulls/9/reviews': o.reviews ?? [],
    };
    writeFileSync(join(d, 'fixtures.json'), JSON.stringify(fixtures));
    writeFileSync(
      join(bin, 'gh'),
      `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch {}
fs.appendFileSync(process.env.GH_LOG, JSON.stringify({ args, input }) + '\\n');
const path = args.find((a) => a.startsWith('repos/'));
if (args[0] === 'api' && !args.includes('POST')) {
  const fx = JSON.parse(fs.readFileSync(process.env.GH_FIXTURES, 'utf8'));
  if (!(path in fx)) { process.stderr.write('not found ' + path); process.exit(1); }
  process.stdout.write(JSON.stringify(fx[path]));
} else process.stdout.write('{}');
`,
    );
    chmodSync(join(bin, 'gh'), 0o755);
    writeFileSync(
      join(d, 'jurisdiction.yaml'),
      "version: 1\nentries:\n  - {repo: O/app, branches: ['specage/*'], context: {project: app, repo: O/app, data_repo: O/data}}\n",
    );
    writeFileSync(
      join(state, 'work.yaml'),
      YAML.stringify({
        items: [
          {
            id: 'w1',
            issue: 7,
            pr: 9,
            state: 'in_review',
            claims: { 'shoot.burst': { hash: 'aaaaaaaaaaaa', status: 'pending' } },
          },
        ],
      }),
    );
    const log = join(d, 'gh.log');
    const run = (args: string[]) => {
      const r = spawnSync(
        'node',
        [
          BIN,
          'callback',
          ...args,
          '--state-dir',
          state,
          '--jurisdiction',
          join(d, 'jurisdiction.yaml'),
          '--intern',
          'O/intern',
          '--specage-repo',
          'O/specage',
          '--data-repo',
          'O/data',
        ],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            GH_LOG: log,
            GH_FIXTURES: join(d, 'fixtures.json'),
            SPECAGE_NO_SLEEP: '1',
          },
        },
      );
      return { code: r.status, out: r.stdout, err: r.stderr };
    };
    const calls = (): { args: string[]; input: string }[] =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .map((l) => JSON.parse(l))
        : [];
    const invocations = () =>
      existsSync(join(state, 'invocations.yaml'))
        ? YAML.parse(readFileSync(join(state, 'invocations.yaml'), 'utf8')).items
        : [];
    return { d, state, run, calls, invocations };
  };
  const JCTX = JSON.stringify({ project: 'app', repo: 'O/app', data_repo: 'O/data' });
  const dispatches = (calls: { args: string[] }[]) =>
    calls
      .filter((c) => c.args[0] === 'workflow')
      .map((c) =>
        JSON.parse(c.args.find((x) => x.startsWith('dispatch='))!.slice('dispatch='.length)),
      );
  const checks = (calls: { args: string[]; input: string }[]) =>
    calls.filter((c) => c.args.includes('repos/O/app/check-runs')).map((c) => JSON.parse(c.input));

  it('pr_pushed: posts specage/verify and requests a review of the head exactly once', () => {
    const t = setup();
    const r = t.run([
      '--status',
      'success',
      '--event',
      'pr_pushed',
      '--context',
      JCTX,
      '--pr',
      '9',
    ]);
    expect(r.code, r.err).toBe(0);
    expect(checks(t.calls())).toEqual([
      expect.objectContaining({ head_sha: HEAD, conclusion: 'success' }),
    ]);
    const [d] = dispatches(t.calls());
    expect(d.prompt).toBe('O/specage:prompts/review.md@main');
    expect(d.pr).toBe(9);
    expect(d.context).toMatchObject({
      kind: 'review',
      head_sha: HEAD,
      project: 'app',
      data_repo: 'O/data',
    });
    expect(t.invocations()).toEqual([
      expect.objectContaining({ kind: 'reviewer', pr: 9, head_sha: HEAD, status: 'queued' }),
    ]);
    // the same head again (e.g. run_completed after pr_pushed): no second review
    const again = t.run([
      '--status',
      'success',
      '--event',
      'run_completed',
      '--context',
      JCTX,
      '--pr',
      '9',
    ]);
    expect(again.code).toBe(0);
    expect(again.out).toContain('already requested');
    expect(dispatches(t.calls())).toHaveLength(1);
    expect(
      spawnSync('node', [BIN, 'state', 'validate', t.state], { encoding: 'utf8' }).status,
    ).toBe(0);
  });

  it('a failing head gets a failed check with the fix, and no review', () => {
    const t = setup({ commits: ['feat without trailers'] });
    const r = t.run([
      '--status',
      'success',
      '--event',
      'pr_pushed',
      '--context',
      JCTX,
      '--pr',
      '9',
    ]);
    expect(r.code, r.err).toBe(0);
    const [c] = checks(t.calls());
    expect(c.conclusion).toBe('failure');
    expect(c.output.summary).toContain('has no "Spec: shoot.burst@aaaaaaaaaaaa" trailer');
    expect(dispatches(t.calls())).toEqual([]);
  });

  it('an already reviewed head or a legacy review-branch request is not re-reviewed', () => {
    const t = setup({ reviews: [{ commit_id: HEAD }] });
    expect(
      t.run(['--status', 'success', '--event', 'pr_pushed', '--context', JCTX, '--pr', '9']).out,
    ).toContain('already reviewed');
    const u = setup();
    const g = (...a: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], {
        cwd: u.state,
        env: { ...process.env, GIT_COMMITTER_DATE: '2026-12-01T11:00:00Z' },
      });
    g('init', '-q');
    g('commit', '-q', '--allow-empty', '-m', 'review O/app#9');
    g('update-ref', 'refs/remotes/origin/specages/app/review', 'HEAD');
    expect(
      u.run(['--status', 'success', '--event', 'pr_pushed', '--context', JCTX, '--pr', '9']).out,
    ).toContain('review branch');
    expect(dispatches(u.calls())).toEqual([]);
  });

  it('refuses a context that does not match jurisdiction.yaml', () => {
    const t = setup();
    const bad = JSON.stringify({ project: 'app', repo: 'O/app', data_repo: 'O/elsewhere' });
    expect(
      t.run(['--status', 'success', '--event', 'pr_pushed', '--context', bad, '--pr', '9']).code,
    ).toBe(1);
    expect(t.run(['--status', 'success', '--context', JCTX, '--pr', '9']).code).toBe(2); // no --event
    expect(t.calls()).toEqual([]);
  });

  it('ci_failed: nothing unless taken over; then one ci_fixer per head', () => {
    const t = setup();
    expect(
      t.run(['--status', 'success', '--event', 'ci_failed', '--context', JCTX, '--pr', '9']).code,
    ).toBe(0);
    expect(dispatches(t.calls())).toEqual([]);
    t.run(['--status', 'skipped', '--event', 'ci_failed', '--context', JCTX, '--pr', '9']);
    const r = t.run([
      '--status',
      'skipped',
      '--event',
      'ci_failed',
      '--context',
      JCTX,
      '--pr',
      '9',
    ]);
    expect(r.out).toContain('already dispatched');
    const ds = dispatches(t.calls());
    expect(ds).toHaveLength(1);
    expect(ds[0].prompt).toBe('O/specage:prompts/amend.md@main');
    expect(ds[0].context).toMatchObject({
      kind: 'ci_fixer',
      spec_ids: ['shoot.burst@aaaaaaaaaaaa'],
      head_sha: HEAD,
    });
  });

  it('dispatch callback for a verified implement PR posts the check and requests the review', () => {
    const t = setup();
    const ctx = JSON.stringify({
      project: 'app',
      repo: 'O/app',
      issue: 7,
      kind: 'implement',
      spec_ids: ['shoot.burst@aaaaaaaaaaaa'],
      attempt: 1,
      max_attempts: 2,
      invocation: 'inv-1',
    });
    const r = t.run(['--status', 'success', '--context', ctx, '--pr', '9', '--issue', '7']);
    expect(r.code, r.err).toBe(0);
    expect(checks(t.calls())[0].conclusion).toBe('success');
    expect(dispatches(t.calls()).map((d) => d.context.kind)).toEqual(['review']);
    expect(t.invocations()[0]).toMatchObject({ kind: 'reviewer', parent: 'inv-1', pr: 9 });
    // a review run's own callback never requests another review
    const rv = JSON.stringify({
      project: 'app',
      repo: 'O/app',
      kind: 'review',
      spec_ids: [],
      attempt: 1,
      max_attempts: 1,
    });
    t.run(['--status', 'success', '--context', rv, '--pr', '9']);
    expect(dispatches(t.calls())).toHaveLength(1);
  });

  it('while specage redispatches a correction, the check stays in progress', () => {
    const t = setup({ commits: ['no trailers'] });
    const ctx = JSON.stringify({
      project: 'app',
      repo: 'O/app',
      issue: 7,
      kind: 'implement',
      spec_ids: ['shoot.burst@aaaaaaaaaaaa'],
      attempt: 1,
      max_attempts: 2,
    });
    expect(t.run(['--status', 'success', '--context', ctx, '--pr', '9', '--issue', '7']).code).toBe(
      0,
    );
    expect(checks(t.calls())[0]).toMatchObject({ status: 'in_progress' });
    expect(dispatches(t.calls()).map((d) => d.context.kind)).toEqual(['amend']);
  });
});

describe('specage jurisdiction', () => {
  const run = (args: string[]) =>
    spawnSync('node', [BIN, 'jurisdiction', ...args], { encoding: 'utf8' });
  it('validates the checked-in index and answers in/out', () => {
    expect(run(['validate']).status).toBe(0);
    const d = mkdtempSync(join(tmpdir(), 'specage-j-'));
    const f = join(d, 'j.yaml');
    writeFileSync(
      f,
      "version: 1\nentries:\n  - {repo: O/app, branches: ['specage/*'], context: {project: app, repo: O/app, data_repo: O/data}}\n",
    );
    const yes = run(['check', 'O/app', '--branch', 'specage/x', '--file', f]);
    expect(yes.status).toBe(0);
    expect(JSON.parse(yes.stdout)).toMatchObject({ in: true, context: { project: 'app' } });
    expect(run(['check', 'O/app', '--branch', 'main', '--file', f]).status).toBe(1);
    writeFileSync(f, 'version: 2\nentries: []\n');
    expect(run(['validate', '--file', f]).status).toBe(1);
  });
});
