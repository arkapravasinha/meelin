# Specs and loops

Two ways to give agents more than one request's worth of work. A **loop** is for a goal that can be checked, by a command or by a condition in your own words. A **spec** is for something new that you want to agree on first.

Both work inside the chat too, as `/loop` and `/spec`. The chat then knows what was done, so you can ask about it, and `/undo` takes the changes back one round at a time. `/status` shows a spec that waits for your approval.

## Loops

![Demo. In the chat, /loop with bun test as its goal fixes one file per round until the tests pass](images/demo-loop.gif)

[Play as a video](images/demo-loop.mp4)

```
meelin loop "Make every test pass" --until "bun test"
meelin loop "Document the settings" --until "the README explains every option in src/config.ts"
meelin loop "Clean up the API" --until "bun test" --condition "no function takes more than three arguments"
meelin loop "Bring coverage of src/auth to 90%" --until "bun run coverage:check" --max 8 --budget 2
meelin loop                            # all loops
meelin loop show 3                     # what each round did
```

`--until` takes a command or a condition in plain words. Meelin sees which it is and says so before it starts ("Done when …"). A sentence is never run as a command, and a mistyped command starts nothing. `--condition` is always plain words, in any language; next to a command, both have to hold.

Meelin checks first. If it is not done, an agent works one round, then it checks again, until it holds. A command is run. A condition is judged by a reviewer that looks at the files itself; what is missing goes to the next round. Every round starts with a clear head: the files hold the work, and only a few lines about the last rounds are passed on, so long loops do not get slower or more confused.

A loop ends when

- the command passes and the condition holds (exit code 0 for `meelin loop`, 1 for all other endings),
- `--max` rounds are used up (default 10),
- `--budget` dollars are spent; it is checked between rounds, so the last round can go a little over,
- two rounds in a row change nothing,
- three rounds in a row end with the same error although files changed (times and line numbers do not count),
- two reviews in a row see no progress; a command that fails without printing anything gets such a review after every third round, or
- you press Ctrl-C, or Stop on the Loops page.

Without either, a reviewer reads the work after each round and decides whether the goal is reached. A command is the better judge: a reviewer is a model, costs tokens each round, and can be wrong. Use a command for what a command can check. Agents are told not to weaken the check, and Meelin lists test files that were changed on the way, so that you can look.

## Specs

![Demo. One sentence about a voucher code becomes a spec. The user approves it, agents build it, and a reviewer marks each requirement as met](images/demo-spec.gif)

[Play as a video](images/demo-spec.mp4)

```
meelin spec new "Shoppers can use a voucher code"
meelin spec approve voucher-code       # after you have read and edited it
meelin spec build voucher-code
meelin spec check voucher-code         # later: does the code still do what the spec says?
```

1. **Write.** Meelin reads your code and writes `specs/<name>/spec.md`: numbered requirements, each with a check.
2. **Approve.** You read it, edit it, and approve it. Nothing is built before that, and an agent cannot approve.
3. **Plan.** The requirements are split into `specs/<name>/tasks.md`. Every requirement must be covered by a task, or the plan is sent back.
4. **Build.** One task after another, each with its tests. You can stop and go on later; finished tasks are ticked off.
5. **Check.** A reviewer looks at every requirement and says met or not met, with the evidence. What is not met is repaired, at most twice.

Both files are plain Markdown for your repository. A requirement looks like this:

```
- R2: SHIP takes 500 cents off, but the total never goes below zero
  - check: a cart of 300 cents with SHIP costs 0
```

The approval belongs to the exact text. If `spec.md` changes, by you or by anybody else, the spec has to be approved again before it is built.
The reviewer is a model too. It can be wrong, so look at the evidence it gives before you rely on it.
