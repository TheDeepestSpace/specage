# Agent prompts

Prompts for the-intern `dispatch_agent` runs, referenced as
`TheDeepestSpace/specage:prompts/<name>.md@<ref>` (the-intern allowlists
`prompts/*.md` on `main` and `v*`). The dispatch `context` JSON
(`{project, repo, data_repo, spec_ids, attempt, max_attempts, kind, head_sha?}`) is appended by the-intern.

| file | used for |
| --- | --- |
| `implement.md` | implement a filed issue (opens a PR) |
| `amend.md` | amend an open PR (`pr=N`): spec moved, review findings, verifier correction; also used for `ci_fixer` (CI failure) and `conflict_resolver` (merge conflict) |
| `review.md` | review an implement PR against the spec; dispatched by `specage callback` once per verified head SHA |
| `policy.md` | rules for **any** the-intern run on an in-jurisdiction repo/PR (`jurisdiction.yaml`); appended by the-intern as specage's policy-provider prompt (see `docs/policy-provider.md`) |
| `discovery.md` | the planner session for a spec commit (reconcile ladder, filing). dispatched by the specage server on spec save through `dispatch_agent` with no issue/PR target; context carries `before`/`after` (the cursor and the new spec commit) |

specage verifies the result itself (`specage callback`): the agent's claim of
success is never trusted. The result is posted as the `specage/verify` check run
on the PR head. Agents never request reviews: the callback does.
