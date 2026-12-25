# REVIEW.md

What to check first when reviewing an OpenTV pull request, whether the
reviewer is a person or an AI tool. CI already runs typecheck, harness lint,
offline tests, browser tests, desktop budgets, gitleaks and actionlint; do not
repeat what a green check proves. Report only findings with a concrete failure
scenario. Skip style preferences the linters do not enforce.

Directory rules live in [AGENTS.md](AGENTS.md), [desktop/AGENTS.md](desktop/AGENTS.md),
[server/AGENTS.md](server/AGENTS.md) and [web/AGENTS.md](web/AGENTS.md).

## Blocking

1. **Installed users.** Does the change alter behavior for people upgrading with
   existing config, projects, profiles or MCP host entries? Look for renamed
   stored keys, removed fallbacks, new validation that rejects old data, and
   changed tool names or arguments. Require a migration path and a test with
   the old shape.
2. **Identity.** No change to the `opendesign-tv://` protocol, `.opendesign-tv.zip`
   exports, app IDs, data directories, keychain service names or R2 paths
   without an explicit plan in the PR.
3. **Security boundaries.** New `/api` routes stay behind `guardApiRequests`.
   Renderer code gets no new Node access. No secrets, tokens or local paths in
   logs, telemetry or error messages. Child processes take argument arrays.
4. **New restrictions.** Allowlists, timeouts, path checks and auth added by the
   PR must still accept Windows paths, paths with spaces or Chinese characters,
   proxy and corporate CA setups, and existing external agent connections.
5. **Tests.** A behavior fix comes with a test that fails without it. Existing
   assertions are not deleted or loosened without a stated reason. Tests never
   write into the real home, such as `~/.agents/skills`, `~/.claude/skills` or
   MCP host configs.
6. **Tracking.** Events follow [docs/TRACKING.md](docs/TRACKING.md): one emitter,
   registered `(area, element)` pairs, no user content, and docs and tests
   updated in the same PR.
7. **Provider & audio state invariants.** Switching an audio node's model must
   clear or synchronize `speakerVoice` and `voiceSource` alongside `voiceId` so
   stale voices never conflict or leak across providers. `listAiapbotModels`
   must parse capabilities inline from `/v1/models` with zero extra audio HTTP
   requests, and `READER` / `data:video/` review payloads must stay on
   OpenDesign rather than routing to BYOK/Aiapbot.

## Needs evidence in the PR

- Main process or sidecar changes: `mainStartup` for the prod and
  `OPENTV_API_ENV=test` builds (limit 210,000 bytes), and a packaged launch or
  an entry in the untested list.
- UI changes: before and after screenshots.
- Anything that can only be verified on macOS or Windows hardware: listed as
  untested so a maintainer can run it.

## Not blocking

Naming and formatting the linters accept, refactors outside the PR's scope, and
speculative edge cases without a reachable path. Mention these at most once.
