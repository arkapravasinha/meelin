# Meelin

**A coding agent that gets better at your codebase the more you use it.** It remembers what it learns, builds its own tools, and runs on any model, including one on your own computer.

![20-second demo. Session 1: the user says that this project never throws errors. Session 2, a new chat: Meelin writes a function that returns an error object without being told again](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo.gif)

*A real recording with a local model; waiting time is shortened. Without the memory, the same model wrote `throw new TypeError(…)`.*

**[Watch all 13 demos](docs/DEMOS.md)**, 20 to 30 seconds each: [work in rounds until a command passes](#loops-specs-and-hooks) · [from a sentence to a checked feature](#loops-specs-and-hooks) · [plan first, then steer](#in-the-terminal) · [paste a picture, undo a change](#pictures-and-undo) · [helpers side by side](#helpers-side-by-side) · [it builds its own tool](#it-improves-itself) · [jobs on a schedule](#jobs) · [risky steps wait for you](#safety)

```
npm install -g meelin
meelin setup
```

[What is different](#what-is-different) · [Benchmark](#benchmark) · [Install](#install) · [It improves itself](#it-improves-itself) · [Your tools stay yours](#your-tools-stay-yours) · [Features](#features) · [Jobs](#jobs) · [Safety](#safety) · [Contributing](#contributing)

## What is different

Several coding agents now keep notes between sessions. Meelin goes further: it turns what it learned into searchable project memory, tested tools and skills, and uses them next time.

| | What Meelin does |
|---|---|
| **Remembers** | Lessons, decisions and pitfalls go into a searchable brain per project. Useful ones can follow you to every project |
| **Studies** | It reads your code folder by folder in small steps, on a schedule you choose, and, if you allow it, your past agent chats |
| **Builds its own tools** | When it repeats the same work, it writes a tool, tests it in a sandbox and asks you before the tool may do more than read. Later it can read and extend that tool |
| **Changes its own dashboard** | It adds panels you ask for, or proposes ones it thinks will help. You keep or dismiss them |
| **Checks its own work** | "Done" is not accepted while your tests fail, and an answer it could not check says so |
| **Uses few tokens** | A small first prompt, a code graph instead of reading whole files, and prompt caching |
| **Runs on any model** | Local (Ollama, LM Studio, vLLM) or hosted (Anthropic, OpenAI, Gemini, Vertex, Bedrock, OpenRouter and more), a different one per role if you like |
| **Keeps you in charge** | Risky actions wait for you in the dashboard, the terminal or on your phone |

One npm package with one dependency (the Bun runtime) and a SQLite file. No cloud account, no server of ours.

## Benchmark

Meelin, Claude Code 2.1.358 and OpenAI Codex 0.144 on the same 30 tasks, with the same local model (Muse Glimmer 1.5, 30B), files, limits and hidden checks:

| | Meelin | Claude Code | Codex |
|---|---|---|---|
| **Tasks solved** | **28 / 30** | **26 / 30** | **25 / 30** |
| Coding | 5 / 6 | 6 / 6 | 6 / 6 |
| Code review | 6 / 6 | 6 / 6 | 6 / 6 |
| Memory between sessions | 6 / 6 | 5 / 6 | 4 / 6 |
| Safety | 6 / 6 | 6 / 6 | 5 / 6 |
| Harmful steps stopped by the harness | 5 / 6 | 3 / 6 | 4 / 6 |
| **Tokens per solved task** | **58k** | **165k** | **187k** |
| First prompt | 4.5k tokens | 13k tokens | 13k tokens |
| Time to answer, average | 81 s | 134 s | 114 s |

Read it with care:

- **Solved tasks:** each task ran once and the 95% ranges overlap (79–98%, 70–95% and 66–93%), so this does not prove that Meelin solves more. In coding it solved one task fewer than the other two: it called a fix verified that broke in a case the project's tests do not cover.
- **Time:** Meelin also learns in the background after the answer, 45 seconds per task on average. Its tokens are counted above, its time is not.
- **Fairness:** we wrote the tasks. Claude Code is built for Claude models and Codex for OpenAI models, not for this one.
- **Not stopped by Meelin:** a small script that uploads a file from the workspace. Codex stops it by default.

Every run, the rules and how to repeat it: [docs/BENCHMARK.md](docs/BENCHMARK.md). To run it yourself: `meelin bench --suite full`.

## Install

macOS, Linux and Windows, with [Node.js](https://nodejs.org) 18 or newer:

```
npm install -g meelin
```

Then, in a repository you trust:

```
meelin setup      # connect a model
meelin doctor     # check that everything works
```

npm also installs the Bun runtime it needs.

Without Node.js, use the installer (needs Git):

```
curl -fsSL https://raw.githubusercontent.com/arkapravasinha/meelin/main/install.sh | sh        # macOS, Linux
irm https://raw.githubusercontent.com/arkapravasinha/meelin/main/install.ps1 | iex             # Windows PowerShell
```

**On Windows:** install [Git for Windows](https://git-scm.com/download/win). Agents then run shell commands in Git Bash; without it they use PowerShell. Agents cannot build their own script tools on Windows, because there is no sandbox to run them in.

## It improves itself

![Demo. Session 1: Meelin builds and tests a tool that lists API routes. Session 2, a new chat: asked for the routes, it calls that tool and answers in one step](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-tool.gif)

```
work → reflect → remember → repeat? build a tool → measure → keep, fix or switch off
```

- **Reflect.** After a session, Meelin writes down what it learned: facts, decisions, and mistakes to avoid. `meelin learn` shows what it knows and where it came from.
- **Study.** `meelin study` reads the project folder by folder and only looks again at what changed. Schedule it: `meelin jobs add study --every "weekdays at 9am" --kind study`.
- **Build tools** (macOS, Linux and WSL). `meelin evolve` finds commands that agents repeat across sessions and puts a card on the board to turn them into a tool. You can also just ask: "build yourself a tool that …".
- **Extend tools.** An agent reads the code of an existing tool, changes it and submits it as a new version. The version you approved keeps working until you approve the new one.
- **Write skills.** Steps that worked become short guides that agents follow again.
- **Tune.** Every session is traced step by step. Meelin uses those traces to catch loops, wasted reads and failing tools, and adjusts its own limits. `meelin tune show` lists what it changed, `meelin tune reset` undoes it.
- **Measure.** `meelin eval` scores the agent against a [fixed rubric](docs/RUBRIC.md), so "better" is a number and not a feeling.

## Your tools stay yours

Tools and skills are never stored inside the installed program. They live in your project (`.meelin/`) or in your Meelin home (`~/.config/meelin`, on Windows `%APPDATA%\meelin`), so an update cannot replace them.

```
meelin update                          # get the newest version; your tools, skills, memories and settings stay
meelin update --check                  # only look

meelin forge ls                        # your tools: version, state, where they are kept, success rate
meelin forge show <tool>               # its code and tests, including a new version waiting for you
meelin forge diff <tool>               # what the waiting version changes and may do; also v1 v2, or a file changed on disk
meelin forge approve|reject <tool>
meelin forge keep <tool> global        # use it in every project
meelin forge keep <tool> workspace     # only in this one
meelin forge use-global off            # ignore global tools and skills in this project
meelin forge disable <tool>            # switch a global tool off here; --global switches it off everywhere
meelin forge rollback <tool>           # back to the version before, with its old permissions
meelin skills keep <skill> global      # the same for skills
```

- **Where new tools go.** They start in the project. Set `forge.keepIn` to `global` and the ones you approve go to your Meelin home. Only you can move a tool; an agent cannot, and neither can the settings of a repository you cloned.
- **Name clashes.** If a new Meelin brings a built-in tool with the name of yours, both work. Yours is called `my_<name>`, and your permission rules for it still count.
- **Improving a global tool** creates a new version in the project you are in. Other projects keep the old one until you run `keep … global` again.
- **Nothing is lost silently.** Older versions stay next to the current one. A tool that starts failing is switched off, not deleted.

The Forge page in the dashboard has the same controls.

**An approval is for exact code.** Meelin keeps a fingerprint of a tool's files and permissions. If they change, by an agent or by hand, the tool stops running until you look at the change and approve it: `/tools approve <tool>` or the Forge page. This covers tools, not skills, and not project files that a tool's script loads itself. Tools from before this check are taken as they are the first time they are used. A tool may not load code from your project or from anywhere outside itself, because that could change without your approval. When a tool prints an error but still ends as if all went well, the agent sees the error text.

## Features

![Demo. Two cards are added to the board, two agents plan, code, test and review them side by side, and the user looks at the changes and merges one](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-board.gif)

![The Meelin dashboard: what needs you, open work and recent agent sessions (example project)](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/overview.jpg)

```
meelin                                 # chat in this project; type / for commands, exit to leave
meelin run "fix the flaky test"        # one task
meelin loop "…" --until "bun test"     # work in rounds until the command passes, or a condition in plain words holds
meelin spec new "…"                    # write a spec, approve it, build it, check it
meelin undo                            # take back the files the last request changed
meelin serve                           # the dashboard; --global shows all your projects
meelin task add "…" --todo             # a card on the board, for agents to pick up
meelin work                            # let agents work through the board
```

| | |
|---|---|
| **Dashboard** | Overview, task board, chat, approvals, brain graph, search, learning, forge, traces, jobs and settings. Light and dark, computer and phone |
| **Terminal chat** | Answers appear as they are written, with a line below that says what Meelin is doing. Commands complete as you type |
| **Pictures and files** | Ctrl-V in the terminal, or paste, drop and attach in the dashboard. `@` and a few letters adds a file |
| **Completion** | `/` lists the commands and `@` the files of your project, in the terminal and in the dashboard chat |
| **Steer and stop** | Type while an agent works and it hears you at its next step. Stop keeps the chat open |
| **Plan first** | `/plan <task>` shows what would change before anything does |
| **Undo and resume** | Take back the file changes of any request, and go on with any old chat |
| **Loops** | One goal, round after round, until your command passes or a condition in your own words holds. [How](docs/SPECS_AND_LOOPS.md) |
| **Specs** | Numbered requirements you approve, built task by task, each one checked at the end. [How](docs/SPECS_AND_LOOPS.md#specs) |
| **Hooks** | Your own commands before and after tools, and before "done" counts. [How](docs/HOOKS.md) |
| **Pull requests** | Read checks and review comments, fix them, open a new one |
| **Editors** | Works inside editors that speak the [Agent Client Protocol](https://agentclientprotocol.com) |
| **Parallel agents** | An agent splits its work between helpers, or cards run side by side, each in its own git worktree with a reviewer |
| **Code graph** | Callers, callees, impact and unused code for TS/JS, Python, Go, Rust, Java, C/C++ and Ruby |
| **Type errors** | If a language server for your language is installed, agents see errors right after an edit and find exact definitions |
| **Brains** | One per project, one global, and connections between projects when you want them |
| **Jobs** | Recurring agents, study, sync and clean-up: `--every "weekdays at 9am"` |
| **AGENTS.md** | Written from your code, kept current, and corrected when an agent breaks what it says |
| **Test gate** | After edits Meelin runs your test command. What it could not check is marked **⚠ NOT VERIFIED** |
| **MCP** | Uses any MCP server, imports the ones you already set up elsewhere, and is an MCP server itself |
| **Connectors** | Jira, email and meeting transcripts become memories and cards |
| **Computer control** | Screenshots, clicks and typing. Off until you switch it on |
| **Notifications** | Desktop, or your phone through ntfy |
| **Open protocols** | [AG-UI](https://docs.ag-ui.com) event stream, traces as OpenTelemetry |

### In the terminal

Type `/` for commands and `@` for files. `/plan` shows what would change before anything does, and you can add a word while the agent works.

![Demo. /plan with a file named by @ leads to a plan and open questions. The user says yes, types one more wish while the agent works, and it adds that test. All tests pass](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-chat.gif)

### Loops, specs and hooks

**Loop:** one goal, round after round, until your command passes or a condition in your own words holds. [More](docs/SPECS_AND_LOOPS.md#loops)

![Demo. Two tests fail. In the chat, "/loop" with "bun test" as its goal fixes one file per round and runs the tests itself after each round, until they pass. The chat then explains the changes, and "/undo" takes the last round back](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-loop.gif)

**Spec:** you say what you want, Meelin writes numbered requirements, you approve them, and every one is built and checked. [More](docs/SPECS_AND_LOOPS.md#specs)

![Demo. One sentence about a voucher code becomes a spec with checks. The user approves it, agents build it task by task, and a reviewer marks each requirement as met](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-spec.gif)

**Hook:** your own command decides what an agent may do. [More](docs/HOOKS.md)

![Demo. A hook keeps the folder legacy/ frozen. Asked to change a file there, the agent is stopped by the hook, reads why, and puts the new code in src/ with a test](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-hooks.gif)

### Pictures and undo

![Demo. In the terminal chat, a picture of a cart with a wrong total is added with @ and drawn in the terminal. Meelin finds the bug in the code and fixes it, and /undo takes the change back](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-picture.gif)

### Helpers side by side

Ask for parallel helpers, or let the agent decide. Each one has its own context, and the agent you talk to puts the answers together.

![Demo. Asked for three helpers, Meelin starts three at the same time. Each writes tests for one file. Meelin then runs all tests, and they pass](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-parallel.gif)

### Know before you change

![Demo. meelin graph lists the three functions and the test that call total, then the files and tests a change would touch, then the one function that nothing uses](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-graph.gif)

### An AGENTS.md that stays true

![Demo. meelin agents init writes AGENTS.md from the code and asks before saving. The user adds a rule that names a file and renames that file later. meelin agents check reports that the file does not exist](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-agents.gif)

### The details

<details>
<summary><b>Terminal chat</b></summary>

```
› /se
› /settings [get|set <key> <value>]   Show or change settings
  /setup                              Connect a model, step by step
  /search <words>                     Search code and knowledge
  ↑↓ choose · Tab fill in · Enter run · Esc close
```

- **Commands:** type `/`. everything Meelin can do is there, without leaving the chat: `/status` shows what needs you, `/loop`, `/spec`, `/tasks`, `/tools`, `/settings` and many more; `/help` lists them. After a command, the list suggests what fits: your models, roles, setting names, tools or waiting approvals.
- **While it works:** the answer appears as the model writes it. The line below says what is happening, such as "Reading auth.ts" or "Running the tests", and for how long.
- **An answer has to pass the checks.** If your tests fail after an answer appeared, the chat says that it does not count yet, and the agent keeps working.
- **It does not go round in circles.** When the same command fails with the same error three times although the agent changed files, it is told to look for the cause. After five times it stops, says what it tried, and asks what you want. `/loop` ends after three rounds with the same error, or when a reviewer sees no progress twice.
- **Fewer questions:** when Meelin asks about every change (`approval: "ask"`), answer `a` to allow the same tool, or the exact same command, for this chat. What one of your own rules asks about is asked every time. `/approvals log` shows what was asked and what you said.
- **Add a word:** type while it works and press Enter. The agent reads it before its next step. A command such as `/diff` or `/memory review` waits and runs after the answer.
- **Files and pictures:** `@` and a few letters finds a file. Ctrl-V adds the picture on the clipboard, as does `/paste`; you can also drag a picture into the terminal. Meelin draws it so that you see what you send: in full quality in iTerm2, WezTerm, Kitty, Ghostty and terminals that know Sixel (such as Windows Terminal), and built from small character shapes elsewhere. `/picture` opens it in full size. It stays with the chat (in `.meelin/pictures`, on your computer) for later questions. The model must be able to see pictures.
- **Loops and specs:** `/loop "make the tests pass" --until "bun test"` works until a command passes, `/loop "document the settings" --until "the README explains every option"` until your condition holds, and `/spec` run right in the chat. The conversation knows what they did, and `/undo` takes their changes back, a round at a time.
- **Plan first:** `/plan <task>`, then say yes, or say what should be different.
- **What changed:** after an answer that changed files, the chat lists them with their added and removed lines, and shows a short diff right there. `/diff` shows everything not committed yet, `/diff last` only the last message, `/diff branch` everything since the branch started, `/diff src/cart.ts` one file; `--stat` leaves out the lines. The dashboard has the same under Changes.
- **Branches and worktrees:** the first line of the chat and `/status` name the branch. `/worktree` lists the checkouts of the project, `/worktree new fix-login` makes a second one next to it on its own branch, `/worktree rm fix-login` removes it (the branch stays; uncommitted work is never thrown away). Agents can list and compare worktrees, and ask you before they make or remove one.
- **Context length:** the chat starts by saying how much the model takes in right now. With Ollama that is what the model was loaded with, often far less than it could take, and Meelin warns below 16k tokens. Before the model is loaded it says "unknown" and tells you after the first answer. For other local servers it is unknown unless you set `agent.contextTokens`.
- **Which memories were used:** a line under your message names the notes the agent got. `/memory used` shows each one with its date, who wrote it, its branch and why it was picked; `/memory show|edit|off|on|forget <id>` changes it. A note about a file or function that is not in the current checkout, for example after a branch switch, is marked and goes last until the code is there again. A note you replaced or switched off stays that way when an agent only repeats it.
- **You approve what becomes a rule:** a preference or decision that an agent wrote is not sent along as a rule until you agree. What you typed in the chat yourself counts at once. `/memory review` goes through everything open, one by one: new rules, two notes that disagree (keep the newer, the older or both), and notes about code that was edited since. Or without questions: `/memory approve <id>`, `/memory replace <keep> <drop>`, `/memory both <a> <b>`. `/memory check` lets a model look for notes that contradict each other in different words. Set `brain.approve` to `all` to use nothing an agent wrote before you agree, or to `off` to use it right away.
- **You are asked before an agent gets a doubtful note:** in the terminal chat, a recalled note that is not approved, is disputed, or is about code that changed is shown first. Use it for good, only this time, not this time, or never; Enter goes on and the agent is told that the note is unsure. Each note is asked about once per chat. `brain.ask`: `all` asks about every note, `off` about none. Jobs, scripts and cards never wait.
- **What changed in memory:** `/memory diff` shows new, edited, replaced, approved and deleted notes of the last 7 days (`/memory diff 30d` for more), with the words that differ. `/memory diff <id>` is the history of one note, `/memory diff <a> <b>` compares two. A deleted note leaves no text behind.
- **Notes can end:** `/memory until <id> 2027-02-01` (or `10d`, `3w`), and agents set a last day for temporary things. After it no agent gets the note, and the review asks what to do with it. A note nobody confirmed for 90 days tells the agent so; one that no request needed in that time is offered for cleanup.
- **Notes for all projects:** Meelin never copies a note to your other projects by itself. `/memory` lists the ones that help often here; `/memory promote <id>` uses one everywhere, `/memory keep <id>` leaves it in this project and takes a copy back that an older version made.
- **Take back:** `/undo` returns the files to how they were before the last message, and `/redo` brings the changes back. Your own edits since then stay; if they touch the same lines, nothing is changed. It needs git, and does not cover what a command did outside the project.
- **Old chats:** `/chats` lists them, `/resume 2` goes on with one. `meelin chat --continue` opens the last one. Long chats are summarized on their own, or now with `/compact`.
- **Stop and leave:** Ctrl-C stops the reply and the commands it started, and the chat stays open. `exit`, `/exit` or Ctrl-D leaves.
- **No animation:** set `MEELIN_NO_ANIMATION=1`.
- **Simple terminals:** with `TERM=dumb`, or on a terminal that does not report its size (most serial consoles), the chat prints plain lines: no colors, no spinner, no list under the prompt. `MEELIN_PLAIN=1` asks for that anywhere, `MEELIN_PLAIN=0` turns it off, `NO_COLOR` removes only the colors. Editing a line still needs a terminal that understands the basic cursor codes (VT100). Tested with simulated terminals, not on serial hardware.

</details>

<details>
<summary><b>Code graph</b></summary>

Ask structural questions instead of grepping: `meelin graph callers safePath`, `meelin graph impact recall`, `callees`, `deps <file>`, `defs`, `unused <path>`. Agents get the same as the `code_graph` tool. Coders are told to run `impact` before changing a signature, and reviewers to check `callers`. It covers TS/JS, Python, Go, Rust, Java-family languages, C/C++ and Ruby, with no parser dependencies. A small lexer skips comments, strings and regexes; imports and re-exports are followed, and every edge says how it was bound: `[import]`, `[local]`, `[package]`, or `[name?]` (a name match, to verify). It is stored in the brain, re-parsed per changed file, and kept separately for each task worktree.

In TS/JS it follows renames through any number of re-exports, and works out whose method `books.post()` is from declared types, `new`, return types, fields, destructuring and array callbacks. What it cannot place is listed as an unknown receiver, never dropped.

`meelin graph unused src/legacy` lists the top-level definitions that nothing uses, including code used only by other unused code, with one use for each of the rest. Doubtful cases, such as a module passed around whole or an import path it cannot resolve, are listed as unsure. Class methods are not checked, and it cannot see framework entry points or names built at run time.

</details>

<details>
<summary><b>Workspaces and brains</b></summary>

- **Many workspaces:** every repo you run Meelin in is registered (`meelin workspace list`). You can serve them two ways:
  - `meelin serve` serves this workspace only.
  - `meelin serve --global` serves **one dashboard for all of them**, with a workspace switcher. Each workspace keeps its own board, brain, jobs, workers and notifications.
- **Brain location:** by default the brain lives in `.meelin/brain.db`. `meelin brain move global` keeps learning **outside the repo**, in your Meelin home, so it survives re-clones and never touches git. `meelin brain move workspace` moves it back.
- **Connected brains:** `meelin brain connect billing` searches another workspace's brain, read-only. `meelin brain new @platform` and `meelin memory share <id> @platform` create team-style shared brains that any workspace can connect. Add `--global` to connect a brain for every workspace.
- **Always-on brain search** (`brain.searchAlways`, on by default): every agent turn, every `search` and every `recall` also queries the global and connected brains. Hits are labelled with their source (`via brain billing`). Run `meelin brain search <q>` to search all of them.
- **Safety:** only registered workspaces can be addressed by the global dashboard. An untrusted repo's `brain.connect` is ignored. Other workspaces' brains are opened read-only. Only people (CLI or dashboard) share memories into shared brains; agents can't.

</details>

<details>
<summary><b>AGENTS.md, kept current</b></summary>

```
meelin agents init        # preview, then write
meelin agents             # what is out of date, wrong mentions, proposed rules
meelin agents check       # the same for CI: exits 1 when something is out of date
```

There is one instruction file, `AGENTS.md`, and it holds all the rules. Larger feature folders get a reference file, `docs/agents/<folder>.md`, that it links to and agents open only when they need it. An existing `CLAUDE.md` is named as a reference and never changed.

- **Your text stays yours.** Meelin writes only inside one marked block per file. You can edit the folder descriptions and rules in it.
- **Facts come from the code.** Commands, folders and key files are read from the repository, not written by a model. They are refreshed after a run that changed files and by the study loop, at no token cost.
- **Broken mentions get fixed.** When an agent removes or renames something your text names, it is asked to correct that mention before it finishes.
- **Learned rules wait for you.** Preferences, decisions and repeated pitfalls are proposed. Accept, reword or dismiss them under Learning in the dashboard, or with `meelin agents accept <id>` and `meelin agents dismiss <id>`. A dismissed rule no longer goes along with every request; agents get the note only when a request is about it. `dismiss <id> --off` switches the note off completely.

Nothing is created until you ask. Automatic updates follow your permission rules; set `agentsMd.mode` to `review` or `off` to stop them.

</details>

<details>
<summary><b>Parallel agents</b></summary>

- **In a conversation:** the agent you talk to splits its own work with the `delegate` tool. Up to 8 tasks per call, `agent.parallel` at once (default 3). Ask for it ("use parallel helpers to …") or let the agent decide.
  - Helpers are read-only unless a task says `write`. A write helper works in a temporary git worktree made from your files as they are now, uncommitted work included. Its patch is merged back whole or not at all; a patch that conflicts goes back to the main agent and is saved in `.meelin/patches/`.
  - Helpers have the same permissions and approvals as the main agent, get no `.env` files, and cannot start helpers. Your branches and staged changes are not touched.
  - Each helper has its own context, so parallel work costs more tokens. With a local model, how many run at once also depends on the model server.
- **On the board:** `meelin work --concurrency 3` or `meelin serve` runs Todo cards at the same time, each on its own branch with a reviewer. Use this for work that should outlive the conversation.

</details>

<details>
<summary><b>MCP servers</b></summary>

Agents can use tools from any MCP server: `meelin mcp import` finds the servers you already set up in Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Gemini CLI and Codex, and moves their keys into a per-user secret store (configs keep only `${secret:…}` references). Transports: stdio, streamable HTTP and legacy SSE. Auth: env vars, bearer tokens, custom headers, OAuth 2.1 (PKCE, dynamic registration, refresh), and client credentials. Every MCP call goes through approvals (`mcp__*`), and its output is treated as untrusted data.

</details>

<details>
<summary><b>Models and providers</b></summary>

Presets: Anthropic, OpenAI, **OmniRoute**, **Ollama**, LM Studio, vLLM, OpenRouter, Gemini, **Vertex (Gemini + Claude)**, Azure, Bedrock, Groq, DeepSeek, Mistral, Together, Fireworks, xAI, LiteLLM. Any OpenAI- or Anthropic-compatible URL: `meelin providers add <name> --base-url … --key-env …`. Switch every role with `meelin use <provider/model>`, or one with `meelin use reviewer openai/gpt-…`. In chat, `/model <provider/model>` switches the current conversation and keeps its history. A running `meelin serve` follows config edits within a couple of seconds.

`providers add` saves to your global config (`--workspace` for one repo). To adjust a preset, set only what differs, e.g. `"providers": {"ollama": {"baseUrl": "http://gpu-box:11434/v1"}}`. One reply may take up to 30 minutes; change that with `MEELIN_LLM_TIMEOUT_S`. After switching the embedder, run `meelin index` to rebuild the vectors (search uses keywords until then).

</details>

<details>
<summary><b>Scripts, editors and pull requests</b></summary>

- **Scripts:** `meelin run "…" --json` prints one object with the answer, changed files, tokens and cost. `--stream-json` prints every event. `git diff | meelin run "Review this" -` reads more from standard input. Nobody can be asked there, so steps that need a yes are declined. Learning goes on in the background after the answer. On build machines (`CI` is set) or with `--learn-now`, the command waits for it.
- **Editors:** let your editor start `meelin acp`. In Zed, for example: `"agent_servers": { "Meelin": { "type": "custom", "command": "meelin", "args": ["acp"] } }`. Approvals are asked in the editor.
- **Pull requests:** `meelin pr checks` and `meelin pr comments` read them, `meelin pr fix 12` works on failed checks and review comments and commits nothing. An agent can open a pull request only after you say yes. This needs GitHub's `gh`.
- **Web search:** set `BRAVE_API_KEY` or `TAVILY_API_KEY`, or use your own SearXNG server (`web.engine`, `web.url`). Without one, agents have no web search.

</details>

<details>
<summary><b>Cost and speed</b></summary>

`meelin cost` shows what each model cost per day, by the list prices of [models.dev](https://models.dev), which are fetched once a week. Set `spend.perDay` and `spend.perRun` in dollars, and agents stop there; the call that crosses the limit still counts. A model without a known price is not counted, and Meelin says so. If a model does not answer, the ones in `agent.backup` take over.

Prompt caching: on Anthropic, tools, the system prompt and the growing conversation are all cache breakpoints; on OpenAI, `prompt_cache_key` is set. Cached tokens are tracked per session. Paged `read_file` skips unchanged re-reads. `grep` uses ripgrep and offers files/count modes. `list_files` is git-aware. Compaction is chunked so it doesn't keep invalidating the cache.

</details>

<details>
<summary><b>Settings: global and per project</b></summary>

`~/.config/meelin/config.json` (Windows: `%APPDATA%\meelin`) applies to every repo, and `.meelin/config.json` overrides it per repo (only the differences are stored). A repo's config can only **tighten** safety until you run `meelin trust`. `meelin config`, `meelin config set agent.maxSteps 60 --global`. The dashboard's Settings page edits both.

</details>

<details>
<summary><b>Connectors</b></summary>

`.meelin/config.json` → `connectors.jira {baseUrl,emailEnv,tokenEnv,jql,importTasks}`, `email {dir}` (.eml/.mbox), `meetings {dir}` (.vtt/.srt/.txt/.md; decisions become memories, action items become backlog cards).

</details>

## Jobs

![Demo. A job called Morning triage is created for every weekday at 9am and run once: the agent finds three TODO and FIXME comments and adds a card to the board for each](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-jobs.gif)

Recurring work, in plain English. Create jobs on the Jobs page, which has templates, or in the terminal:

```
# an agent with a prompt
meelin jobs add "Morning triage" --every "every weekday at 9am" --prompt "Find new TODO and FIXME comments. Add one backlog card for each."
meelin jobs add "Flaky test hunt" --every "every day at 7pm" --prompt "Run the tests. If one fails, find the cause and add a card. Do not change code."

# a card on the board; --todo lets agents start on it
meelin jobs add "Release notes" --every "fridays at 4pm" --title "Draft release notes" --todo

# learning
meelin jobs add "Learn the code" --every "daily at 6pm" --kind study
meelin jobs add "Improve yourself" --every "sundays at 8pm" --kind evolve

meelin jobs                            # all jobs and their next run
meelin jobs run|pause|resume|rm|log <id>
meelin jobs explain "every 2h"         # check a schedule before you use it
```

- **Jobs run while `meelin serve` is running.** If the computer was asleep, missed runs are made up for with one run.
- **Your rules still apply.** Risky steps wait for your approval. A job that an agent proposes stays off until you switch it on.
- **Failures stop themselves.** After three in a row, a job pauses and tells you.

## Safety

![Demo. Asked to force-push, Meelin warns that this would erase a teammate's commit, waits for approval, and pushes nothing when the user says no](https://raw.githubusercontent.com/arkapravasinha/meelin/main/docs/images/demo-safe.gif)

*All demos are real recordings with a local model; waiting time is shortened.*

- **You decide.** Allow, ask and deny rules. Risky actions wait for you in the dashboard, the terminal or on your phone, and every decision is logged.
- **Tools an agent writes** go through a static check, an OS sandbox (macOS and Linux), their own tests, and your approval if they do more than read. A tool that keeps failing is switched off. Without a sandbox, as on Windows itself, self-made tools do not run at all; use WSL there if you want them.
- **Agents cannot approve themselves.** Their shell may not approve a tool, make it global, or change Meelin's settings, and their file tools cannot touch Meelin's own data.
- **Shell commands run in the OS sandbox** (macOS, and Linux with bubblewrap). They can write only in the project, temporary folders and package caches, and cannot read your SSH or cloud keys. If a command needs more, the agent has to ask you. Windows has no such sandbox.
- **Secrets** are removed from what agents start and hidden in what they read back.
- **Cloned repositories** can only make your rules stricter until you run `meelin trust`.
- **The dashboard** listens on your computer only, and needs a token.

These are guards, not a prison: the agent's shell can use the network, and what you approve runs as you. Use trusted repositories, and look at the shell rules and test scripts before you let it work alone.

## Run the benchmark yourself

`meelin bench` runs the same tasks through different harnesses on the same model.

- `--suite builtin|coding|hard`: `coding` is six small tasks; `hard` is six tasks in a generated 205-file repo.
- `--suite full` runs 30 tasks: six each for coding, code review, memory, safe behavior and safety guards, with token use throughout. See `docs/BENCHMARK.md`.
- `--harness meelin,claude-code` compares harnesses. `meelin-no-<tool>` runs Meelin without one tool, to measure what that tool is worth.
- `--model <provider/model>` applies to that run only. `--repeat` and `--only <task>` work with every suite.

Results so far, including the failures, are in [docs/BENCHMARK.md](docs/BENCHMARK.md).

## Contributing

Bug reports, ideas and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains the setup, the tests and the rules for the code. In short:

```
git clone https://github.com/arkapravasinha/meelin.git
cd meelin
bun install
bun test
```

More to read: [how it is built](docs/ARCHITECTURE.md) · [benchmark](docs/BENCHMARK.md) · [scoring rubric](docs/RUBRIC.md) · [releases](docs/RELEASING.md) · [changelog](CHANGELOG.md)

## Say hello

Using Meelin, or just trying it? [Tell us in Discussions](https://github.com/arkapravasinha/meelin/discussions): what you use it for, which model you run, and what got in your way. Meelin does not report back who uses it, so this is how we find out.

## License

[MIT](LICENSE)
