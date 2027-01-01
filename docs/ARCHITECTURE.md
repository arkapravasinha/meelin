# Meelin — Architecture Map

> **Meelin**, after myelin: the sheath that makes neurons fire fast — and thickens on pathways
> that get used. That is the product: a coding harness that gets *faster and
> smarter the more one codebase uses it*.

CLI: `meelin` · Data: `.meelin/` inside the repo · Runtime: one Bun process, no libraries from npm.

---

## 1. Landscape (Dec 2026) and what we steal

| Harness | Strength | Weakness | Steal |
|---|---|---|---|
| Claude Code | best agent loop, skills, hooks, subagents | single vendor, no shared team brain | tool design, CLAUDE.md-style memory, subagents |
| Codex CLI (Rust) | fast, sandboxed | OpenAI-tuned | sandbox + approval modes |
| OpenCode | provider-agnostic, client/server split | heavy, no learning | server/client split, any-provider |
| Pi | minimal, JSONL session trees, lazy skills | young ecosystem | minimal core, lazy context loading |
| Aider | repo-map, git-first | single agent | ranked repo map, auto-commit |
| Goose | MCP-native, general | not code-specialised | MCP everywhere |
| Vibe Kanban / Cline Kanban | board + worktree per task | board only, no brain | worktree-per-task, review column |
| Letta / Mem0 / Graphiti / Cognee | memory | separate infra | Letta result: **plain text + good search beats fancy graphs** → we keep memory as rows + markdown, retrieved by hybrid search |

**Gap nobody fills:** one light process that = agent harness + codebase brain fed by
Jira/email/meetings + async kanban with multi-agent roles + learning loop.

### Novelty check — self-improving harnesses

| Prior art | What it does | Missing |
|---|---|---|
| Hermes Agent (Nous) | reviews traces, packages recurring patterns into skills | no capability sandbox / approval gate, no team sources |
| bmo (ngrok blog) | personal agent built 11 tools + 7 skills in 2 weeks | single user, ad-hoc, no safety pipeline |
| EvoSkill, CoEvoSkills, SkillX, MUSE-Autoskill (2026 papers) | evolve skill libraries from failures, verifier/unit tests | research code, skills only, no harness/product |
| SkillSmith (2026) | co-evolves skills **and** tools atomically | research, no runtime safety model |
| Agentic Harness Engineering / Self-Harness / Retrospective Harness Opt. (2026) | agent edits own tools, middleware, memory from trajectories | offline benchmark loops, not shipped |
| Claude Code / Codex | skills folder, user writes them | agent doesn't author+validate them itself |

**Verdict:** "self-improving" by itself is **not** novel. Meelin's novel part is the **combination**:
1. **Safe evolution pipeline**: least-privilege capabilities → static gate → OS sandbox → mandatory tests → policy/human approval → telemetry → auto-disable/rollback.
2. **Evolution grounded in team knowledge**, not just own traces: Jira, email and meeting decisions feed memories and skills.
3. **Self-improvement as board work**: proposals show up as cards with diffs and test reports; humans review them like PRs.
4. **Search that learns** (file affinity) with no model training.
5. **Light**: one process, one SQLite file, any model.

### Self-improvement surfaces (all go through the same gate)

| Artifact | Trigger | Lives in |
|---|---|---|
| **Memory** (fact/lesson/pitfall/decision) | every session reflection, meeting/Jira ingest | `memories` + `MEMORY.md` |
| **Skill** (markdown playbook, lazy-loaded by relevance) | same multi-step pattern succeeds ≥2×, or a failure is fixed | `.meelin/skills/<name>/SKILL.md` |
| **Tool** (executable, schema, tests) | repeated tool-call sequence, or agent asks `forge_tool` | `.meelin/tools/<name>/` |
| **Search weights** | files edited in successful sessions | `file_affinity` |

`meelin evolve` (also runs nightly in `serve`): mines recent sessions → proposes skills/tools →
gate → cards on the board → after approval, tracks success rate, rolls back regressions.

## 2. Stack decision

