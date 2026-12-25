# server/AGENTS.md

Local Hono API, project store, workflows, media pipeline, providers and the
Streamable HTTP MCP at `/mcp`. The desktop app bundles this tree as its sidecar.
Root [AGENTS.md](../AGENTS.md) still applies.

## Runtime rules

- Node runs these files with `--experimental-strip-types`. Use only erasable
  TypeScript: no `enum`, `namespace` or constructor parameter properties.
- Accept the environment as an argument from the caller, as `toolchainDirs` in
  [toolchain.ts](toolchain.ts) does. The harness rule `od/no-process-env` flags
  direct reads, and tests need to inject a fake env.
- `guardApiRequests` in [request-guard.ts](request-guard.ts) runs on every `/api`
  route. It limits reads to local requests and rejects writes from untrusted
  origins. Keep new routes under that prefix and do not bypass the guard.
- The stdio server in `../mcp/index.ts` speaks JSON-RPC on stdout. Code it imports must log to stderr.
- Spawn tools through [child-processes.ts](child-processes.ts) with an argument
  array. Paths may contain spaces, Chinese characters or Windows separators.
- Report errors with `classifyTrackingError()` categories in telemetry, never raw
  stderr, prompts, keys or absolute paths. See [docs/TRACKING.md](../docs/TRACKING.md).

## Keep tests out of the user's home

The server writes into directories other agents read. A test that uses the real
home leaves data in the developer's own tools.

- `SkillStore` writes in two places. Isolate both, as
  `tests/skill-marketplace.test.ts` does:
  - Install targets are `~/.agents/skills` and `$CLAUDE_CONFIG_DIR/skills`
    (default `~/.claude/skills`). Pass `env` with a temporary `HOME` and
    `USERPROFILE` and set `CLAUDE_CONFIG_DIR` inside it, because an inherited
    `CLAUDE_CONFIG_DIR` wins over `HOME`. An explicit target directory also works.
  - Its cache, custom skills and state live under `homeDir`. That defaults to
    `OPENTV_HOME` or `os.homedir()/.opentv` and ignores the injected `HOME`, so
    pass a temporary `homeDir` (or `OPENTV_HOME`).
- `npm run setup` and [mcp/hosts.ts](mcp/hosts.ts) edit the configs of Codex,
  Claude Code, Claude Desktop, Cursor, OpenCode and other MCP hosts. Exercise
  them only against a temporary home.
- Point `OPENTV_CONFIG_PATH` and `OPENTV_PROJECTS_DIR` at a temporary directory.
  The defaults are `~/.opentv/config.json` and `~/OpenTVProjects`.
- Tracking must stay silent under `node --test` and in CI. See rule 4 of the
  tracking section in the root guide.

## Compatibility

- Users upgrade with existing `~/.opentv/config.json`, projects and MCP host
  entries written by earlier releases. Read old shapes, or migrate with a test
  that loads the old fixture. Do not rename stored keys or tool names in place.
- External agents and MCP hosts call the HTTP and stdio tools by name. Keep tool
  names and argument shapes backward compatible. `tests/mcp-agent.test.ts` covers
  the catalog.
- Changes to the sidecar's static imports count against the desktop budgets in
  [desktop/AGENTS.md](../desktop/AGENTS.md). Load heavy providers lazily.

## Order recovery and monolith budgets

- Check `wc -l` before editing files near `od-harness` size caps (`agents/runtime.ts`,
  `workflows/executor.ts`, `index.ts`, `projects/store.ts`, `providers/store.ts`,
  `providers/aiapbot.ts`, `voice-companion.ts`, `remake/adapt.ts`,
  `freefall-engine.ts`, `../shared/types.ts`, and `../tests/aiapbot-provider.test.ts`).
  Source files cap at 800 lines (tests at 1500) and over-budget files may only stay
  equal or shrink vs `origin/main`; extract cohesive helpers or new test files instead
  of packing logic onto dense single lines.
- Mark intentional fail-open `.catch()` / `catch` handlers with an exact
  `// fail-open: <reason>` comment (`od/no-swallowed-catch`), and isolate
  `process.env` in tests via `t.mock.property(process, 'env', ...)` (`od/no-process-env`).
- For recoverable provider orders (`../shared/image-order.ts`,
  [workflows/image-orders.ts](workflows/image-orders.ts),
  [workflows/executor.ts](workflows/executor.ts)):
  - Adopt the active `.pending` receipt owner (`jobId`, `completionDigest`)
    with `replaceOwner` across both `pending` and `succeeded` orders without
    downgrading `succeeded` back to `pending`.
  - Clear or finalize `.pending` via `clearIfPending` / `finishRecovered` on
    terminal `failed` and `saved` exits, and keep take IDs deterministic
    (`take-${order.id}`) so recovery is idempotent.
  - Verify `accountHash` before resuming or recovering persisted orders, and
    never send provider credentials on third-party result downloads.
- In local API tests, import `createServer` from [index.ts](index.ts), send
  loopback `Host: 127.0.0.1:<port>` and matching `Origin: http://127.0.0.1:<port>`
  (omitting `:<port>` only when listening on port `80`, or omitting `Origin`
  and `Referer` when `Sec-Fetch-Site` is not `cross-site`/`same-site`) so `guardApiRequests` accepts requests, and
  import `exportProjectZip` / `importProjectZip` from
  [projects/archive.ts](projects/archive.ts) for archive checks.
