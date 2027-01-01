/** Reported by people who tried Meelin: corrections that flip back, notes that leave their project, dismissed rules, and going round in circles. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, makeCtx, scriptModel } from "./helpers";
import { fakeModel, said, world, type Reply } from "./world";
import { runAgent, type AgUiEvent } from "../src/agent";
import { decideProposal, listProposals, proposeRule } from "../src/agentsmd";
import { copiedUnasked, getMemory, globalCtx, keepHere, listGlobalMemories, promoteMemory, recall, reflectSession, remember, shareable, silentMemories, suggestSharing, switchMemory, updateMemory } from "../src/brain";
import type { Ctx } from "../src/config";
import { openDb } from "../src/db";
import { approveMemory, reviewList } from "../src/review";
import { approved, doneText, doneWhen, noProgress } from "../src/loop";
import { personOnly } from "../src/approvals";
import { setChatOverride } from "../src/providers";
import { failureKey, LoopGuard } from "../src/trace";
import { allTools } from "../src/tools";

// All test files share one process and one Meelin home. These tests put notes there, so they get their own.
const sharedHome = process.env.MEELIN_HOME;
beforeAll(() => { process.env.MEELIN_HOME = mkdtempSync(join(tmpdir(), "meelin-feedback-")); });
afterAll(() => { process.env.MEELIN_HOME = sharedHome; setChatOverride(null); });

const texts = (c: Ctx, q: string, rules = false) => recall(c, q, 8, undefined, { external: false, rules }).filter((m) => m.scope !== "global").map((m) => m.text);
const session = (c: Ctx) => `session:${(openDb(c).query("INSERT INTO sessions(role, model, prompt, started_at) VALUES('default','m','p',unixepoch()+60) RETURNING id").get() as any).id}`;

describe("a correction", () => {
  const TABS = "Use tabs for indentation", SPACES = "Use two spaces for indentation";
  const corrected = () => { const c = makeCtx(), a = remember(c, { kind: "decision", text: TABS }), b = remember(c, { kind: "decision", text: SPACES, replaces: a.id }); return { c, a: a.id, b: b.id }; };

  test("stays when an agent only repeats the old statement, and the agent is told", async () => {
    const { c, a, b } = corrected();
    expect(remember(c, { kind: "decision", text: TABS, origin: session(c) })).toMatchObject({ id: a, created: false, retired: { by: b, text: SPACES } });
    expect(remember(c, { kind: "decision", text: TABS, origin: "mcp" }).retired?.by).toBe(b);
    expect(texts(c, "indentation")).toEqual([SPACES]);
    const tool = (await allTools(c)).get("remember")!, env: any = { ctx: c, cwd: c.root, sessionId: +session(c).slice(8) };
    expect(await tool.run({ kind: "decision", text: TABS }, env)).toContain(`replaces = ${b}`);
    expect(texts(c, "indentation")).toEqual([SPACES]);
  });
  test("can be taken back: by a person, or by an agent that names the note it corrects", () => {
    const one = corrected();
    remember(one.c, { kind: "decision", text: TABS });
    expect(texts(one.c, "indentation")).toEqual([TABS]);
    const two = corrected();
    expect(remember(two.c, { kind: "decision", text: TABS, origin: session(two.c), replaces: two.b })).toMatchObject({ id: two.a, asks: two.b });
    expect(texts(two.c, "indentation")).toEqual([SPACES]); // asked, not done
    approveMemory(two.c, two.a);
    expect(texts(two.c, "indentation")).toEqual([TABS]);
  });
  test("the same in other words stays retired too, but new facts are never lost", () => {
    const { c, b } = corrected(), agent = (text: string) => remember(c, { kind: "decision", text, origin: session(c) });
    expect(agent("Always use tabs for all indentation")).toMatchObject({ created: false, retired: { by: b } });
    expect(texts(c, "indentation")).toEqual([SPACES]);
    for (const t of ["Never use tabs for indentation", "Tabs in the browser UI have an indentation of 4 pixels", "Use four spaces for indentation"]) expect(agent(t).created).toBe(true);
    const d = makeCtx(), port = remember(d, { kind: "fact", text: "Metrics listen on port 4817" }).id;
    remember(d, { kind: "fact", text: "Metrics moved to the shared gateway", replaces: port });
    expect(remember(d, { kind: "fact", text: "Metrics now listen on port 4818", origin: session(d) }).created).toBe(true);
    expect(remember(d, { kind: "fact", text: "Metrics always listen on port 4817" }).created).toBe(true); // a person may say so
  });
  test("the reflector is told what was retired, and may bring back only that", async () => {
    const { c, a, b } = corrected(), other = remember(c, { kind: "fact", text: "Billing runs nightly" }).id;
    let seen = "", say: any[] = [];
    scriptModel([{ text: "ok" }], (_s, user) => { seen = user; return { memories: say }; });
    const reflect = async (m: any[]) => { say = m; const id = +session(c).slice(8); openDb(c).query("UPDATE sessions SET status='ok' WHERE id=?").run(id); await reflectSession(c, id); };
    await reflect([{ kind: "fact", text: "Billing runs hourly", replaces: other }]);
    expect(seen).toContain(`"${TABS}", replaced by #${b} "${SPACES}"`);
    expect(silentMemories(c).has(other)).toBe(false);
    await reflect([{ kind: "decision", text: TABS, replaces: b }]);
    expect(reviewList(c).find((i) => i.type === "pair" && i.why)).toMatchObject({ newer: { id: a }, older: { id: b } });
    approveMemory(c, a);
    expect(silentMemories(c).get(b)).toBe("replaced");
    expect(silentMemories(c).has(a)).toBe(false);
  });
  test("a note that a person switched off is not brought back by naming another one", () => {
    const c = makeCtx(), a = remember(c, { kind: "decision", text: TABS }).id, b = remember(c, { kind: "decision", text: SPACES }).id;
    switchMemory(c, a, false);
    expect(remember(c, { kind: "decision", text: TABS, origin: session(c), replaces: b }).retired).toEqual({ by: a, text: TABS });
    expect(silentMemories(c).get(a)).toBe("off");
    expect(texts(c, "indentation")).toEqual([SPACES]); // the one it wanted to replace stays, or nothing would be left
  });
});

describe("a project's notes stay in the project", () => {
  const ids = (c: Ctx) => shareable(c).map((m) => m.id);
  test("being sent with every request is no sign that a preference is useful elsewhere", () => {
    const c = makeCtx(), id = remember(c, { kind: "preference", text: "Always deploy from the blue account" }).id;
    for (let i = 0; i < 5; i++) expect(texts(c, "rename a css colour")).toHaveLength(1);
    expect(getMemory(c, id)!.hits).toBe(0);
    expect(ids(c)).toEqual([]);
    for (let i = 0; i < 3; i++) recall(c, "how do we deploy");
    expect(ids(c)).toEqual([id]);
  });
  test("counts from before this was fixed start again, once", () => {
    const c = makeCtx(), id = remember(c, { kind: "preference", text: "Always deploy from the blue account" }).id;
    openDb(c).query("UPDATE memories SET hits=40 WHERE id=?").run(id);
    expect(ids(c)).toEqual([]);
    openDb(c).query("UPDATE memories SET hits=3 WHERE id=?").run(id);
    expect(ids(c)).toEqual([id]);
  });
  test("a file named only in the text ties a note to the project, also one from an older version", () => {
    const c = makeCtx({ "src/pay.ts": "export function charge() {}\n" });
    const a = remember(c, { kind: "lesson", text: "In src/pay.ts the first charge() is ignored" }).id, b = remember(c, { kind: "pitfall", text: "Never edit src/pay.ts by hand" }).id;
    openDb(c).query("UPDATE memories SET hits=9").run();
    openDb(c).query("UPDATE memories SET place=NULL WHERE id=?").run(b);
    expect([a, b, ...ids(c)]).toEqual([a, b]);
  });
  test("nothing is copied by itself: it is suggested once, and a person decides", () => {
    const c = makeCtx(), a = remember(c, { kind: "lesson", text: "Close every Zanzibar socket in teardown" }).id, b = remember(c, { kind: "lesson", text: "Warm the Quokka cache first" }).id;
    openDb(c).query("UPDATE memories SET hits=3").run();
    expect([suggestSharing(c), suggestSharing(c)]).toEqual([2, 0]);
    const global = () => listGlobalMemories(c).map((m) => m.text);
    expect(global()).not.toContain("Close every Zanzibar socket in teardown");
    promoteMemory(c, a); keepHere(c, b);
    expect(global()).toContain("Close every Zanzibar socket in teardown");
    expect(global()).not.toContain("Warm the Quokka cache first");
    expect(ids(c)).toEqual([]);
    expect(copiedUnasked(c)).toEqual([]);
    for (const sub of ["promote", "keep"]) expect(personOnly("memory", [sub])).toBe(true);
  });
  test("copies that an older version made without asking are listed, and can be kept or taken back", () => {
    const c = makeCtx(), old = (text: string) => { const id = remember(c, { kind: "preference", text }).id, g = promoteMemory(c, id).id; openDb(c).query("DELETE FROM kv WHERE k=?").run(`shared.ok:${id}`); openDb(c).query("UPDATE events SET data=? WHERE type='memory.promoted' AND json_extract(data,'$.id')=?").run(JSON.stringify({ id, globalId: g, actor: "auto" }), id); return { id, g }; };
    const one = old("Deploy from the Vermilion account"), two = old("Answer in Klingon");
    expect(copiedUnasked(c).map((x) => x.id)).toEqual([one.id, two.id]);
    expect(keepHere(c, one.id)).toEqual({ removed: one.g });
    promoteMemory(c, two.id);
    expect(copiedUnasked(c)).toEqual([]);
    expect(getMemory(globalCtx(c)!, one.g)).toBeNull();
    expect(getMemory(globalCtx(c)!, two.g)!.text).toBe("Answer in Klingon");
    expect(getMemory(c, one.id)!.text).toContain("Vermilion"); // the note itself stays
  });
  test("the real program shows both and takes the decision", async () => {
    const m = fakeModel(), w = world({ "README.md": "x\n" }, m);
    await w.run(["memory", "add", "lesson", "Close sockets in teardown"]);
    const { Database } = await import("bun:sqlite"), db = new Database(`${w.root}/.meelin/brain.db`); db.exec("UPDATE memories SET hits=3"); db.close();
    expect((await w.run(["memory"])).out).toContain("Useful in all your projects?");
    expect((await w.run(["memory", "keep", "1"])).out).toContain("stays in this project");
    expect((await w.run(["memory"])).out).not.toContain("Useful in all your projects?");
    m.stop();
  }, 60_000);
});

describe("a dismissed rule", () => {
  const setup = (kind: "decision" | "preference") => { const c = makeCtx(), id = remember(c, { kind, text: "Use tabs everywhere" }).id; return { c, id, p: proposeRule(c, { text: "Use tabs everywhere", source: `memory #${id}`, key: `m${id}:${Bun.hash("Use tabs everywhere").toString(36)}` })! }; };
  for (const kind of ["decision", "preference"] as const) test(`a ${kind} is no longer sent with every request, only when it fits; new words are a new rule`, () => {
    const { c, id, p } = setup(kind);
    expect(texts(c, "fix the login", true)).toHaveLength(1);
    decideProposal(c, p.id, false);
    expect(texts(c, "fix the login", true)).toEqual([]);
    expect(texts(c, "tabs or spaces", true)).toHaveLength(1);
    updateMemory(c, id, { text: "Use tabs in Makefiles" });
    expect(texts(c, "fix the login", true)).toEqual(["Use tabs in Makefiles"]);
  });
  test("can be switched off completely in the same step", () => {
    const { c, id, p } = setup("decision");
    decideProposal(c, p.id, false, undefined, true);
    expect(silentMemories(c).get(id)).toBe("off");
    expect(texts(c, "tabs or spaces", true)).toEqual([]);
    expect(listProposals(c)).toEqual([]);
  });
  test("the real program: dismissing says what happens to the note, and the next request goes out without it", async () => {
    const m = fakeModel([{ text: "Done." }]), w = world({ "README.md": "x\n" }, m, { agentsMd: { mode: "auto", references: false, minFiles: 5 } });
    await w.run(["agents", "init", "--no-model", "--yes"]);
    for (const t of ["Write dates as 05.Mar.2031", "Never use the word foo"]) await w.run(["memory", "add", "decision", t]);
    await w.run(["study"]);
    expect((await w.run(["agents"])).out).toContain("#2");
    const one = await w.run(["agents", "dismiss", "1"]);
    expect(one.out).toContain("only when a request is about it");
    expect(one.out).toContain("meelin memory off 1");
    expect((await w.run(["agents", "dismiss", "2", "--off"])).out).toContain("switched off");
    await w.run(["run", "fix the login"]);
    expect(said(m.calls.at(-1)!)).not.toContain("05.Mar.2031");
    expect(said(m.calls.at(-1)!)).not.toContain("the word foo");
    m.stop();
  }, 90_000);
});

describe("going round in circles", () => {
  const fail = (s = "expected 2 got 3") => `exit 1\n${s}\n`;
  test("what counts as the same failure: times and line numbers do not, numbers in the message do", () => {
    expect(failureKey("a.ts:12:5 expected 2 got 3 [1.20ms]\nRan 4 tests in 31.00ms")).toBe(failureKey("a.ts:14:9 expected 2 got 3 [0.90ms]\nRan 4 tests in 8.00ms"));
    expect(failureKey("3 tests failed")).not.toBe(failureKey("2 tests failed"));
    expect(failureKey("expected 2 got 3")).not.toBe(failureKey("expected 2 got 1"));
  });
  test("the same failure after new edits gives a hint at 3 and a stop at 5; another failure or a pass starts again", () => {
    const g = new LoopGuard(), round = (out: string, i: number) => { g.observe("edit_file", { path: "a", new: i }, "ok"); return g.observe("bash", { command: "bun test" }, out); };
    expect([1, 2].map((i) => round(fail(), i))).toEqual([null, null]);
    expect(round(fail(), 3)).toMatchObject({ stop: false, nudge: expect.stringContaining("same way 3 times") });
    expect(round(fail(), 4)).toBeNull();
    expect(round(fail(), 5)).toMatchObject({ stop: true });
    const h = new LoopGuard(), next = (out: string, i: number) => { h.observe("edit_file", { path: "a", new: i }, "ok"); return h.observe("bash", { command: "bun test" }, out); };
    const outs = [fail(), fail(), fail("expected 2 got 1"), fail("expected 2 got 1"), "exit 0\nok\n", fail(), fail()];
    expect(outs.map(next)).toEqual(outs.map(() => null)); // it moves: no hint
  });
  test("a command that fails without a word counts after edits; without edits it may be waiting for something", () => {
    const quiet = "exit 1\n", show = (x: any) => (x ? (x.stop ? "stop" : "hint") : "-");
    const g = new LoopGuard();
    expect(Array.from({ length: 5 }, (_, i) => { g.observe("write_file", { path: "a", content: i }, "ok"); return show(g.observe("bash", { command: "test -s x" }, quiet)); }).join(" ")).toBe("- - hint - stop");
    const h = new LoopGuard();
    expect(Array.from({ length: 8 }, () => show(h.observe("bash", { command: "curl -sf localhost:1" }, quiet))).join(" ")).toBe("- - hint - - - - -");
  });
  test("running a passing test again after an edit is no loop", () => {
    const g = new LoopGuard();
    for (let i = 0; i < 6; i++) { g.observe("edit_file", { path: "a", new: i }, "ok"); expect(g.observe("bash", { command: "bun test" }, "exit 0\nok")).toBeNull(); }
  });
  const circle = (n: { i: number }) => () => ({ text: n.i > 9 ? "too far" : "", toolCalls: [n.i++ % 2 ? call("bash", { command: "echo 'expected 2 got 3'; exit 1" }) : call("write_file", { path: "a.txt", content: `try ${n.i}` })] });
  test("the agent stops, tells the user, and its last tool calls are not run", async () => {
    const c = makeCtx(), n = { i: 0 }, step = circle(n), events: AgUiEvent[] = [];
    const calls = scriptModel([(msgs) => (/Stop working on it/.test(msgs.at(-1)!.content) ? { text: "I tried five fixes. Which value is right?", toolCalls: [call("write_file", { path: "late.txt", content: "x" })] } : step())]);
    const r = await runAgent(c, { prompt: "fix it", onEvent: (e) => events.push(e) });
    expect(r.status).toBe("error"); // unfinished work is never reported as done
    expect(r.text).toContain("STOPPED");
    expect(r.text).toContain("Which value is right?");
    expect(await Bun.file(`${c.root}/late.txt`).exists()).toBe(false);
    expect(r.messages.at(-1)).toMatchObject({ role: "assistant" });
    expect((r.messages.at(-1) as any).tool_calls).toBeUndefined();
    expect(events.filter((e) => e.type === "CUSTOM" && e.name === "loop_guard")).toHaveLength(2);
    expect(calls).toHaveLength(11);
  });
  test("a word from the user meanwhile lets it go on", async () => {
    const c = makeCtx(), n = { i: 0 }, step = circle(n), inbox: string[] = [];
    scriptModel([(msgs) => (msgs.some((m) => m.content === "the right value is 3") ? { text: "Fixed with 3." } : (n.i === 9 && inbox.push("the right value is 3"), step()))]);
    const r = await runAgent(c, { prompt: "fix it", inbox });
    expect([r.status, r.text]).toEqual(["ok", expect.stringContaining("Fixed with 3.")]);
  });
  test("the real program: /loop ends after three rounds with the same error, and goes on while the error changes", async () => {
    const files = { "n.txt": "", "check.ts": `const s = await Bun.file("n.txt").text(); console.log("length", Math.min(s.length, 2)); process.exit(s.length >= 6 ? 0 : 1);\n` };
    let i = 0; const steps: Reply[] = Array.from({ length: 20 }, (_, k) => (k % 2 ? { text: `Try ${++i}.` } : { tools: [{ name: "write_file", args: { path: "n.txt", content: "x".repeat(k / 2 + 1) } }] }));
    const m = fakeModel(steps), w = world(files, m);
    const r = await w.run(["loop", "make it longer", "--until", "bun check.ts"]);
    expect(r.code).toBe(1);
    expect(r.all).toContain("three rounds in a row ended with the same error"); // 1, then 2 2 2
    expect((await w.run(["loop", "show", "1"])).out).toContain("Round 4");
    expect((await w.run(["loop", "show", "1"])).out).not.toContain("Round 5");
    m.stop();
  }, 90_000);
});

describe("when a loop is done", () => {
  test("a command, a condition in plain words, or both; a sentence never reaches the shell", () => {
    const c = makeCtx({ "check.sh": "exit 0\n" }), of = (until?: string, condition?: string) => doneWhen({ until, condition }, c.root);
    for (const cmd of ["bun test", "bun run test all", "git status in src", "git diff --exit-code", "CI=1 bun test", "test -f out.txt", "./check.sh", "! grep -rq TODO src", "bun test && git diff --quiet"]) expect(of(cmd)).toEqual({ cmd, words: undefined });
    for (const words of ["the README explains every option", "all tests pass and no TODO is left", "test that every link works", "git history has no merge commits", "every page has a title"]) expect(of(words)).toEqual({ words });
    expect(of("bun test", "the README is up to date")).toEqual({ cmd: "bun test", words: "the README is up to date" });
    expect(of(undefined, "rm -rf is never used")).toEqual({ words: "rm -rf is never used" }); // --condition is always words
    expect(of("the docs are right", "no typos").words).toBe("the docs are right\nAnd: no typos");
    expect(of()).toEqual({ words: undefined });
    expect(() => of("bunn test")).toThrow(/"bunn" is not a command.*--condition/);
  });
  test("it is said in one line, and the reviewer's two lines are read strictly", () => {
    expect(doneText({ until_cmd: "bun test", until_words: "docs are right" })).toBe("`bun test` passes, and a reviewer agrees that: docs are right");
    expect(doneText({})).toContain("the goal is reached");
    expect(noProgress("VERDICT: CHANGES\n**PROGRESS: NO**\nx")).toBe(true);
    expect([noProgress("PROGRESS: YES"), noProgress("there is no PROGRESS: NOthing"), approved("PROGRESS: NO")]).toEqual([false, false, false]);
  });
  const isReview = (b: any) => /The first line of your answer is/.test(b.messages.at(-1).content);
  const edit = (n: number): Reply => ({ tools: [{ name: "write_file", args: { path: "n.txt", content: "x".repeat(n) } }] });
  test("the real program: a condition in plain words is judged after each round, and its findings go to the next one", async () => {
    const m = fakeModel(["VERDICT: CHANGES\nPROGRESS: NO\nnothing there", "work", "say", "VERDICT: CHANGES\nPROGRESS: YES\nthe second line is missing", "work", "say", "VERDICT: APPROVE\nboth lines are there"].map((t, i) => (t === "work" ? edit(i) : { text: t })));
    const w = world({ "n.txt": "" }, m), r = await w.run(["loop", "write a poem", "--until", "the poem in n.txt has two lines"]);
    expect(r.all).toContain("Done when a reviewer agrees that: the poem in n.txt has two lines.");
    expect(r.all).toContain("not yet: the second line is missing");
    expect(r.all).toContain("reached in 2 rounds");
    expect(r.code).toBe(0);
    expect(m.calls.filter(isReview)).toHaveLength(3);
    expect(said(m.calls[4])).toContain("the second line is missing");
    expect((await w.run(["loop", "show", "1"])).out).toContain("done when a reviewer agrees that: the poem");
    const { Database } = await import("bun:sqlite"), db = new Database(`${w.root}/.meelin/brain.db`);
    expect(db.query("SELECT count(*) n FROM sessions WHERE role='reviewer' AND reflected=0").get()).toEqual({ n: 0 }); // passing findings are not learned
    db.close();
    m.stop();
  }, 90_000);
  test("the real program: with both, the reviewer looks only once the command passes; two reviews without progress end it", async () => {
    const files = { "n.txt": "", "check.ts": `process.exit((await Bun.file("n.txt").text()).length ? 0 : (console.log("empty"), 1));\n` };
    const no = { text: "VERDICT: CHANGES\nPROGRESS: NO\nit still does not rhyme" };
    const m = fakeModel([{ text: "did nothing" }, edit(1), { text: "one" }, no, edit(2), { text: "two" }, no, { text: "too far" }]), w = world(files, m);
    const r = await w.run(["loop", "write a poem", "--until", "bun check.ts", "--condition", "it rhymes"]);
    expect(r.all).toContain("two reviews in a row saw no progress");
    expect(r.all).toContain("it still does not rhyme");
    expect(m.calls.filter(isReview)).toHaveLength(2);
    expect(r.code).toBe(1);
    m.stop();
  }, 90_000);
  test("the real program: a command that fails without a word gets a reviewer after three rounds", async () => {
    let i = 0, reviews = 0;
    const m = fakeModel([(b) => (isReview(b) ? { text: `VERDICT: CHANGES\nPROGRESS: ${++reviews === 1 ? "YES" : "NO"}\nstep ${reviews}` } : i++ % 2 ? { text: "done" } : edit(i))]);
    const w = world({ "n.txt": "", "check.ts": "process.exit(1);\n" }, m), r = await w.run(["loop", "make it so", "--until", "bun check.ts"]);
    expect(r.all).toContain("fails without saying why, and a reviewer sees no progress: step 2");
    expect((await w.run(["loop", "show", "1"])).out).toContain("Round 6");
    expect((await w.run(["loop", "show", "1"])).out).not.toContain("Round 7");
    m.stop();
  }, 90_000);
  test("the real program: a mistyped command starts nothing", async () => {
    const m = fakeModel(), w = world({}, m), r = await w.run(["loop", "fix", "--until", "bunn test"]);
    expect(r.code).toBe(1);
    expect(r.all).toContain('"bunn" is not a command');
    expect((await w.run(["loop"])).out).toContain("no loops yet");
    expect(m.calls).toHaveLength(0);
    m.stop();
  }, 30_000);
});