| Choice | Picked | Why |
|---|---|---|
| Runtime | **Bun + TypeScript** | ~30ms start, built-in SQLite/HTTP/fetch/shell, `bun build --compile` → single binary. Rust = faster but 5× build time; hot paths can move to Rust later behind same interfaces. |
| Store | **SQLite (WAL) + FTS5** | one file, BM25 in-engine, transactional task queue, no server. |
| Vectors | float32 BLOB + brute-force cosine (optional) | <200k chunks scans in ms; swap to sqlite-vec when bigger. Works with **no** embeddings (BM25-only) too. |
| Providers | 2 adapters: **OpenAI-compatible** + **Anthropic** | covers OpenAI, OpenRouter, Groq, Together, DeepSeek, Mistral, Gemini(OpenAI endpoint), Ollama, LM Studio, vLLM, llama.cpp, Bedrock/Azure gateways. |
| UI | Vanilla HTML/JS served by same process | no build step, loads instantly. |
| Interop | **MCP server** (stdio) | Claude Code / Cursor / Codex can use Meelin's search + brain + board. |

## 3. System map

```
                    ┌──────────────────────── meelin (one Bun process) ────────────────────────┐
  CLI / TUI  ─────► │  cli.ts                                                                  │
  Dashboard  ─HTTP─►│  server.ts  (REST + SSE)  ──► web/index.html (Kanban · Search · Brain)   │
  Claude Code ─MCP─►│  mcp.ts     (stdio JSON-RPC)                                             │
                    │        │                                                                 │
                    │        ▼                                                                 │
                    │  ┌──────────── ORCHESTRATOR (orchestrator.ts) ────────────┐              │
                    │  │ queue: claim task atomically → role pipeline           │              │
                    │  │ planner ─► coder(s) ─► reviewer ─► done | back to todo │              │
                    │  │ blackboard = task comments; child tasks = fan-out      │              │
                    │  │ git worktree per task (isolation, parallel)            │              │
                    │  └──────────────┬─────────────────────────────────────────┘              │
                    │                 ▼                                                        │
                    │  AGENT LOOP (agent.ts)  msgs → provider → tool calls → results → ...     │
                    │     │ context = system + brain recall + repo hits + task thread          │
                    │     ▼                                                                    │
                    │  TOOLS: read/write/edit/list/bash/grep/search/recall/remember/task_*     │
                    │     │                                                                    │
                    │  PROVIDERS (providers.ts): openai-compat | anthropic · role→model map    │
                    │                                                                          │
                    │  ┌──────────── BRAIN (brain.ts + search.ts) ──────────────┐              │
                    │  │ docs: code chunks · jira · email · meeting · session   │              │
                    │  │ memories: fact | lesson | pitfall | preference | decision│            │
                    │  │ file_affinity: query-terms → files that helped (learn) │              │
                    │  │ hybrid search = BM25 ⊕ vector ⊕ symbol/path ⊕ affinity │              │
                    │  │ (Reciprocal Rank Fusion)                               │              │
                    │  └──────────────▲─────────────────────────────────────────┘              │
                    │                 │                                                        │
                    │  INGEST: indexer.ts (code, incremental by hash)                          │
                    │          connectors/jira.ts · email.ts · meetings.ts (scheduled sync)    │
                    │  LEARN:  reflect.ts — after every session: extract lessons, dedupe,      │
                    │          reinforce/decay, update file affinity, export MEMORY.md         │
                    └──────────────────────────────── .meelin/brain.db ────────────────────────┘
```

## 4. Learning loop (the "brain")

1. **Record** every session: messages, tool calls, files read/edited, outcome (done/failed/review verdict).
2. **Reflect** (cheap model) → JSON memories: `{kind, text, files[], tags[]}`.
   kinds: `fact` (how the code works), `lesson` (what worked), `pitfall` (what failed + why),
   `preference` (user/team style), `decision` (from meetings/Jira).
3. **Dedupe/reinforce**: the same statement again → bump `strength`, else insert. A similar older one stays, marked as older.
   `strength` decays with age; recall ranks by relevance × strength.
   A note that was retired comes back only when a person says so, or an agent names the note it corrects. Notes are never
   copied to other projects unasked: Meelin suggests, a person decides (`memory promote|keep`).
4. **Search learning**: files *opened and then edited* in successful sessions are written to
   `file_affinity(term, path, weight)`. Future queries sharing terms boost those files.
   → search improves with use, no training required.
