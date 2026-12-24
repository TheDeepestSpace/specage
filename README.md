# specage

A human-written, structured, natural-language spec for a project, plus a trace linking each spec node to the evidence that it is implemented.
An agent ([the-intern](https://github.com/TheDeepestSpace/the-intern)) is dispatched with the node-level diff of the spec, reconciles it against what exists,
and files or amends issues and PRs only where there is a real gap.

Specs and traces for every project live in one private data repo ([specage-data](https://github.com/TheDeepestSpace/specage-data)),
as orphan branch pairs `specages/<project>/spec` and `specages/<project>/trail`, dispatched by commit: a commit on `specages/<project>/spec` starts the-intern (see [Setup](#setup)).
Issues, PRs and Pages stay on each project's own repo.

- Language: [`protocol/GRAMMAR.md`](protocol/GRAMMAR.md). Agent runbook: [`protocol/PROTOCOL.md`](protocol/PROTOCOL.md). Both are usable by hand.
- Build spec: [`SPECAGE-HANDOFF.md`](SPECAGE-HANDOFF.md).

## Packages

| Package | |
|---|---|
| `packages/core` | parser, hashing, lint, node-level diff, zod schemas for state |
| `packages/cli` | `specage parse \| lint \| hash \| diff \| state \| cursor \| outbox \| render` |
| `packages/web` | read-only renderer (GitHub Pages) and the CodeMirror editor |
| `packages/server` | Fly.io server: passkeys, owner-key sign-up, fixed GitHub API |
| `packages/action` | composite actions used by the data-repo workflows |

## Use

```sh
npx --yes github:TheDeepestSpace/specage#v0 lint my.specage
```

Docs: [`docs/security.md`](docs/security.md), [`docs/spikes.md`](docs/spikes.md) (not yet run), [`docs/deploy.md`](docs/deploy.md).

## Setup

Projects are added in the web UI (home page, **Add project**, passkey step-up): pick a repo the specage GitHub App can see, review the preview, create.
The server (using the App installation token only; no PATs, nothing secret written to the data repo) creates `specages/<project>/spec` and `.../trail` from `templates/` and the `specage-dispatch` / `specage` labels on the project repo. It is idempotent: existing branches are left alone.
The project name currently equals the repo name; Pages publishing is off.

**App permissions:** Contents: read & write on the data repo, Issues: read & write and Metadata: read on project repos. A missing permission shows up as a 403 with the permission named. The data repo must already have at least one commit.

**Dispatch on commit:** saving in the editor commits to `specages/<project>/spec`. The server lints on save and commits; it files no issue. The cursor is the last dispatched commit, stored as the ref `refs/specage/dispatched/<project>` in the data repo (replaces `dispatch/*` tags). The agent diffs from the cursor to the dispatched sha and advances the cursor itself once it has handled the dispatch (see `protocol/PROTOCOL.md`). On a successful save the server itself fires the planner through `dispatch_agent` (`dispatcher.yml`, prompt `prompts/discovery.md`, no issue/PR target) with `context = {project, repo, kind: planner, before: <cursor>, after: <sha>}`; this needs the App to have Actions: write on the-intern. A failed dispatch does not fail the save (`planner: "failed"` in the response); the cursor stays put, so the next save's range covers it. Stale or lint-failing saves dispatch nothing, so there is one run per committed save. The old push-webhook route (the-intern#253, `specage_planner` trigger) is superseded.

**Agent dispatch (`dispatch_agent`):** implement/amend/review runs go through the-intern's generic `dispatch_agent` (the-intern knows nothing about specage). `specage outbox fire` / `specage callback` call `dispatcher.yml` as `specage-app[bot]` with a `dispatch` JSON: prompt `TheDeepestSpace/specage:prompts/<kind>.md@<ref>` (see `prompts/`), target repo + issue/`pr`, read access to the data repo, `callback = specage/callback.yml`, and `context = {project, repo, issue, spec_ids, kind, attempt, max_attempts}`. When the run ends, `.github/workflows/callback.yml` re-reads the PR from GitHub (the payload is only a hint) and `specage callback` verifies it: every claim has a valid `Spec: <id>@<hash>` trailer (right ids, current hashes, or `Spec-Release:` in the body) and the body says `Closes #N`. Wrong and `attempt < max_attempts` → redispatch to the same PR with a corrective prompt and `attempt+1`; wrong at the cap, or a closed PR → work item `needs_human`; `failure`/`cancelled` → `failed`; OK → `in_review` (or `merged`). States are written to `work.yaml` on the trail branch. The discovery (planner) session is dispatched the same way, without a target (the-intern#280); its callback only reports success/failure, there is nothing to verify or retry.

**Policy provider:** specage is a the-intern policy provider (see [`docs/policy-provider.md`](docs/policy-provider.md)). `jurisdiction.yaml` maps project repos and `specage/*` branches to their context, and `prompts/policy.md` holds the rules for any agent run there. The callback posts a `specage/verify` check run on the PR head and dispatches the review of each verified head once. Agents no longer push `review …` commits.

Required setup: the specage App needs *Actions: write* on the-intern, *Contents: write* on the data repo, and *Pull requests: read* and *Checks: write* on project repos; its login (`specage-app[bot]`) must be in the-intern's `dispatch.callers` (already seeded) and the-intern's App needs *Actions: write* on this repo. Set the repo variable `SPECAGE_APP_ID` and secret `SPECAGE_APP_PRIVATE_KEY` for `callback.yml` (optional vars: `INTERN_REPO`, `SPECAGE_DATA_REPO`). Prompts are pinned by ref: the-intern only accepts `main` and `v*` refs. `specage=true` is gone.

**Commit identity:** the server sends no `author`/`committer` on git commits, so GitHub attributes them to the installation token's bot: login `<app-slug>[bot]`, email `<bot-id>+<app-slug>[bot]@users.noreply.github.com` (look up the id with `GET /users/<app-slug>[bot]`). The-intern worker's `SPECAGE_BOT_LOGIN` must be exactly that login, since it only dispatches pushes whose sender matches.

**One-time webhook setup:** in the specage App settings enable the webhook, set its URL to the worker's URL, set the same secret as the worker's webhook secret, subscribe to **Push** events, and add the data repo to the worker's allowlist. Pushes made outside the server (plain `git push`) reach the worker but are dispatched the same way.

**Not covered by this path:** outbox fan-out (`specage-trail.yml`, needs a token and the App's Workflows permission) and Pages publishing are no longer provisioned by init.

## Visual tests

See [CONTRIBUTING.md](CONTRIBUTING.md#visual-snapshots) for the Playwright visual tests and how to update snapshots.
