# Changelog

## 0.7.0 (2027-01-01)

### New

- Look at doubtful notes before the agent gets them, see what changed in memory and tools, notes with a last day, and fewer questions (b2d245c)
- You approve what becomes a rule, and review notes one by one: new rules, notes that disagree, and notes about code that changed (7333218)

## 0.6.0 (2026-12-31)

### New

- Loops end on a command or a condition in plain words, and notes reach other projects only when you say so (a2289fa)

### Fixed and improved

- Corrections stay, project notes stay in their project, dismissed rules are not sent along, and repeated failures stop the work (dd6f1b2)

## 0.5.1 (2026-12-31)

### Fixed and improved

- Notes keep the real commit, and files in the top folder count when the branch changes (afcebca)

## 0.5.0 (2026-12-30)

### New

- Approvals tied to exact code, memories checked against the branch, worktrees, and a diff view (fa110b9)

### Fixed and improved

- Ctrl-C right before a command or a file change starts is no longer missed (caa46eb)
- On Windows, Meelin recognizes the current worktree when the folder has a short name (98aba61)

## 0.4.0 (2026-12-30)

### New

- Learning runs in a process of its own, so no answer waits for it (9a6abf5)
- The full benchmark runs OpenAI Codex too and counts tokens with one meter for all (272e517)
- Loops, specs, hooks, undo, saved chats, plans, pictures, spending limits and more, in the terminal and the dashboard (a0153c8)

### Fixed and improved

- On Windows, undo keeps line ends as they were and errors from language servers arrive (8ef14a4)
- Meelin processes that run at the same time wait for each other instead of failing with 'database is locked' (80f25c3)
- The benchmark's token meter survives connections that break off (d74c285)
- --help after a command explains it instead of starting it (857239c)

## 0.3.2 (2026-12-29)

### Fixed and improved

- The dashboard chat shows replies while they are written, with a live working line (bce481a)
- Setup works without a terminal, with piped answers or none (56e932d)

## 0.3.1 (2026-12-29)

### Fixed and improved

- Cards on the board move as soon as agents finish (1e55f4a)
- Offer the tools an agent built to later sessions (57cdcee)
- Rules for the whole project always reach the agent (b34c658)

## 0.3.0 (2026-12-29)

### New

- Complete commands in the chat, plain exit, and an opening animation (10d5b92)
- Stream answers in the terminal, with a live status line (441ddde)

### Fixed and improved

- Stop commands on Windows together with what they started (4e790c4)

## 0.2.0 (2026-12-29)

### New

- Slash commands in the chat, with a list while you type (8ec2f97)
- New dashboard, tools that stay yours, and meelin update (fbb0141)

## 0.1.1 (2026-12-28)

### Fixed and improved

- Say that workers are off when serving with --no-workers (8e2f61f)