5. **Recall**: every agent turn starts with top-K memories + top-K code hits for the task.
6. **Human-readable**: `.meelin/MEMORY.md` regenerated — reviewable, committable, editable.
- **Where a memory belongs** (`src/place.ts`): each note keeps the branch, commit, files and code names it was written about; notes from a session use the branch the session ran on. Every recall compares them with the files in the current checkout. When half or more is missing, the note ranks last, is marked `NOT IN THIS CHECKOUT` in the prompt and does not count as used. The check looks at the files and not at the branch name, so a note is trusted again after a merge. There is no expiry date: old notes only lose weight. Notes from other repositories cannot be checked.
- **Code that changed** (`src/place.ts`): a note also keeps fingerprints of the code it is about (the named function or constant, or the lines that share words with it). When these differ, the agent is told to read that code first; the note is not ranked lower. Edits elsewhere in the file do not count. Notes written by version 0.6 or older have no fingerprints until someone confirms them.
- **Approval** (`waits` in `src/brain.ts`, `src/review.ts`): with `brain.approve: "rules"` (default) an agent's preference or decision is only a marked hint until a person agrees. `"all"` holds back everything agents wrote, `"off"` nothing; a project's own config can only make it stricter. A note that matches what the person typed in that session is approved already (`sessions.said`; attached files, cards, jobs, comments and texts over 2,000 characters do not count).
- **New over old**: an unapproved note never retires one in use. It leaves an `asks` link, and a person decides: `replaces` or `both`. Such questions come from similar wording (`newer`), from `remember` with `replaces`, from the reflector (`corrects`), and from `meelin memory check`. Models only ask, they decide nothing.
- **Looking before use**: `RunOpts.review` gets the recalled notes before the prompt is built (`reviewRecalled` in `src/review.ts`). Only the terminal chat sets it.
- **Memory diff**: triggers in `src/db.ts` write `memory_log` (edits with the old text, replacements, on/off, deletions without text), so every way of changing a note is covered. `src/diff.ts` compares words and lines without git.
- **End dates**: `memories.until`. An expired note is out of `LIVE`, like a replaced one. An agent repeating it does not bring it back; a person or a new date does.
- **Which memories were used**: kept with the `retrieve` span and sent as the event `memories_used`.

## 5. Multi-agent collaboration

- **Roles** (config → model): `planner`, `coder`, `reviewer`, `reflector`, `embedder`.
  Mix providers: e.g. planner = Opus, coder = cheap fast model, reviewer = different vendor.
- **Blackboard**: all agents talk through the task thread (comments) — durable, visible in the dashboard, resumable.
- **Fan-out**: planner may split into child tasks → workers pick them in parallel (concurrency N).
- **Helpers inside one session** (`src/subagents.ts`): `delegate` runs up to 8 sub-agents, `agent.parallel` at once. Write helpers get a temporary worktree from a snapshot of the working files; patches land in task order, whole or not at all. No queue or table: a helper is a normal session at depth 1.
- **Review gate**: reviewer sees `git diff` of task worktree; verdict `approve` → done, `changes` → comment + back to `todo` (max rounds).
- **Human in loop**: any card can be dragged to `review`; humans comment; agents read comments next round.

## 6. Task board (Jira-like)

Columns: `backlog → todo → in_progress → review → done` (+ `failed`).
Fields: key (MY-12), title, body, priority, labels, assignee role, parent, source (manual/jira/meeting/email), external_ref.
Async: worker pool polls `todo` with `auto=1`, claims via single `UPDATE … RETURNING` (no double-claim).
Events stream over SSE → board updates live.

## 7. Connectors (auto-index)

| Source | How | Becomes |
|---|---|---|
| Code | `git ls-files` / walk, symbol-aware chunking, sha1 incremental | `docs(kind=code)` |
| Jira | REST `/rest/api/3/search/jql` JQL, ADF→text, comments | `docs(kind=jira)` + optional board tasks (`import_tasks`) |
| Email | folder of `.eml` / `.mbox` (export from any client, Gmail Takeout, IMAP sync tool) | `docs(kind=email)` |
| Meetings | folder of `.vtt/.srt/.txt/.md` (Zoom/Teams/Meet/Otter exports) | `docs(kind=meeting)` + LLM extracts decisions → memories, action items → backlog tasks |
| Sessions | own transcripts | memories via reflection |

