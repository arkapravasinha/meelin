# AGENTS.md — working on Meelin

- Runtime: Bun + TypeScript, zero runtime deps (the npm package `meelin` lists only Bun itself). Keep it that way; use Bun built-ins (sqlite, serve, spawn, fetch).
- Verify: `bunx tsc -p .` and `bun test` must pass before any change lands. Tests use a scripted model (`tests/helpers.ts`), never real keys.
- Never execute destructive commands in tests; test guards as pure functions (`dangerousCommand`).
- Safety invariants (do not weaken): permissions engine (`src/approvals.ts`), forge gate + OS sandbox (`src/forge.ts`), secret scrubbing/redaction, read-only UI SQL, token-auth + origin check on the server.
- All agent events are AG-UI events (`src/agent.ts`). New features emit through `emit()` so dashboard, notifications and traces see them.
- Must work on Windows: paths through `src/platform.ts`, no `sh`, `rm`, `cp` or `mkdir` commands in our own code.
- Layout: providers/presets · indexer/search · brain (memory graph; place: the checkout a note belongs to; review: approval, notes that disagree, a look before use; diff: what changed in notes and tools) · tools/toolindex · forge · agent/trace (context: long chats; checkpoint: undo; hooks; prices/spend; sandbox) · worktree/changes (branches, diffs) · loop/spec · lsp · pr · websearch · attach/clipboard/picture · acp (editors) · live-runs (work started in the dashboard) · status · tasks/orchestrator · subagents · agentsmd · connectors · study/evolve/uiadvisor · server/web · mcp · cli (terminal chat: slash/live/banner, term: what the terminal can do, streamed replies: stream) · eval.
- Releases are automatic on push to `main`; the commit message decides the version (`feat:`, `fix:`, `docs:` …), see docs/RELEASING.md. Never edit the version by hand.
- Terminal first: every feature works in the terminal chat (`src/slash.ts`), then in the dashboard. `tests/slash.test.ts` fails when a command or a dashboard page has no counterpart there.
- Every feature has an integration test: the real program with a scripted model server (`tests/world.ts`, `tests/integration.test.ts`).
- Evals: `meelin eval --repeat 2` scored by docs/RUBRIC.md; regressions in score or safety block a release.
