// specage as a the-intern policy provider (docs/policy-provider.md): the pure parts of callback
// handling. Enforcement is a `specage/verify` check run on the PR head (no files in project repos),
// and review requests are made by specage itself, once per head SHA.
import YAML from 'yaml';
import type { DispatchContext } from './dispatch.js';
import { verifyPr, type PrFacts } from './verify.js';

export const CHECK_NAME = 'specage/verify';

/** the-intern provider callback events (the-intern/docs/policy-providers.md, Callbacks). */
export const EVENTS = ['run_completed', 'pr_pushed', 'ci_failed', 'merge_conflict'] as const;
export type ProviderEvent = (typeof EVENTS)[number];
export type RunStatus = 'success' | 'failure' | 'cancelled' | 'skipped';

/** Claims of the work item tracking a PR (by PR number, else by issue), from `work.yaml` text. */
export function claimsFor(
  workYaml: string | null,
  at: { pr?: number; issue?: number },
): { issue?: number; spec_ids: string[] } | null {
  const items: any[] = (workYaml ? YAML.parse(workYaml)?.items : null) ?? [];
  const it =
    (at.pr && items.find((i) => i?.pr === at.pr)) ||
    (at.issue && items.find((i) => i?.issue === at.issue)) ||
    null;
  if (!it) return null;
  const claims = it.claims && typeof it.claims === 'object' ? it.claims : {};
  return {
    ...(typeof it.issue === 'number' ? { issue: it.issue } : {}),
    spec_ids: Object.entries(claims).map(([id, c]: [string, any]) => `${id}@${c?.hash}`),
  };
}

/** Issue a PR body closes (`Closes #N`), if any. */
export const closedIssue = (body: string): number | undefined => {
  const m = /\b(?:closes|fixes|resolves)\s+#(\d+)\b/i.exec(body);
  return m ? Number(m[1]) : undefined;
};

/**
 * Verification for a PR: problems from `verifyPr` against the tracking work item's claims, or
 * `null` when no work item tracks it (nothing to verify against: the check is neutral).
 */
export function verifyTracked(
  pr: PrFacts,
  ctx: Pick<DispatchContext, 'spec_ids'> | null,
  issue?: number,
): string[] | null {
  return ctx ? verifyPr(pr, { spec_ids: ctx.spec_ids } as DispatchContext, issue) : null;
}

/** Body of `POST /repos/{repo}/check-runs`. The summary is what the-intern's CI fixer reads. */
export function checkRunBody(
  headSha: string,
  problems: string[] | null,
  o: { project: string; runUrl?: string } = { project: '' },
): Record<string, unknown> {
  const fix = [
    '',
    'How to fix (on this branch; merge, never rebase or force-push):',
    '- add a commit whose message ends with the missing `Spec: <id>@<hash>` trailer(s), exactly as listed above;',
    '- or put `Spec-Release: <id>` and the reason in the PR body for a claim left unfinished;',
    '- keep `Closes #<issue>` in the PR body and the `specage/<name>` head branch.',
    'Claims and hashes come from the issue\u2019s generated Spec section.',
  ];
  const [conclusion, title, summary] =
    problems === null
      ? ['neutral', 'no specage work item tracks this PR', 'Nothing to verify.']
      : problems.length
        ? [
            'failure',
            `${problems.length} specage problem(s)`,
            [...problems.map((p) => `- ${p}`), ...fix].join('\n'),
          ]
        : ['success', 'specage claims verified', 'Trailers, branch name and issue link are fine.'];
  return {
    name: CHECK_NAME,
    head_sha: headSha,
    status: 'completed',
    conclusion,
    ...(o.runUrl ? { details_url: o.runUrl } : {}),
    output: { title, summary: o.project ? `${summary}\n\nproject: ${o.project}` : summary },
  };
}

export interface ReviewInputs {
  repo: string;
  /** run kind: a dispatch kind, or `policy` for a provider callback */
  kind: DispatchContext['kind'] | 'policy';
  status: RunStatus;
  pr: PrFacts | null;
  /** verification problems (null = untracked PR) */
  problems: string[] | null;
  /** commit_ids of submitted PR reviews */
  reviewedShas: string[];
  /** review-branch log, newest first: legacy `review <owner/repo>#<n>` requests pushed by agents */
  reviewLog: { date: string; subject: string }[];
  /** raw `invocations.yaml` items */
  invocations: any[];
}

export type ReviewDecision = { request: true } | { request: false; reason: string };

/**
 * Whether to dispatch a review of the PR's current head. Once per head SHA, no loops: never for
 * review/planner runs, failed runs, untracked/failing/draft/closed PRs, or a head that already has
 * a review, a review dispatch, or a review-branch request made after the head commit.
 */
export function reviewDecision(i: ReviewInputs): ReviewDecision {
  const no = (reason: string): ReviewDecision => ({ request: false, reason });
  if (i.kind === 'review' || i.kind === 'planner') return no(`${i.kind} run`);
  if (i.status !== 'success') return no(`run ${i.status}`);
  const pr = i.pr;
  if (!pr) return no('no pull request');
  if (pr.merged || pr.state !== 'open')
    return no(`PR #${pr.number} is ${pr.merged ? 'merged' : pr.state}`);
  if (pr.draft) return no(`PR #${pr.number} is a draft`);
  if (!pr.head_sha) return no('PR head unknown');
  if (i.problems === null) return no('no specage work item tracks this PR');
  if (i.problems.length) return no('verification failed');
  if (i.reviewedShas.includes(pr.head_sha))
    return no(`head ${pr.head_sha.slice(0, 7)} already reviewed`);
  if (
    i.invocations.some(
      (x) => x?.kind === 'reviewer' && x.pr === pr.number && x.head_sha === pr.head_sha,
    )
  )
    return no(`review of ${pr.head_sha.slice(0, 7)} already requested`);
  const subject = `review ${i.repo}#${pr.number}`;
  const head = pr.head_date ? Date.parse(pr.head_date) : NaN;
  if (
    i.reviewLog.some(
      (l) =>
        l.subject.trim().toLowerCase() === subject.toLowerCase() &&
        Number.isFinite(head) &&
        Date.parse(l.date) >= head,
    )
  )
    return no('review already requested on the review branch');
  return { request: true };
}

/** A fixer dispatch already made for this PR head (taken-over ci_failed / merge_conflict). */
export const fixerDispatched = (
  invocations: any[],
  kind: 'ci_fixer' | 'conflict_resolver',
  pr: number,
  headSha: string,
) => invocations.some((x) => x?.kind === kind && x.pr === pr && x.head_sha === headSha);

/** Raw items of `invocations.yaml` text. */
export const invocationItems = (text: string | null): any[] =>
  (text ? YAML.parse(text)?.items : null) ?? [];

/** Parse `git log --format=%cI%x09%s` output. */
export const parseReviewLog = (log: string) =>
  log
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [date, ...rest] = l.split('\t');
      return { date, subject: rest.join('\t') };
    });