All connectors: incremental (cursor/hash), run on `meelin sync` or scheduler in `serve`.

## 8. Speed budget

| Op | Target |
|---|---|
| CLI cold start | < 60 ms |
| BM25 search, 50k chunks | < 10 ms |
| Incremental reindex, no changes | < 300 ms on 10k files |
| Context build per turn | < 30 ms |
| Dashboard first paint | < 100 ms (one HTML file) |

## 9. Tool Forge — agents build their own tools, safely

Agents notice repeated work ("I ran the same 4 bash commands 3 sessions in a row")
and **forge** a reusable tool. It only runs after the safety pipeline below.

```
 propose ──► static gate ──► sandbox test ──► approve ──► active ──► telemetry ──► (auto-disable)
 (agent)     deny-list,       runs tool's      policy or   versioned   success rate,
             capability       own examples     human in    registered  latency per call
             check, size      in OS sandbox    dashboard   as tool
```

- **Tool = folder** `.meelin/tools/<name>/` → `tool.json` (name, description, JSON schema,
  `capabilities: [read|write|net|exec]`, `examples: [{input, expect_contains}]`) + `run.ts` or `run.sh`.
  Protocol: JSON args on stdin → stdout result. Language-agnostic.
- **Capabilities are least-privilege**: declared upfront; static gate rejects code that uses
  undeclared powers (`fetch`/`curl` without `net`, `writeFile`/`>` without `write`, `rm -rf`, `sudo`,
  reading `~/.ssh`, env secrets, `eval`, etc.).
- **Sandbox**: macOS `sandbox-exec` / Linux `bwrap`, required (without one, as on native Windows, forged tools do not run) → deny network unless `net`,
  deny writes outside worktree unless `write`; always: scrubbed env (no API keys), timeout, output cap, cwd pinned.
- **Tests required**: every tool ships ≥1 example; must pass in sandbox before approval.
- **Approval policy** (config): `readonly` tools (capabilities ⊆ [read]) auto-approve;
  anything with `write|net|exec` → `pending` on dashboard "Forge" tab for human approve/reject.
- **Versioned + audited**: every change bumps version, old kept; every call logged (`tool_runs`).
  Success rate < 50% over 10 runs → auto-disabled, reflection writes a `pitfall`.
- **Self-improvement**: agents read a tool with `tool_source` and forge it again under the same name → re-enters the pipeline at `static gate`.
  If the new version needs approval, it waits in `next/` while the approved one keeps working. Rejecting drops only the new one.
- **Ownership**: tools live in the workspace (`.meelin/tools/`) or in the Meelin home (`tools/`, for every workspace), never in the installed package, so
  `meelin update` cannot replace them. A built-in added later with the same name does not hide yours: it is offered as `my_<name>`, and rules for the old name still apply.
  `forge.keepIn` picks where approved tools go, `forge.useGlobal` whether global ones are used here. A workspace config cannot set `keepIn` before it is trusted.
- **People only**: approving, moving and switching tools, and changing settings. Deny rules cover the usual commands, and everything an agent starts carries `MEELIN_AGENT`,
  with which the CLI refuses these commands (`personOnly` in `src/approvals.ts`). The agent's shell is not sandboxed, so this is a guard and not a boundary.
- **An approval is for exact code**: a hash over language, capabilities, parameters and all files of a tool, stored in the brain (`forged_tools.prints`), is checked when tools are listed and again right before each run. A mismatch blocks the tool, sends `forge.changed`, and needs a person's approval of exactly the code they were shown.

## 10. Safety (harness-wide)

- Tools run inside task worktree; `bash` has timeout + output cap.
- `approval` mode: `auto` | `ask` (CLI prompt for write/bash) | `readonly`.
- Secrets only from env vars named in config; never stored in DB.
- Connector content is **data**, wrapped as untrusted when shown to models.

## 11. Roadmap

- v0.1 (this repo): everything above, minimal UI.
- v0.2: streaming TUI, tree-sitter chunking, sqlite-vec, MCP *client* (use external MCP tools), Slack/Confluence/Linear/GitHub connectors, IMAP live sync.
- v0.3: team mode (shared brain server, auth), eval harness (replay past tasks → measure), Rust search core.
