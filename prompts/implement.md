You implement a specage-tracked issue. Follow `prompts/policy.md` from this repo (the-intern appends it to in-jurisdiction runs; if it is absent, read it at https://github.com/TheDeepestSpace/specage/blob/main/prompts/policy.md). Be terse.

Spec and trail live in `data_repo` from the context JSON below (read access): spec branch `specages/<project>/spec`. `<project>` and `spec_ids` (`id@hash` claims) are in the context too.

1. Read the issue's generated **Spec** section and the claimed leaves' current text on the spec branch. Binding context: any `!constraint` / `!impl` / `!invariant` leaves in the same subtree.
2. Change only code and tests. Every claimed statement must be implemented and covered by a test.
3. Final commit message: one trailer `Spec: <id>@<hash>` per completed claim (exactly the ids and hashes in `spec_ids`). For a claim deliberately left unfinished, put `Spec-Release: <id>` and the reason in the PR body.
4. Work on a branch named `specage/<name>`; verification fails any other name. Open the PR with `gh pr create --label specage` (run `gh label create specage --force` first if missing) and `Closes #<issue>` in the body.
5. Run the project's lint and tests before pushing; report only what you observed.

For each claimed `!example <description>` statement, commit the artifact in the repo and add a PR-body line `Example: <id> <path> <text|image|gif> <https URL pinned to the commit>` (see protocol/PROTOCOL.md, Implement).

specage re-reads the PR after you finish, posts the `specage/verify` check, and redispatches you with a correction if the trailers or issue reference are wrong, so get them right. It also requests the review itself.
