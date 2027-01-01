/** Notes are suggestions: an agent's rules wait for a person, disagreements are asked about, and edited code is noticed. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCtx, scriptModel } from "./helpers";
import { fakeModel, said, world } from "./world";
import { confirmMemory, formatMemories, getMemory, recall, reflectSession, remember, silentMemories, switchMemory } from "../src/brain";
import { DEFAULT_CONFIG, sanitizeWorkspace, type Ctx } from "../src/config";
import { validateConfig } from "../src/configapi";
import { openDb } from "../src/db";
import { personOnly } from "../src/approvals";
import { setChatOverride } from "../src/providers";
import { approveMemory, findConflicts, keepBoth, replaceMemory, reviewInTerminal, reviewList } from "../src/review";

const sharedHome = process.env.MEELIN_HOME;
beforeAll(() => { process.env.MEELIN_HOME = mkdtempSync(join(tmpdir(), "meelin-review-")); });
afterAll(() => { process.env.MEELIN_HOME = sharedHome; setChatOverride(null); });

const session = (c: Ctx, typed: string | null = null, prompt = "p") => `session:${(openDb(c).query("INSERT INTO sessions(role, model, prompt, said, status, started_at) VALUES('default','m',?,?,'ok',unixepoch()+60) RETURNING id").get(prompt, typed) as any).id}`;
const get = (c: Ctx, q: string, rules = true) => recall(c, q, 8, undefined, { rules });
const RULE = "Never throw errors, return a result object", ASK = "Add parsePrice in price.ts";

describe("what an agent wrote", () => {
  test("is no rule until a person agrees; a matching request gets it as a hint only", () => {
    const c = makeCtx(), { id, waiting } = remember(c, { kind: "decision", text: RULE, origin: session(c) });
    expect(waiting).toBe(true);
    expect(get(c, ASK)).toEqual([]);
    expect(formatMemories(get(c, "throw errors"))).toContain("NOT CONFIRMED by the user");
    expect(reviewList(c)).toMatchObject([{ type: "waiting", note: { id }, over: [] }]);
    approveMemory(c, id);
    expect(get(c, ASK).map((m) => m.text)).toEqual([RULE]);
    expect(formatMemories(get(c, ASK))).not.toContain("NOT CONFIRMED");
    expect(reviewList(c)).toEqual([]);
  });
  test("what the person typed themselves needs no second yes; text of cards, long pastes, and other numbers do", () => {
    const c = makeCtx(), rule = (text: string, typed: string | null, prompt?: string) => remember(c, { kind: "preference", text, origin: session(c, typed, prompt) }).waiting ?? false;
    expect(rule("Dates are written as 05.Mar.2031 for people", "Add greet.ts. By the way, dates for people are written like 05.Mar.2031.")).toBe(false);
    expect(rule("Metrics server listens on port 4817", "our metrics server listens on port 4818")).toBe(true);
    expect(rule("Deploy from the blue account", null, "Deploy from the blue account")).toBe(true); // a card or a job: nobody typed it
    expect(rule("Ship on Fridays only", `Ship on Fridays only ${"x ".repeat(1500)}`)).toBe(true);
    expect(rule("Do not use semicolons in code", "use semicolons in code")).toBe(true);
  });
  test("facts are used at once by default; with `all` nothing is, with `off` everything", () => {
    const c = makeCtx(), texts = () => get(c, "queue worker").map((m) => m.text);
    remember(c, { kind: "fact", text: "The queue worker polls every second", origin: session(c) });
    remember(c, { kind: "fact", text: "The queue worker is written in Go" });
    remember(c, { kind: "fact", text: "The queue worker counts retries", origin: "study:folder" }); // Meelin read the code itself
    expect(texts()).toHaveLength(3);
    c.config.brain.approve = "all";
    expect(texts().sort()).toEqual(["The queue worker counts retries", "The queue worker is written in Go"]);
    expect(reviewList(c)).toHaveLength(1);
    remember(c, { kind: "decision", text: RULE, origin: session(c) });
    c.config.brain.approve = "off";
    expect(get(c, ASK).map((m) => m.text)).toEqual([RULE]);
    expect(reviewList(c)).toEqual([]);
  });
  test("notes from before this version stay in use", () => {
    const c = makeCtx();
    remember(c, { kind: "decision", text: RULE, origin: session(c) });
    openDb(c).query("UPDATE memories SET ok=0").run(); // what the migration does
    expect(get(c, ASK).map((m) => m.text)).toEqual([RULE]);
  });
  test("a cloned project cannot loosen it, and an agent cannot approve", () => {
    const base = structuredClone(DEFAULT_CONFIG);
    expect(sanitizeWorkspace({ brain: { approve: "off" } }, base).ignored).toContain("brain.approve");
    expect(sanitizeWorkspace({ brain: { approve: "all" } }, base).cfg.brain.approve).toBe("all");
    expect(validateConfig({ brain: { approve: "maybe" } }).join()).toContain("brain.approve");
    for (const s of ["approve", "replace", "both"]) expect(personOnly("memory", [s, "1"])).toBe(true);
  });
});

describe("one note over another", () => {
  const SPACES = "Use two spaces for indentation", TABS = "Use tabs for indentation";
  const two = () => { const c = makeCtx(), a = remember(c, { kind: "decision", text: SPACES }).id, r = remember(c, { kind: "decision", text: TABS, replaces: a, origin: session(c) }); return { c, a, b: r.id, r }; };
  test("an agent's correction of a rule is a question; the old rule stays until the answer", () => {
    const { c, a, b, r } = two();
    expect(r).toMatchObject({ waiting: true, asks: a });
    expect(get(c, ASK).map((m) => m.text)).toEqual([SPACES]);
    expect(get(c, "indentation")[0]).toMatchObject({ id: a, disputed: b });
    expect(reviewList(c)).toMatchObject([{ type: "waiting", note: { id: b }, over: [{ id: a }] }]);
    expect(approveMemory(c, b)).toEqual([a]);
    expect(get(c, "indentation").map((m) => m.text)).toEqual([TABS]);
    expect(reviewList(c)).toEqual([]);
  });
  test("saying no keeps the old one, also when it is noted again", () => {
    const { c, a, b } = two();
    switchMemory(c, b, false);
    remember(c, { kind: "decision", text: TABS, replaces: a, origin: session(c) });
    expect(get(c, "indentation").map((m) => m.text)).toEqual([SPACES]);
    expect(reviewList(c)).toEqual([]);
    switchMemory(c, b, true); // a person wants it after all
    expect(getMemory(c, b)!.ok).toBe(1);
  });
  test("similar notes are asked about once: newer, older, or both", () => {
    const pair = () => { const c = makeCtx(); return { c, a: remember(c, { kind: "fact", text: "Release freeze starts on Thursday" }).id, b: remember(c, { kind: "fact", text: "Release freeze starts on Tuesday" }).id }; };
    const one = pair();
    expect(reviewList(one.c)).toMatchObject([{ type: "pair", newer: { id: one.b }, older: { id: one.a } }]);
    replaceMemory(one.c, one.a, one.b);
    expect(get(one.c, "freeze").map((m) => m.id)).toEqual([one.a]);
    replaceMemory(one.c, one.b, one.a); // changed their mind
    expect(get(one.c, "freeze").map((m) => m.id)).toEqual([one.b]);
    const both = pair();
    keepBoth(both.c, both.a, both.b);
    expect(reviewList(both.c)).toEqual([]);
    expect(get(both.c, "freeze").some((m) => m.newerId || m.disputed)).toBe(false);
    expect(() => replaceMemory(both.c, both.a, both.a)).toThrow("same note");
  });
  test("a model finds contradictions that share no words; it only asks, and not twice", async () => {
    const c = makeCtx(), a = remember(c, { kind: "fact", text: "Orders are stored in Postgres" }).id, b = remember(c, { kind: "fact", text: "All persistence moved to MySQL" }).id, x = remember(c, { kind: "fact", text: "The logo is blue" }).id;
    scriptModel([], () => ({ pairs: [{ a, b: `#${b}`, why: "which database" }, { a, b: 999 }, { a: x, b: x }, null] }));
    expect(await findConflicts(c)).toEqual({ looked: 3, found: 1 });
    expect(reviewList(c)).toMatchObject([{ type: "pair", newer: { id: b }, older: { id: a }, why: "which database" }]);
    expect(silentMemories(c).size).toBe(0);
    expect(formatMemories(get(c, "orders"))).toContain(`#${b} may correct it`);
    expect((await findConflicts(c)).found).toBe(0);
  });
  test("the reflector sees the notes in use and can say that one is out of date", async () => {
    const c = makeCtx(), a = remember(c, { kind: "fact", text: "Orders are stored in Postgres" }).id;
    let seen = "";
    scriptModel([], (_s, user) => { seen = user; return { memories: [{ kind: "fact", text: "All persistence moved to MySQL", corrects: a }, { kind: "fact", text: "The build needs Bun", corrects: 77 }] }; });
    await reflectSession(c, +session(c, null, "move the orders").slice(8));
    expect(seen).toContain(`#${a} fact: Orders are stored in Postgres`);
    expect(getMemory(c, a)!.hits).toBe(0);
    expect(reviewList(c)).toMatchObject([{ type: "pair", older: { id: a } }]);
  });
});

describe("code that changed since", () => {
  const PAY = "export function charge(n: number) {\n  return n * 2;\n}\nexport function refund(n: number) {\n  return -n;\n}\n";
  const edit = (c: Ctx, s: string, f = "pay.ts") => writeFileSync(join(c.root, f), s);
  test("only an edit of what the note is about counts, and a yes makes it current again", () => {
    const c = makeCtx({ "pay.ts": PAY }), { id } = remember(c, { kind: "fact", text: "`refund()` returns a negative amount", files: ["pay.ts"] });
    const changed = () => get(c, "refund amount")[0].changed;
    edit(c, `// a comment\r\n${PAY.replace("n * 2", "n * 3").replaceAll("\n", "\r\n")}`);
    expect(changed()).toBeUndefined();
    edit(c, PAY.replace("-n", "{ amount: -n }"));
    expect(changed()).toEqual(["refund in pay.ts"]);
    expect(formatMemories(get(c, "refund amount"))).toContain("CHANGED SINCE: refund in pay.ts");
    expect(reviewList(c)).toMatchObject([{ type: "changed", note: { id }, changed: ["refund in pay.ts"] }]);
    confirmMemory(c, id);
    expect(changed()).toBeUndefined();
    expect(reviewList(c)).toEqual([]);
  });
  test("without a name, the lines that the note is about count", () => {
    const c = makeCtx({ "conf.ts": "export const color = 'red';\nexport const metricsPort = 4817;\n" });
    remember(c, { kind: "fact", text: "Metrics listen on port 4817", files: ["conf.ts"] });
    edit(c, "export const color = 'blue';\nexport const metricsPort = 4817;\n", "conf.ts");
    expect(reviewList(c)).toEqual([]);
    edit(c, "export const color = 'blue';\nexport const metricsPort = 5000;\n", "conf.ts");
    expect(reviewList(c)).toMatchObject([{ type: "changed", changed: ["conf.ts"] }]);
  });
  test("a deleted file is asked about, and a note from before fingerprints raises no alarm", () => {
    const c = makeCtx({ "pay.ts": PAY, "old.ts": PAY }), { id } = remember(c, { kind: "fact", text: "Payments live in pay.ts", files: ["pay.ts"] });
    rmSync(join(c.root, "pay.ts"));
    expect(reviewList(c)).toMatchObject([{ type: "changed", note: { id }, gone: ["pay.ts"] }]);
    confirmMemory(c, id);
    expect(reviewList(c)).toEqual([]);
    const o = remember(c, { kind: "fact", text: "See old.ts for totals", files: ["old.ts"] }).id, p = getMemory(c, o)!.place!;
    openDb(c).query("UPDATE memories SET place=? WHERE id=?").run(JSON.stringify({ ...p, sums: undefined }), o);
    edit(c, "x", "old.ts");
    expect(reviewList(c)).toEqual([]);
  });
});

describe("the review in the terminal", () => {
  const plain = { b: (s: string) => s, d: (s: string) => s, y: (s: string) => s, cy: (s: string) => s, g: (s: string) => s, r: (s: string) => s };
  test("asks one by one; each answer does what it says", async () => {
    const c = makeCtx({ "a.ts": "export const limit = 5;\n" });
    const use = remember(c, { kind: "decision", text: RULE, origin: session(c) }).id, never = remember(c, { kind: "preference", text: "Answer in Klingon", origin: session(c) }).id, word = remember(c, { kind: "decision", text: "Deploy on Mondays", origin: session(c) }).id;
    const old = remember(c, { kind: "fact", text: "Release freeze starts on Thursday" }).id; remember(c, { kind: "fact", text: "Release freeze starts on Tuesday" });
    const gone = remember(c, { kind: "fact", text: "The limit in a.ts is 5", files: ["a.ts"] }).id;
    writeFileSync(join(c.root, "a.ts"), "export const limit = 9;\n");
    const out: string[] = [], asked: string[] = [], by: [RegExp, string[]][] = [[/Klingon/, ["?", "n"]], [/Deploy/, ["e", "Deploy on Tuesdays"]], [/Never throw/, ["y"]], [/freeze/, ["1"]], [/limit/, ["d"]]];
    const n = await reviewInTerminal(c, plain, async (q) => { asked.push(q); const last = out.findLast((t) => /left|last one/.test(t))!; return by.find(([r]) => r.test(last))![1].shift()!; }, (s) => out.push(s));
    expect(n).toBe(5);
    expect(out.join("\n")).toContain("please type one of the letters");
    expect(silentMemories(c).get(never)).toBe("off");
    expect(silentMemories(c).get(old)).toBe("replaced");
    expect(getMemory(c, word)).toMatchObject({ text: "Deploy on Tuesdays", ok: 1 });
    expect([getMemory(c, use)!.ok, getMemory(c, gone)]).toEqual([1, null]);
    expect(reviewList(c)).toEqual([]);
  });
  test("Enter leaves one for later, q or Ctrl-D stops, and nothing is decided", async () => {
    const c = makeCtx(); for (const t of ["Deploy on Mondays", "Answer in Klingon"]) remember(c, { kind: "decision", text: t, origin: session(c) });
    for (const answers of [["", "q"], ["", ""], [null]]) { const a = [...answers]; expect(await reviewInTerminal(c, plain, async () => a.shift()!, () => {})).toBe(0); expect(a).toEqual([]); }
    expect(reviewList(c)).toHaveLength(2);
  });
});

describe("the real program", () => {
  const remembered = { tools: [{ name: "remember", args: { kind: "decision", text: RULE } }] };
  test("an agent's rule waits, is shown, and is a rule after `memory approve`", async () => {
    const m = fakeModel([remembered, { text: "done" }]), w = world({ "README.md": "x\n" }, m);
    const first = await w.run(["run", "look around"]);
    expect(first.all).toContain("waits for your OK");
    expect(said(m.calls[1])).toContain("The user decides whether it is used as a rule");
    expect((await w.run(["memory", "review"])).out).toContain("It is not a rule until you agree");
    expect((await w.run(["status"])).out).toContain("1 note to review");
    await w.run(["run", "add parsePrice"]);
    expect(said(m.calls.at(-1)!)).not.toContain(RULE);
    expect((await w.run(["memory", "approve", "1"])).out).toContain("#1 is used");
    await w.run(["run", "add parsePrice"]);
    expect(said(m.calls.at(-1)!)).toContain(RULE);
    expect((await w.run(["memory", "review"])).out).toContain("nothing to review");
    expect((await w.run(["memory", "both", "1"])).code).toBe(1);
    m.stop();
  }, 90_000);
  test("words typed by the person are a rule at once", async () => {
    const m = fakeModel([remembered, { text: "ok" }]), w = world({ "README.md": "x\n" }, m);
    expect((await w.run(["run", "We never throw errors here, we return a result object. Just confirm."])).all).not.toContain("waits for your OK");
    await w.run(["run", "add parsePrice"]);
    expect(said(m.calls.at(-1)!)).toContain(RULE);
    m.stop();
  }, 60_000);
});
