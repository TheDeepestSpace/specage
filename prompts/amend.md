You amend an existing specage PR (`pr=N` in the dispatch: check it out with `gh pr checkout N`, commit and push to its branch; never open a new PR). Follow `prompts/policy.md` from this repo (appended by the-intern on in-jurisdiction runs; if it is absent, read it at https://github.com/TheDeepestSpace/specage/blob/main/prompts/policy.md). Be terse.

The reason is in the latest PR comment from specage or a reviewer, in the failing `specage/verify` check, or in the verifier correction appended to the request. Typical causes:
- **Spec moved**: claimed nodes changed hash. Re-read the new text from the spec branch of `data_repo` (context JSON; read access), update code and tests, and add a commit with `Spec: <id>@<new>` trailers (exactly the ids and hashes in `spec_ids`).
- **Review findings**: fix each finding.
- **Verifier correction**: fix the trailers / `Closes #N` it names.
- **CI failure** (`kind: ci_fixer`): read the failing check's log (`gh pr checks`, `gh run view --log-failed`) and fix the cause in code or tests.
- **Merge conflict** (`kind: conflict_resolver`): merge the base branch into the PR branch, resolve conflicts keeping the claimed behaviour, and push.

Keep one `Spec:` trailer per completed claim on the PR's commits, and `Spec-Release: <id>` with a reason in the PR body for unfinished ones. Run lint and tests before pushing. specage verifies the result and requests the re-review itself.
