/** Reported by people who tried Meelin: corrections that flip back, notes that leave their project, dismissed rules, and going round in circles. */
import { describe, expect, test } from "bun:test";
import { call, makeCtx, scriptModel } from "./helpers";
import { fakeModel, said, world, type Reply } from "./world";
import { runAgent, type AgUiEvent } from "../src/agent";
import { decideProposal, listProposals, proposeRule } from "../src/agentsmd";
import { autoPromote, getMemory, recall, remember, silentMemories, switchMemory, updateMemory } from "../src/brain";
import type { Ctx } from "../src/config";
import { openDb } from "../src/db";
import { failureKey, LoopGuard } from "../src/trace";
import { allTools } from "../src/tools";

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
    expect(remember(two.c, { kind: "decision", text: TABS, origin: session(two.c), replaces: two.b }).retired).toBeUndefined();
    expect(texts(two.c, "indentation")).toEqual([TABS]);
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
  test("being sent with every request is no sign that a preference is useful elsewhere", () => {
    const c = makeCtx(), id = remember(c, { kind: "preference", text: "Always deploy from the blue account" }).id;
    for (let i = 0; i < 5; i++) expect(texts(c, "rename a css colour")).toHaveLength(1);
    expect(getMemory(c, id)!.hits).toBe(0);
    expect(autoPromote(c)).toEqual([]);
    for (let i = 0; i < 3; i++) recall(c, "how do we deploy");
    expect(autoPromote(c)).toEqual([id]);
  });
  test("counts from before this was fixed start again, once", () => {
    const c = makeCtx(), id = remember(c, { kind: "preference", text: "Always deploy from the blue account" }).id;
    openDb(c).query("UPDATE memories SET hits=40 WHERE id=?").run(id);
    expect(autoPromote(c)).toEqual([]);
    openDb(c).query("UPDATE memories SET hits=3 WHERE id=?").run(id);
    expect(autoPromote(c)).toEqual([id]);
  });
  test("a file named only in the text ties a note to the project, also one from an older version", () => {
    const c = makeCtx({ "src/pay.ts": "export function charge() {}\n" });
    const a = remember(c, { kind: "lesson", text: "In src/pay.ts the first charge() is ignored" }).id, b = remember(c, { kind: "pitfall", text: "Never edit src/pay.ts by hand" }).id;
    openDb(c).query("UPDATE memories SET hits=9").run();
    openDb(c).query("UPDATE memories SET place=NULL WHERE id=?").run(b);
    expect([a, b, ...autoPromote(c)]).toEqual([a, b]);
  });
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
  test("a command that fails without a word says little, so it gets twice as many tries", () => {
    const g = new LoopGuard(), got = Array.from({ length: 10 }, (_, i) => { g.observe("write_file", { path: "a", content: i }, "ok"); return g.observe("bash", { command: "test -s x" }, "exit 1\n"); });
    expect(got.map((x) => (x ? (x.stop ? "stop" : "hint") : "-")).join(" ")).toBe("- - - - - hint - - - stop");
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
