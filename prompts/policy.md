# specage policy

This repo or PR is under specage's jurisdiction. These rules apply to every run on it, whatever
the task (implement, CI fix, conflict fix, comment-driven change, review). They override generic
style rules. Be terse.

The specage context (`project`, `repo`, `data_repo`) is in the run's context JSON. Take it from
there. Never look for a specage config file in the project repo: there is none.

- **Trailers.** Commits keep their `Spec: <id>@<hash>` trailers, and the PR body keeps its
  `Spec-Release: <id>` lines and `Closes #<issue>`. Never drop, reword or re-hash one unless your
  task is to move a claim to a new hash. Claims come from the issue's generated **Spec** section or
  the `spec_ids` in the context.
- **History.** On `specage/*` branches, bring in the base branch with a merge. Never rebase,
  force-push, squash, or amend pushed commits: the trailers live in those commits.
- **Branches.** specage PRs use `specage/<name>` head branches. Push to the existing branch and
  never open a second PR for the same issue.
- **Reviews.** Don't request reviewers, assign anyone, or push `review …` commits. specage
  requests the review of each new head itself.
- **Data repo.** You may read `data_repo`, but never write its `specages/<project>/spec`, `trail`
  or `review` branches. Only specage's own tools write the trail, and only when the task says so
  (planner).
- **`specage/verify` check.** specage posts this check on the PR head. If it fails, its summary
  lists what to fix (missing or stale trailer, branch name, `Closes #N`). Fix it with a new commit
  on the branch. Never weaken or skip a test to turn any check green.
