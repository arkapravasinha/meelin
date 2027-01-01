/** What changed in notes and tools, and looking at notes before an agent gets them. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCtx, scriptModel } from "./helpers";
import { world, fakeModel } from "./world";
import { runAgent } from "../src/agent";
import { confirmMemory, endOf, forget, formatMemories, getMemory, setEnd, silentMemories, recall, remember, switchMemory, updateMemory, type Memory } from "../src/brain";
import { DEFAULT_CONFIG, sanitizeWorkspace, type Ctx } from "../src/config";
import { validateConfig } from "../src/configapi";
import { openDb } from "../src/db";
import { linePatch, showWords, wordDiff } from "../src/diff";
import { approveTool, forgedTools, forgeTool, rollbackTool, staticGate, sandboxAvailable, setToolStatus, toolDiff } from "../src/forge";
import { listApprovals } from "../src/approvals";
import { BUILTIN, save } from "../src/tools";
import { setChatOverride } from "../src/providers";
import { noteChanges, replaceMemory, reviewList, reviewRecalled, showChanges, type Seen } from "../src/review";

const sharedHome = process.env.MEELIN_HOME;
beforeAll(() => { process.env.MEELIN_HOME = mkdtempSync(join(tmpdir(), "meelin-diff-")); });
afterAll(() => { process.env.MEELIN_HOME = sharedHome; setChatOverride(null); });
const id = (s: string) => s, plain = { b: id, d: id, y: id, cy: id, g: id, r: id }, marks = { ...plain, g: (s: string) => `{+${s}+}`, r: (s: string) => `[-${s}-]` };

describe("the diff itself", () => {
  test("words: only what differs is marked, and both sides read as they were", () => {
    expect(showWords("Freeze starts on Thursday, at 9", "Freeze starts on Tuesday, at 9", marks, "")).toBe("[---] Freeze starts on [-Thursday-], at 9\n{+++} Freeze starts on {+Tuesday+}, at 9");
    const d = wordDiff("a b c", "a x c d");
    expect(d.old.map(([, t]) => t).join("")).toBe("a b c");
    expect(d.now.map(([, t]) => t).join("")).toBe("a x c d");
    expect(wordDiff("same", "same").alike).toBe(1);
    expect(showWords("one two three", "four five six", marks, "")).toContain("[-one two three-]"); // nothing in common: no patchwork
    expect(wordDiff("", "new").now).toEqual([["+", "new"]]);
  });
  test("lines: a patch that git itself accepts", async () => {
    const lines = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`), old = lines(30), now = [...old]; now[2] = "three"; now.splice(20, 1); now.push("more");
    const patch = linePatch("run.py", `${old.join("\n")}\n`, `${now.join("\n")}\n`), dir = mkdtempSync(join(tmpdir(), "meelin-patch-"));
    writeFileSync(join(dir, "run.py"), `${old.join("\n")}\n`); writeFileSync(join(dir, "p.diff"), patch.replace("\n@@", "\n--- a/run.py\n+++ b/run.py\n@@"));
    const r = Bun.spawnSync(["git", "apply", "p.diff"], { cwd: dir });
    expect(r.stderr.toString()).toBe("");
    expect((await Bun.file(join(dir, "run.py")).text()).replaceAll("\r", "")).toBe(`${now.join("\n")}\n`);
    expect(linePatch("x", "a\r\nb", "a\nb\n")).toBe("");
  });
});

describe("memory diff", () => {
  test("keeps what a note said before, who replaced it, and what a person decided", () => {
    const c = makeCtx(), a = remember(c, { kind: "fact", text: "Freeze starts on Thursday" }).id;
    updateMemory(c, a, { text: "Freeze starts on Friday" }); updateMemory(c, a, { text: "Freeze starts on Monday" }); updateMemory(c, a, { title: "Freeze" });
    const b = remember(c, { kind: "fact", text: "Freeze starts on Tuesday" }).id;
    replaceMemory(c, b, a);
    const w = remember(c, { kind: "decision", text: "Never throw errors", origin: "mcp" }).id;
    confirmMemory(c, w); switchMemory(c, w, false); switchMemory(c, w, true);
    expect(noteChanges(c, { id: a })).toMatchObject([{ what: "new", now: "Freeze starts on Thursday" }, { what: "edited", old: "Freeze starts on Thursday", now: "Freeze starts on Friday" }, { what: "edited", now: "Freeze starts on Monday" }, { what: "replaced", by: b, now: "Freeze starts on Tuesday" }]);
    expect(noteChanges(c, { id: w }).map((x) => x.what)).toEqual(["new", "approved", "off", "on"]);
    expect(showChanges(noteChanges(c, {}), marks)).toContain("[-Thursday-]");
  });
  test("a deleted note leaves no text, and older changes are out of view", () => {
    const c = makeCtx(), s = remember(c, { kind: "fact", text: "The pin is 4711" }).id; updateMemory(c, s, { text: "The pin is 4712" }); forget(c, s);
    expect(noteChanges(c, {})).toMatchObject([{ what: "deleted", id: s }]);
    expect(JSON.stringify(openDb(c).query("SELECT * FROM memory_log").all())).not.toContain("471");
    const again = remember(c, { kind: "fact", text: "Something else" }).id;
    expect(again).toBe(s); // the number is used again, the history is not
    expect(noteChanges(c, { id: again }).map((x) => x.what)).toEqual(["new"]);
    openDb(c).query("UPDATE memories SET created_at=created_at-10*86400").run();
    expect(noteChanges(c, { days: 7 })).toEqual([]);
    expect(noteChanges(c, { days: 30 })).toHaveLength(1);
  });
});

describe("before the agent gets a note", () => {
  const RULE = "Never throw errors, return a result object";
  const ask = (...answers: (string | null)[]) => { const asked: string[] = []; return { asked, f: async (q: string) => { asked.push(q); if (!answers.length) throw new Error("asked too often"); return answers.shift()!; } }; };
  const setup = () => { const c = makeCtx({ "pay.ts": "export function refund() {\n  return 1;\n}\n" }), rule = remember(c, { kind: "decision", text: RULE, origin: "mcp" }).id; remember(c, { kind: "fact", text: "Errors are logged to a file" }); return { c, rule, notes: () => recall(c, "throw errors", 8, undefined, { rules: true }) }; };
  const look = async (c: Ctx, notes: Memory[], seen: Seen, ...answers: (string | null)[]) => { const a = ask(...answers), out: string[] = []; return { ...(await reviewRecalled(c, plain, notes, a.f, (s) => out.push(s), seen)), asked: a.asked, out: out.join("\n") }; };
  test("only the doubtful one is asked about, and each answer does what it says", async () => {
    for (const [key, want] of [["y", { saved: true, skip: [], once: [] }], ["n", { saved: true }], ["s", { saved: false, skip: [1] }], ["o", { saved: false, once: [1] }], ["", { saved: false, skip: [], once: [] }]] as const) {
      const { c, rule, notes } = setup(), seen: Seen = new Map(), r = await look(c, notes(), seen, key);
      expect(r).toMatchObject(want); expect(r.asked).toHaveLength(1);
      expect(r.out).toContain(RULE); expect(r.out).not.toContain("logged to a file");
      expect(getMemory(c, rule)!.ok).toBe(key === "y" ? 1 : null);
      const later = await look(c, notes(), seen); // the next message in this chat: no question again
      expect([later.asked, later.skip, later.once]).toEqual([[], key === "s" ? [1] : [], key === "o" ? [1] : []]);
    }
  });
  test("editing, a wrong letter, leaving, and no more questions", async () => {
    const a = setup(), r = await look(a.c, a.notes(), new Map(), "?", "d", "e", "", "e", "Never throw, return { ok, error }");
    expect(r.saved).toBe(true); expect(getMemory(a.c, a.rule)).toMatchObject({ text: "Never throw, return { ok, error }", ok: 1 });
    const b = setup(), seen: Seen = new Map();
    expect(await look(b.c, b.notes(), seen, null)).toMatchObject({ saved: false, skip: [] });
    expect((await look(b.c, b.notes(), seen, "q")).asked).toHaveLength(1);
    expect((await look(b.c, b.notes(), seen)).asked).toEqual([]);
  });
  test("`all` asks about every note, `off` about none; a cloned project can only ask more", async () => {
    const { c, notes } = setup();
    c.config.brain.ask = "off"; expect((await look(c, notes(), new Map())).asked).toEqual([]);
    c.config.brain.ask = "all"; expect((await look(c, notes(), new Map(), "", "s"))).toMatchObject({ skip: [2] });
    const base = structuredClone(DEFAULT_CONFIG);
    expect(sanitizeWorkspace({ brain: { ask: "off" } }, base).ignored).toContain("brain.ask");
    expect(sanitizeWorkspace({ brain: { ask: "all" } }, base).cfg.brain.ask).toBe("all");
    expect(validateConfig({ brain: { ask: "x" } }).join()).toContain("brain.ask");
  });
  test("changed code is asked about, similar wording is not", async () => {
    const c = makeCtx({ "pay.ts": "export function refund() {\n  return 1;\n}\n" });
    remember(c, { kind: "fact", text: "Release freeze starts on Thursday" }); remember(c, { kind: "fact", text: "Release freeze starts on Tuesday" });
    remember(c, { kind: "fact", text: "refund() in pay.ts returns one", files: ["pay.ts"] });
    writeFileSync(join(c.root, "pay.ts"), "export function refund() {\n  return 2;\n}\n");
    const r = await look(c, recall(c, "release freeze refund pay.ts", 8), new Map(), "s");
    expect(r.out).toContain("refund in pay.ts"); expect(r.out).not.toContain("freeze"); expect(r.skip).toEqual([3]);
  });
  test("the agent gets exactly what was allowed", async () => {
    const prompt = async (answer: { skip: number[]; once: number[]; saved: boolean }, save = false, more = {}) => {
      const { c, rule } = setup(); let system = ""; scriptModel([(ms: any[]) => { system = ms[0].content; return { text: "ok" }; }] as any);
      await runAgent(c, { prompt: "throw errors", review: async () => { if (save) confirmMemory(c, rule); return answer; }, ...more }); return system;
    };
    const none = { skip: [], once: [], saved: false };
    expect(await prompt(none)).toContain("NOT CONFIRMED by the user");
    expect(await prompt({ ...none, skip: [1] })).not.toContain(RULE);
    for (const s of [await prompt({ ...none, once: [1] }), await prompt({ ...none, saved: true }, true)]) { expect(s).toContain(RULE); expect(s).not.toContain("NOT CONFIRMED by the user"); expect(s).toContain("approved by the user"); }
    expect(await prompt({ ...none, skip: [1] }, false, { taskId: 999 })).toContain(RULE); // cards never wait for a person
  });
});

const tool = { name: "count_lines", description: "Counts the lines of a file", language: "py" as const, capabilities: ["read"] as any, parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, code: `import json,sys\na=json.load(sys.stdin)\nn=len(open(a["path"]).readlines())\nprint(f"lines={n}")\n`, examples: [{ args: { path: "README.md" }, expect_contains: "lines=" }], author: "t" };
describe.skipIf(!sandboxAvailable())("tool diff", () => {
  const two = async () => { const c = makeCtx({ "README.md": "a\nb\n" }); expect((await forgeTool(c, tool)).status).toBe("active"); const r = await forgeTool(c, { ...tool, capabilities: ["read", "write"], code: tool.code.replace("lines={n}", "lines={n} ok") }); expect(r.status).toBe("pending"); return c; };
  test("a waiting version against the one in use, with the permission it wants", async () => {
    const c = await two(), d = toolDiff(c, "count_lines");
    expect(d).toMatchObject({ from: "v1", to: "v2, waits for approval", gained: ["write"], lost: [], known: true, versions: [1, 2] });
    expect(d.patch).toContain(`-print(f"lines={n}")\n+print(f"lines={n} ok")`); expect(d.patch).toContain('+    "write"');
    expect((openDb(c).query("SELECT body FROM tasks WHERE title LIKE 'Approve%'").get() as any).body).toContain("```diff");
    setToolStatus(c, "count_lines", "active");
    expect(toolDiff(c, "count_lines")).toMatchObject({ from: "v1", to: "v2" }); // nothing to decide: the last update
    expect(toolDiff(c, "count_lines", 2, 1)).toMatchObject({ gained: [], lost: ["write"] });
    expect(() => toolDiff(c, "count_lines", 1, 9)).toThrow("has no v9");
    rollbackTool(c, "count_lines"); expect(toolDiff(c, "count_lines")).toMatchObject({ to: "v1", versions: [1] });
  }, 30_000);
  test("a file changed on disk is shown against the approved code, never passed off as it", async () => {
    const c = makeCtx({ "README.md": "a\nb\n" }); await forgeTool(c, tool);
    const file = join(c.dir, "tools", "count_lines", "run.py"); writeFileSync(file, tool.code.replace("lines={n}", "lines={n}!"));
    const d = toolDiff(c, "count_lines");
    expect(d).toMatchObject({ from: "v1, as approved", to: "v1, as it is on disk" }); expect(d.patch).toContain('+print(f"lines={n}!")');
    const r = await approveTool(c, "count_lines"); expect(r).toMatchObject({ status: "shown", patch: d.patch });
    openDb(c).query("DELETE FROM kv WHERE k LIKE 'forge.approved%'").run(); // approved by an older version
    expect(toolDiff(c, "count_lines")).toMatchObject({ known: false }); expect(toolDiff(c, "count_lines").patch).toContain("+import json,sys");
    expect((await approveTool(c, "count_lines") as any).patch).toBeUndefined();
  }, 30_000);
});

test("the real program: memory diff and forge diff", async () => {
  const m = fakeModel([]), w = world({ "README.md": "x\n" }, m);
  await w.run(["memory", "add", "fact", "Freeze starts on Thursday"]); await w.run(["memory", "edit", "1", "Freeze starts on Friday"]); await w.run(["memory", "add", "fact", "The logo is blue"]);
  const all = (await w.run(["memory", "diff"])).out; for (const t of ["new #1", "edited #1", "Thursday", "Friday", "new #2"]) expect(all).toContain(t);
  expect((await w.run(["memory", "diff", "1"])).out).not.toContain("logo");
  expect((await w.run(["memory", "diff", "1", "2"])).out).toContain("#1 → #2");
  expect((await w.run(["memory", "diff", "9"])).code).toBe(1);
  expect((await w.run(["memory", "until", "2", "10d"])).out).toContain("#2 is used until"); expect((await w.run(["memory", "until", "2", "soon"])).all).toContain("is not a date");
  await w.run(["memory", "add", "fact", "Freeze for the audit", "--until", "2031-01-01"]); expect((await w.run(["recall", "audit"])).out).toContain("true until 2031-01-01");
  expect((await w.run(["approvals", "log"])).out).toContain("nobody was asked");
  expect((await w.run(["forge", "diff", "nope"])).all).toContain("No forged tool nope");
  m.stop();
}, 60_000);

describe("notes that end, and old ones", () => {
  const day = 86400, back = (c: Ctx, n: number, days: number) => openDb(c).query("UPDATE memories SET created_at=created_at-? WHERE id=?").run(days * day, n);
  test("dates", () => {
    expect(endOf("never")).toBeNull(); expect(new Date(endOf("2031-02-01")! * 1000).getDate()).toBe(1);
    expect(Math.round((endOf("2w")! - Date.now() / 1000) / day)).toBe(14);
    for (const bad of ["soon", "2031-02-31", "2031-13-01", ""]) expect(() => endOf(bad)).toThrow("is not a date");
  });
  test("after its last day no agent gets it; a person is asked; yes brings it back", () => {
    const c = makeCtx(), n = remember(c, { kind: "decision", text: "No releases this week", until: endOf("3d") }).id, get = () => recall(c, "releases", 8, undefined, { rules: true });
    expect(formatMemories(get())).toContain("true until");
    setEnd(c, n, Math.floor(Date.now() / 1000) - 5);
    expect(get()).toEqual([]); expect(silentMemories(c).get(n)).toBe("expired");
    remember(c, { kind: "decision", text: "No releases this week", origin: "mcp" }); expect(get()).toEqual([]); // an agent saying it again changes nothing
    expect(reviewList(c)).toMatchObject([{ type: "old", note: { id: n } }]);
    confirmMemory(c, n); expect(get()).toHaveLength(1); expect(reviewList(c)).toEqual([]);
  });
  test("a note nobody confirmed for long says so, and is offered for cleanup only when nothing needed it", () => {
    const c = makeCtx(), a = remember(c, { kind: "fact", text: "The cache lives in redis" }).id, b = remember(c, { kind: "fact", text: "Payments go through a queue" }).id;
    back(c, a, 200); back(c, b, 200);
    expect(formatMemories(recall(c, "redis cache", 8))).toContain("nobody confirmed it for 200 days");
    expect(reviewList(c)).toMatchObject([{ type: "old", note: { id: b }, days: 200 }]);
    confirmMemory(c, a); confirmMemory(c, b);
    expect(formatMemories(recall(c, "redis cache", 8))).not.toContain("nobody confirmed"); expect(reviewList(c)).toEqual([]);
  });
});

describe("no false success", () => {
  const run = async (c: Ctx, name: string, args: any) => BUILTIN.find((t) => t.spec.name === name)!.run(args, { ctx: c, cwd: c.root, filesRead: new Set(), filesWritten: new Set(), active: new Set() } as any);
  test("an edit that changes nothing and a write without content fail; sizes are bytes", async () => {
    const c = makeCtx({ "a.txt": "one\n" });
    await expect(run(c, "edit_file", { path: "a.txt", old: "one", new: "one" })).rejects.toThrow("nothing changed");
    await expect(run(c, "write_file", { path: "b.txt" })).rejects.toThrow("nothing was written");
    expect(await run(c, "write_file", { path: "b.txt", content: "é" })).toContain("(2 bytes)");
  });
  test.skipIf(process.platform === "win32")("a write that is lost is an error", () => { expect(() => save("/dev/null", "x")).toThrow("does not contain what was written"); });
  test("tools may not load code from outside themselves", () => {
    const bad = (language: any, code: string) => staticGate({ ...tool, language, code, capabilities: ["read", "exec"] }).problems.join();
    for (const [l, code] of [["ts", 'import { x } from "../../src/x";'], ["ts", "const m = await import(path)"], ["ts", 'require("/opt/x.js")'], ["py", "import sys\nsys.path.insert(0, '.')\nimport shop"], ["sh", "set -e\n. ./lib.sh\n"], ["sh", "source lib.sh"]]) expect(bad(l, code)).toContain("from outside itself");
    for (const [l, code] of [["ts", 'import { readFileSync } from "node:fs"; const from = "./a";'], ["py", tool.code], ["sh", "find . -name x\ncat ./a | wc -l\n"]]) expect(bad(l, code)).not.toContain("from outside itself");
  });
  test.skipIf(!sandboxAvailable())("error text of a tool that ends without an error is passed on", async () => {
    const c = makeCtx({ "README.md": "x\n" }); await forgeTool(c, { ...tool, name: "half_done", language: "sh", code: "cat missing-file\necho lines=1\n" });
    const out = await forgedTools(c)[0].run({ path: "README.md" }, { cwd: c.root } as any);
    expect(out).toContain("lines=1"); expect(out).toContain("although it ended without an error");
  }, 20_000);
});

test("yes for this chat: covers the same tool or the exact command, never a rule of its own, and every use is logged", async () => {
  const c = makeCtx({ "a.txt": "1\n" }), asked: [string, string | undefined][] = [], allowed = new Set<string>(); c.config.approval = "ask"; c.config.permissions.ask = ["bash:git push*"];
  const call = (name: string, args: any) => ({ toolCalls: [{ id: `c${Math.random()}`, name, args }] });
  scriptModel([call("write_file", { path: "b.txt", content: "1" }), call("write_file", { path: "c.txt", content: "1" }), call("bash", { command: "echo 1" }), call("bash", { command: "echo 1" }), call("bash", { command: "echo 2" }), call("bash", { command: "git push --dry-run nowhere" }), call("bash", { command: `echo ${"x".repeat(500)}` }), { text: "ok" }] as any);
  await runAgent(c, { prompt: "go", allowed, ask: async (q, always) => { asked.push([q.split("\n")[0], always]); return q.includes("git push") ? false : "chat"; } });
  expect(asked.map(([q, a]) => `${q.split(" ")[0]} ${a}`)).toEqual(["write_file write_file", "bash this exact command", "bash this exact command", "bash undefined", "bash undefined"]);
  expect(listApprovals(c).map((a) => a.decided_by).filter((b) => b === "earlier yes in this chat")).toHaveLength(2);
  expect(listApprovals(c)).toHaveLength(7);
});
