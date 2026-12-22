# Deploying the server (HUMAN steps marked)

1. **HUMAN** Create the Fly app and volume in the separate org: `flyctl apps create <name> -o <org>`, `flyctl volumes create specage_data --size 1 --region yyz`.
2. **HUMAN** Decide the final hostname (passkeys bind to it).
3. Generate the GitHub App manifest: `node packages/server/dist/admin.js app-manifest https://<host>`; **HUMAN** submits it at
   https://github.com/settings/apps/new (manifest flow), installs the App on the data repo (`specage-data`), and keeps the private key.
4. **HUMAN** Set Fly secrets: `SESSION_SECRET` (`openssl rand -base64 32`), `OWNER_PUBKEY` (`cat ~/.ssh/id_ed25519.pub`),
   `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY`, `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_CLIENT_SECRET`, `PUBLIC_URL`,
   and `SPECAGE_DATA_REPO` if it is not `TheDeepestSpace/specage-data`.
5. **HUMAN** In this repo: secret `FLY_API_TOKEN`, variable `FLY_APP`. Pushes to `main` that touch the server, web, core or `deploy/` then deploy.
6. Visit `/signup`, sign the challenge with the owner key, create the passkey.

Local UI work without GitHub: `npm run build && npm run dev:fake` (real server, in-memory GitHub, dev-only).

## Dispatch invocation cards (external dispatchers)

Every dispatch is one card in `invocations.yaml` on the trail branch. `callback.yml` checks out any dispatch whose
context carries `invocation` (kind from `invocation_kind`). The review dispatch is fired by the-intern's webhook, not by
this repo, so its dispatcher checks the reviewer in and out itself:

```
specage invocation --id <inv> --kind reviewer --nodes <spec ids> --status queued   --state-dir <trail checkout>
specage invocation --id <inv> --kind reviewer --status running                      # alias of in_progress
specage invocation --id <inv> --status done|failure                                  # done = success
```

Commit and push the trail checkout (`specage state commit`) after each call. If the review dispatch context includes
`invocation`, `callback.yml` does the final check-out.
