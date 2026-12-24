# specage as a the-intern policy provider

the-intern knows the *concept* of a policy provider (the-intern/docs/policy-providers.md,
TheDeepestSpace/the-intern#404). specage registers as one and owns everything specage-specific:
which repos and branches it governs, the rules agents follow there, how they are enforced, and what
happens after a run. Project repos stay unaware of both: the only repo-visible artifacts are the
`Spec:` / `Spec-Release:` trailers (and the `specage/verify` check run, which lives on GitHub, not
in the repo).

| piece | where | what |
| --- | --- | --- |
| jurisdiction | `jurisdiction.yaml` (this repo, `main`) | project repo + branch globs → `{project, repo, data_repo}` context |
| policy | `prompts/policy.md` | rules for every in-jurisdiction run (trailers, merge-only, no reviewers, no data-repo writes) |
| enforcement | `specage/verify` check run | posted by `specage callback` on the PR head (`packages/cli/src/verify.ts`) |
| callbacks | `.github/workflows/callback.yml` | verify, check run, review request once per head SHA, taken-over fixers |

## Jurisdiction index (`jurisdiction.yaml`)

It uses the-intern's index format, plus specage rules (`specage jurisdiction validate` runs in CI):

```yaml
version: 1
entries:
  - repo: TheDeepestSpace/calculator
    branches: ['specage/*']        # omitted = the whole repo, issues included
    context: {project: calculator, repo: TheDeepestSpace/calculator, data_repo: TheDeepestSpace/specage-data}
    access: [{repo: TheDeepestSpace/specage-data, scope: read}]
```

- The-intern's rules apply: unknown keys are rejected, `version` must be `1`, `context` is at most
  8000 characters, `access` scopes are `read` or `read/write`, and the first matching entry wins.
- `context` needs `project`, `repo` and `data_repo`. `repo` must equal the entry's `repo`, because
  callback payloads carry no repo of their own. A project maps to one code repo.
- **Onboarding a project** is a PR to this file only. To check an entry, run
  `specage jurisdiction check <owner/repo> --branch <b>` (exit 0 = in, 1 = out).
- Later, the file can be replaced by a callable check (a workflow or endpoint) with the same result
  shape. Only the `jurisdiction` key of the registration changes.

## Registration (the-intern `agentic.yaml`)

The registration is the-intern's follow-up step (see Migration):

```yaml
policy_providers:
  specage:
    identity: specage-app[bot]                 # same login as dispatch.callers
    targets: ['TheDeepestSpace/*']
    required: true                             # unreadable index/prompt = fail closed
    jurisdiction:
      file: { repo: specage, path: jurisdiction.yaml, ref: main }
    policies:
      prompts: [{ repo: specage, path: prompts/policy.md, ref: main }]
      access: [{ repo: specage_data, scope: read }]
    callbacks:
      - { repo: specage, workflow: callback.yml, events: [run_completed, pr_pushed, ci_failed, merge_conflict] }
    # takes_over: [ci_failure, merge_conflict]   # optional: specage dispatches its own fixers (below)
```

## Callbacks (`callback.yml`)

`callback.yml` takes the-intern's eight inputs: `status`, `run_url`, `pr`, `issue`, `branch`,
`head_sha`, `context` and `event`. The context tells the two callback shapes apart:

- **Dispatch callback:** `context` has `kind`. It is the context specage put into a `dispatch_agent`
  run. The flow is unchanged: verify, then redispatch with a correction or mark the work item.
- **Provider callback:** `context` is a jurisdiction context, and `event` is set. The context must
  match `jurisdiction.yaml` (same project, code repo and data repo), and the PR's head branch must
  be in jurisdiction. Otherwise the callback fails or does nothing.

The payload is only a hint. The PR, its commits, reviews and the trail are re-read every time.
The work item that tracks the PR (`work.yaml`, matched by PR number, else by issue or the PR body's
`Closes #N`) supplies the claims.

| event / status | action |
| --- | --- |
| any event, open PR | post `specage/verify` on the current head: `success`, or `failure` with an actionable summary, or `neutral` when no work item tracks the PR |
| `run_completed`, `pr_pushed` (`success`) | request a review of the head if it verified clean (rules below) |
| `ci_failed`, `merge_conflict` (not `skipped`) | nothing else: the-intern's generic fixer handles it with `policy.md`; its push comes back as `pr_pushed` |
| `ci_failed`, `merge_conflict` (`skipped` = taken over) | dispatch specage's `ci_fixer` / `conflict_resolver` (`prompts/amend.md`), once per head SHA |

Dispatch callbacks for worker kinds (`implement`, `amend`, `ci_fixer`, `conflict_resolver`) also
post the check. While specage itself redispatches a correction, the check is `in_progress`, so the
generic CI fixer doesn't race the redispatch. A verified, open worker PR then gets the same review
request.

### Review requests: once per head SHA, no loops (absorbs #84, #236)

specage dispatches the reviewer itself through `dispatch_agent` (`prompts/review.md`, with
`head_sha` in the context). It does not push `review …` commits as specage-app, because the-intern's
legacy review trigger only fires for the-intern-bot's commits. It requests a review unless one of
these applies:

- the run was a `review` or `planner` run, or it didn't succeed;
- the PR is closed, merged or a draft, isn't tracked, or failed verification;
- a submitted review already has `commit_id` equal to the head SHA;
- `invocations.yaml` already has a `reviewer` invocation for this PR and head SHA (the dedupe record;
  it also shows the request in the UI);
- the review branch has a `review <owner/repo>#<n>` commit newer than the head commit. Legacy agents
  push these until the-intern's migration step, so no head gets two reviews during the transition.

A review never pushes, so it can't trigger another review. A fix pushed after request-changes is a
new head, which gets exactly one new review.

## Who dispatches what

| run | dispatched by |
| --- | --- |
| planner | specage server on spec save, `dispatch_agent` + `prompts/discovery.md` (#42) |
| implement, amend | trail `outbox/` → `fire-outbox.yml` → `dispatch_agent` |
| correction redispatch | `specage callback` (dispatch callback) |
| review / re-review | `specage callback`, once per verified head SHA |
| CI fix, conflict fix | the-intern's generic `ci_fixer` / `conflict_fixer` with `policy.md`; specage's own via `takes_over` (above) |
| comment-driven change | the-intern's default comment agent with `policy.md` |

After migration step 3, nothing needs the-intern's `specage_planner`, `specage_reviewer`,
`specage_implementer`, `specage_pr`, `ci_fixer_specage`, `conflict_fixer_specage`,
`specage_ci_fixer_pr`, `specage_conflict_fixer_pr`, `specage_rereview_pr` or `specageBlock()`.

## Permissions

The specage App needs **Checks: write** on project repos for `specage/verify`. Without it, posting
the check fails without breaking the callback: it logs `specage/verify not posted` and verification
and review requests carry on. The other permissions are unchanged: Contents read/write on the data
repo, Pull requests and Issues read on project repos, and Actions write on the-intern. the-intern's
App needs Actions write on this repo to fire `callback.yml`.

## Migration

The steps run in this order, so nothing breaks partway:

1. **the-intern: generic mechanism** (the-intern#405). `policy_providers` is empty, so the change is
   inert.
2. **specage: this change.** It adds `jurisdiction.yaml`, `prompts/policy.md`, the `specage/verify`
   check, provider callbacks with `event`, and review requests from the callback. It is backward
   compatible:
   - dispatch callbacks without `event` behave as before;
   - the legacy agents' `review …` commits are honoured as earlier requests;
   - a missing Checks permission is not fatal.
   Grant the App Checks: write once this is merged.
3. **the-intern: register specage** with the snippet above. In the same PR, delete the specage agents
   listed above and `specageBlock()`, including its "re-request review" paragraph. From then on the
   generic agents cover `specage/*` PRs with `policy.md`, and reviews come only from specage.
4. **Optional:** add `takes_over: [ci_failure, merge_conflict]` if specage should run its own
   fixers. Rename `specage.yml` and move the `specage_outbox` relay next to the provider entry
   (the-intern#404, step 5).

To roll back step 3, revert it. The legacy agents return, and the step-2 dedupe still prevents
double reviews.
