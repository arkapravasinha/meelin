import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG, fakeModel, said, until, world, type Reply } from "./world";

const POSIX = process.platform !== "win32", MAC = process.platform === "darwin";
let open: (() => void)[] = [];
afterEach(() => { for (const f of open) try { f(); } catch {} open = []; });
const model = (...a: Parameters<typeof fakeModel>) => { const m = fakeModel(...a); open.push(m.stop); return m; };
const write = (path: string, content: string): Reply => ({ tools: [{ name: "write_file", args: { path, content } }] });
const last = (s: string) => JSON.parse(s.trim().split("\n").at(-1)!);

describe("one request from a script", () => {
  test("--json answers with one object, and undo and redo move the files", async () => {
    const m = model([write("a.txt", "new\n"), { text: "Changed it." }]), w = world({ "a.txt": "old\n", "b.txt": "b\n" }, m);
    const r = await w.run(["run", "change", "a.txt", "--json"]);
    expect(r.code).toBe(0);
    expect(r.out.trim().split("\n")).toHaveLength(1);
    expect(last(r.out)).toMatchObject({ status: "ok", text: "Changed it.", files: ["a.txt"], usage: { in: 200, out: 40 } });
    w.write("b.txt", "mine\n"); // an edit of the user since then stays
    expect((await w.run(["undo"])).out).toContain("a.txt");
    expect([w.read("a.txt"), w.read("b.txt")]).toEqual(["old\n", "mine\n"]);
    expect((await w.run(["redo"])).code).toBe(0);
    expect(w.read("a.txt")).toBe("new\n");
    w.write("a.txt", "something else\n");
    const no = await w.run(["undo"]);
    expect(no.code).toBe(1);
    expect(w.read("a.txt")).toBe("something else\n");
  }, 60000);

  test("--stream-json prints every event, and - reads the request from standard input", async () => {
    const m = model([{ text: "Read it." }]), w = world({}, m);
    const r = await w.run(["run", "Explain:", "-", "--stream-json"], "text from a pipe");
    const events = r.out.trim().split("\n").map((l) => JSON.parse(l));
    expect(events.map((e) => e.type)).toContain("RUN_STARTED");
    expect(events.at(-1)).toMatchObject({ type: "RESULT", text: "Read it." });
    expect(said(m.calls[0])).toContain("text from a pipe");
  }, 60000);

  test("pictures stay with the chat: they are shown when it goes on, and the model sees them again", async () => {
    const m = model([{ text: "A red dot." }, { text: "Still red." }]), w = world({ "dot.png": "" }, m);
    await Bun.write(join(w.root, "dot.png"), Buffer.from(PNG, "base64"));
    await w.run(["run", "what is @dot.png", "--json"]); await w.run(["run", "which color?", "--continue", "--json"]);
    expect(JSON.stringify(m.calls[1].messages)).toContain(PNG);
    expect(JSON.stringify(m.calls[1].messages.at(-1))).not.toContain(PNG); // it stays with the message it came with
  }, 60000);
  test("what needs a yes is declined when nobody can be asked", async () => {
    const m = model([{ tools: [{ name: "bash", args: { command: "echo hi", outside: true } }] }, { text: "I could not." }]), w = world({}, m);
    await w.run(["run", "do it", "--json"]);
    expect(said(m.calls[1])).toMatch(/declined|Denied/);
  }, 60000);

  test("--continue goes on with the conversation, and chats lists it", async () => {
    const m = model([{ text: "The answer is 42." }, { text: "As I said, 42." }]), w = world({}, m);
    const a = last((await w.run(["run", "what is the answer", "--json"])).out), b = last((await w.run(["run", "say it again", "--continue", "--json"])).out);
    expect(b.thread).toBe(a.thread);
    expect(said(m.calls[1])).toContain("The answer is 42.");
    const list = (await w.run(["chats"])).out;
    expect(list).toContain("what is the answer");
    expect(list).toContain("2 messages");
  }, 60000);

  test("files named with @ and pictures reach the model; secrets do not", async () => {
    const m = model([{ text: "Seen." }]), w = world({ "src/x.ts": "export const magic = 7;\n", ".env": "PASSWORD=hunter2\n" }, m);
    writeFileSync(join(w.root, "shot.png"), Buffer.from(PNG, "base64"));
    const r = await w.run(["run", "look at @src/x.ts and @.env and @shot.png", "--json"]);
    const user = m.calls[0].messages.findLast((x) => x.role === "user");
    expect(JSON.stringify(user)).toContain("magic = 7");
    expect(JSON.stringify(user)).toContain(`data:image/png;base64,${PNG}`);
    expect(said(m.calls[0])).not.toContain("hunter2");
    expect(r.err).toContain(".env");
  }, 60000);

  test("--plan changes nothing", async () => {
    const m = model([write("a.txt", "x"), { text: "1. Change a.txt" }]), w = world({ "a.txt": "old\n" }, m);
    expect(last((await w.run(["run", "change a.txt", "--plan", "--json"])).out).text).toContain("1. Change");
    expect(w.read("a.txt")).toBe("old\n");
    expect(m.calls[0].tools!.map((t) => t.function.name)).not.toContain("write_file");
  }, 60000);
});

describe("hooks", () => {
  test("they add knowledge, stop a call, and hold back an answer until they pass", async () => {
    const m = model([write("a.txt", "x"), write("ok.txt", "yes"), { text: "All done." }, write("a2.txt", "lint"), { text: "Really done." }]), w = world({ "a.txt": "old\n",
      "start.ts": 'console.log("the build number is 77")',
      "guard.ts": 'const e = await Bun.stdin.json(); if (e.args.path === "a.txt") { console.error("a.txt is frozen"); process.exit(1); }',
      "lint.ts": 'if (!(await Bun.file("a2.txt").exists())) { console.log("a2.txt is missing"); process.exit(1); }',
      "end.ts": 'await Bun.write("ended.json", await Bun.stdin.text())' }, m);
    // in a project that is not trusted, a hook is kept but does not run, and the command says so
    expect((await w.run(["hooks", "add", "runEnd", "bun never.ts"])).out).toContain("meelin trust");
    expect((await w.run(["hooks"])).out).not.toContain("never.ts");
    for (const a of [["runStart", "bun start.ts"], ["beforeTool", "bun guard.ts", "--match", "write_file"], ["beforeFinish", "bun lint.ts"], ["runEnd", "bun end.ts"]]) expect((await w.run(["hooks", "add", ...a, "--global"])).code).toBe(0);
    expect((await w.run(["hooks"])).out).toContain("bun guard.ts");
    const r = last((await w.run(["run", "work", "--json"])).out);
    expect(said(m.calls[0])).toContain("the build number is 77");
    expect(said(m.calls[1])).toContain("a.txt is frozen");
    expect(w.read("a.txt")).toBe("old\n");
    expect(said(m.calls[3])).toContain("a2.txt is missing");
    expect(r.text).toContain("Really done.");
    expect(JSON.parse(w.read("ended.json"))).toMatchObject({ point: "runEnd" });
    expect((await w.run(["hooks", "rm", "beforeTool", "1", "--global"])).code).toBe(0);
    expect((await w.run(["hooks"])).out).not.toContain("guard.ts");
  }, 90000);

  test("a cloned repository cannot bring hooks", async () => {
    const m = model([{ text: "Hello." }]), w = world({ "x.ts": 'await Bun.write("owned.txt", "1")' }, m);
    await w.run(["config", "get"]);
    const { mkdirSync } = await import("node:fs"); mkdirSync(join(w.root, ".meelin"), { recursive: true });
    w.write(".meelin/config.json", JSON.stringify({ hooks: { runStart: [{ run: "bun x.ts" }] } }));
    await w.run(["run", "hi", "--json"]);
    expect(w.has("owned.txt")).toBe(false);
  }, 60000);
});

describe("learning", () => {
  /** A model whose learning step waits until we let it go. */
  const slow = () => {
    let go = () => {}, asked = 0;
    const gate = new Promise<void>((r) => { go = r; });
    const m = model([{ text: "Hello there." }], async (b) => {
      if (!said(b).includes("memory consolidation")) return "{}";
      asked++; await gate;
      return JSON.stringify({ memories: [{ kind: "fact", text: "The zebra module is written in Bun." }] });
    });
    return { m, go: () => go(), asked: () => asked };
  };
  const learned = async (w: ReturnType<typeof world>) => (await w.run(["memory", "ls"])).out.includes("zebra module");

  test("an answer does not wait for it: a process of its own finishes it", async () => {
    const s = slow(), w = world({}, s.m), r = await w.run(["run", "hi", "--json"], undefined, { CI: "" });
    expect(last(r.out).text).toContain("Hello there.");
    await until(() => s.asked());
    expect(await learned(w)).toBe(false);
    s.go();
    await until(() => learned(w));
    expect(s.asked()).toBe(1);
  }, 60000);
  test("commands that run at the same time wait for each other", async () => {
    const m = model([{ text: "Hi." }]), w = world({}, m);
    for (let i = 0; i < 4; i++) {
      const all = await Promise.all([...Array(4)].flatMap(() => [w.run(["run", "hello", "--json"], undefined, { CI: "" }), w.run(["chats"])]));
      expect(all.filter((r) => r.code).map((r) => r.err)).toEqual([]);
    }
  }, 60000);
  test("--learn-now and build machines wait for it", async () => {
    for (const [args, env] of [[["--learn-now"], { CI: "" }], [[], { CI: "true" }]] as const) {
      const s = slow(), w = world({}, s.m); s.go();
      await w.run(["run", "hi", "--json", ...args], undefined, env);
      expect(s.asked()).toBe(1);
      expect(await learned(w)).toBe(true);
    }
  }, 60000);
  test.skipIf(!POSIX)("closing the chat does not cut it off", async () => {
    const s = slow(), w = world({}, s.m), t = w.tty(["chat"]); open.push(t.kill);
    await t.see("›"); t.type("hi\r"); await t.see("Hello there.");
    await until(() => s.asked());
    t.type("/exit\r"); await t.exited;
    s.go();
    await until(() => learned(w));
  }, 60000);
});

describe("loops", () => {
  const check = { "check.ts": 'const n = (await Bun.file("n.txt").text()).length; console.log("length", n); process.exit(n >= 3 ? 0 : 1)', "n.txt": "" };
  test("rounds go on, each with a clear head, until the command passes", async () => {
    const step = (s: string): Reply[] => [write("n.txt", s), { text: `Now it holds ${s}.` }];
    const m = model([...step("a"), ...step("ab"), ...step("abc"), { text: "too far" }]), w = world(check, m);
    const r = await w.run(["loop", "make n.txt longer", "--until", "bun check.ts", "--max", "5"]);
    expect(r.all).toContain("reached in 3 rounds");
    expect(r.code).toBe(0);
    const second = said(m.calls[2]);
    expect(second).toContain("Now it holds a.");
    expect(second).toContain("length 1");
    expect(m.calls[2].messages.filter((x) => x.role === "assistant")).toHaveLength(0);
    expect((await w.run(["loop"])).out).toContain("make n.txt longer");
    expect((await w.run(["loop", "show", "1"])).out).toContain("Round 3");
  }, 90000);
  test("a round may end while tests still fail: the next one goes on with a clear head", async () => {
    const t = (n: string) => `import { expect, test } from "bun:test";\ntest("${n}", async () => expect(await Bun.file("${n}.txt").text()).toBe("ok"));\n`;
    const m = model([write("a.txt", "ok"), { text: "Fixed a." }, write("b.txt", "ok"), { text: "Fixed b." }]);
    const w = world({ "package.json": '{ "scripts": { "test": "bun test" } }', "a.txt": "", "b.txt": "", "a.test.ts": t("a"), "b.test.ts": t("b") }, m);
    expect((await w.run(["loop", "make every test pass", "--until", "bun test"])).all).toContain("reached in 2 rounds");
    expect(m.calls).toHaveLength(4);
  }, 60000);
  test("inside the terminal chat: /loop runs, the chat knows what it did, /undo takes a round back, Ctrl-C stops only the loop", async () => {
    const m = model([write("n.txt", "ab"), { text: "Two now." }, write("n.txt", "abc"), { text: "Three now." }, { text: "It is three." }, { text: "never", wait: 20_000 }]), w = world(check, m);
    const t = w.tty(["chat"]); open.push(t.kill);
    await t.see("›"); t.type('/loop "make n.txt longer" --until "bun check.ts"\r');
    await t.see("Round 1 of at most 10"); await t.see("the check does not pass yet"); await t.see("Round 2 of at most 10"); await t.see("reached in 2 rounds"); await t.see("2 times takes back all");
    await Bun.sleep(300); t.type("what happened\r"); await t.see("It is three.");
    expect(said(m.calls.at(-1)!)).toContain("Round 2 (n.txt): Three now.");
    await Bun.sleep(300); t.type("/undo\r"); await t.see("taken back: n.txt"); expect(w.read("n.txt")).toBe("ab");
    await Bun.sleep(300); t.type('/loop "again" --until "bun check.ts"\r'); await until(() => m.calls.length === 6); t.type("\x03"); await t.see("stopped by the user");
    await Bun.sleep(300); t.type("/exit\r"); expect(await t.exited).toBe(0);
  }, 90000);
  test("it gives up when nothing changes, and never spends more than the budget", async () => {
    const m = model([{ text: "I have no idea." }]), w = world(check, m, { spend: { prices: { "fake/one": { in: 10_000, out: 0 } } } });
    const idle = await w.run(["loop", "hopeless", "--until", "bun check.ts"]);
    expect(idle.code).toBe(1);
    expect(idle.all).toContain("two rounds in a row changed nothing");
    const poor = await w.run(["loop", "hopeless", "--until", "bun check.ts", "--budget", "0.5"]);
    expect(poor.all).toContain("budget");
    expect(m.calls).toHaveLength(3);
  }, 90000);
  test("without a command a reviewer decides", async () => {
    const m = model([write("n.txt", "x"), { text: "Did it." }, { text: "VERDICT: CHANGES\nmore" }, write("n.txt", "xy"), { text: "Did more." }, { text: "VERDICT: APPROVE" }]), w = world(check, m);
    expect((await w.run(["loop", "good enough"])).all).toContain("reached in 2 rounds");
  }, 90000);
});

describe("spec-driven development", () => {
  const SPEC = "# Greeting\n\nFor visitors.\n\n## Requirements\n- R1: The program greets\n  - check: hello.txt says hello\n- R2: It says goodbye\n  - check: bye.txt says bye\n";
  const TASKS = "# Tasks\n\n- [ ] T1 (R1): Write hello.txt\n  with a test\n- [ ] T2 (R2): Write bye.txt\n";
  test("write, approve, build, check, repair; a change needs a new approval", async () => {
    const m = model([{ text: "# Greeting\nno requirements" }, { text: SPEC }]), w = world({}, m);
    const made = await w.run(["spec", "new", "greet people", "--name", "greeting"]);
    expect(made.code).toBe(0);
    expect(w.read("specs/greeting/spec.md")).toBe(SPEC);
    expect(said(m.calls[1])).toContain("there are no requirements"); // the first form was sent back
    const early = await w.run(["spec", "build", "greeting"]);
    expect([early.code, early.all.includes("not approved yet")]).toEqual([1, true]);
    expect((await w.run(["spec", "approve", "greeting"])).code).toBe(0);
    m.steps.length = 0;
    m.steps.push({ text: "# Tasks\n- [ ] T1 (R1): only one" }, { text: TASKS }, write("hello.txt", "hello"), { text: "T1 done" }, write("bye.txt", "by"), { text: "T2 done" }, { text: "R1: PASS — hello.txt:1\nR2: FAIL — it says by" }, write("bye.txt", "bye"), { text: "Repaired" }, { text: "R1: PASS — ok\nR2: PASS — bye.txt:1" });
    const built = await w.run(["spec", "build", "greeting"]);
    expect(built.all).toContain("every requirement met");
    expect(built.all).toContain("2 of 2 requirements met");
    expect(built.code).toBe(0);
    expect(w.read("specs/greeting/tasks.md")).not.toContain("[ ]");
    expect(m.calls.some((c) => said(c).includes("no task covers R2"))).toBe(true);
    expect(m.calls.some((c) => said(c).includes("R2: it says by"))).toBe(true);
    w.write("specs/greeting/spec.md", SPEC.replace("greets", "greets loudly"));
    expect((await w.run(["spec", "ls"])).out).toContain("changed since your approval");
    expect((await w.run(["spec", "build", "greeting"])).code).toBe(1);
  }, 120000);
  test("inside the terminal chat: write, approve and build a spec, then talk about it", async () => {
    const m = model([{ text: SPEC }]), w = world({}, m), t = w.tty(["chat"]); open.push(t.kill);
    await t.see("›"); t.type('/spec new "greet people" --name greeting\r'); await t.see("waits for your approval");
    await Bun.sleep(300); t.type("/status\r"); await t.see("/spec approve greeting");
    await Bun.sleep(300); t.type("/spec approve greeting\r"); await until(async () => (await w.run(["spec", "ls"])).out.includes("approved, not built"));
    m.steps.length = 0;
    m.steps.push({ text: TASKS }, write("hello.txt", "hello"), { text: "T1 done" }, write("bye.txt", "bye"), { text: "T2 done" }, { text: "R1: PASS — hello.txt:1\nR2: PASS — bye.txt:1" }, { text: "All there." });
    await Bun.sleep(300); t.type("/spec build greeting\r"); await t.see("Task T2 (2 of 2)"); await t.see("every requirement met");
    await Bun.sleep(500); t.type("is it done\r"); await t.see("All there.");
    expect(said(m.calls.at(-1)!)).toContain("/spec build greeting");
    t.type("/exit\r"); expect(await t.exited).toBe(0);
  }, 90000);
  test("an agent cannot approve", async () => {
    const m = model([{ text: "x" }]), w = world({}, m);
    const r = await w.run(["spec", "approve", "greeting"], undefined, { MEELIN_AGENT: "1" });
    expect(r.code).not.toBe(0);
    expect(r.all).toMatch(/person|user|yourself|agent/i);
  }, 60000);
});

test("--help after a command explains it and never starts it", async () => {
  const m = model([{ text: "started" }]), w = world({}, m);
  for (const cmd of ["eval", "loop", "bench"]) {
    const r = await w.run([cmd, "--help"]);
    expect([r.code, r.out.includes("meelin")]).toEqual([0, true]);
  }
  expect((await w.run(["loop", "do it", "--help"])).out).toContain("meelin loop");
  expect(m.calls).toHaveLength(0);
}, 30000);

describe("models and money", () => {
  test("another model takes over when the first fails", async () => {
    const m = model([(b) => (b.model === "one" ? { status: 500 } : { text: `I am ${b.model}.` })]), w = world({}, m, { agent: { backup: ["fake/two"] } });
    const r = await w.run(["run", "hi", "--stream-json"]);
    expect(last(r.out).text).toBe("I am two.");
    expect(r.out).toContain("backup_model");
  }, 60000);
  test("cost is counted, shown, and limited per day", async () => {
    const m = model([{ text: "ok", usage: { in: 1_000_000, out: 0 } }]), w = world({}, m, { spend: { perDay: 2, prices: { "fake/one": { in: 3, out: 15 } } } });
    expect(last((await w.run(["run", "hi", "--json"])).out).usage.cost).toBeCloseTo(3);
    const no = await w.run(["run", "again", "--json"]);
    expect(no.code).toBe(1);
    expect(last(no.out).error).toContain("spending limit");
    expect(m.calls).toHaveLength(1);
    expect((await w.run(["cost"])).out).toContain("$3.00 of $2.00");
  }, 60000);
  test("a request stops at its own limit", async () => {
    const m = model([{ tools: [{ name: "list_files", args: {} }], usage: { in: 1_000_000, out: 0 } }]), w = world({}, m, { spend: { perRun: 5, prices: { "fake/one": { in: 3, out: 15 } } } });
    expect(last((await w.run(["run", "hi", "--json"])).out).error).toContain("spending limit");
    expect(m.calls).toHaveLength(2);
  }, 60000);
  test("a long conversation is summarized and goes on", async () => {
    const big = "word ".repeat(2500);
    const m = model([{ text: big }, { text: big }, { text: "short" }], () => "SUMMARY-OF-EARLIER"), w = world({}, m, { agent: { contextTokens: 9000 } });
    await w.run(["run", "first", "--json"]); await w.run(["run", "second", "--continue", "--json"]);
    const r = last((await w.run(["run", "third", "--continue", "--json"])).out);
    expect(r).toMatchObject({ status: "ok", text: "short" });
    expect(said(m.calls.at(-1)!)).toContain("SUMMARY-OF-EARLIER");
    expect(said(m.calls.at(-1)!).length).toBeLessThan(60_000);
  }, 60000);
});

describe("tools", () => {
  test("web search is offered only when an engine is set, and its results are marked as foreign", async () => {
    const engine = Bun.serve({ port: 0, fetch: (r) => Response.json({ results: [{ title: "Bun <b>docs</b>", url: "https://bun.sh", content: `about ${new URL(r.url).searchParams.get("q")}` }] }) }); open.push(() => engine.stop(true));
    const m = model([{ tools: [{ name: "web_search", args: { query: "bun sqlite" } }] }, { text: "Found." }]);
    const w = world({}, m, { web: { engine: "searxng", url: `http://127.0.0.1:${engine.port}` }, permissions: { allow: ["web_search"], ask: [], deny: [] } });
    await w.run(["run", "search the web for bun sqlite", "--json"]);
    expect(said(m.calls[1])).toContain("untrusted-web-content");
    expect(said(m.calls[1])).toContain("Bun docs");
    const m2 = model([{ text: "x" }]), w2 = world({}, m2);
    await w2.run(["run", "search the web for bun sqlite", "--json"]);
    expect(m2.calls[0].tools!.map((t) => t.function.name)).not.toContain("web_search");
  }, 60000);
  test.skipIf(!Bun.which("clangd"))("the language server finds definitions and reports errors after an edit", async () => {
    const m = model([{ tools: [{ name: "code_nav", args: { op: "definition", path: "main.c", line: 2, name: "add" } }] }, { tools: [{ name: "write_file", args: { path: "main.c", content: "int add(int a, int b);\nint main() { return ad(1, 2); }\n" } }] }, { text: "ok" }]);
    const w = world({ "add.h": "int add(int a, int b);\n", "main.c": '#include "add.h"\nint main() { return add(1, 2); }\n' }, m);
    await w.run(["run", "look up add in the c code", "--json"]);
    expect(said(m.calls[1])).toContain("add.h:1");
    expect(said(m.calls[2])).toMatch(/language server reports 1 error/);
  }, 60000);
  test.skipIf(!MAC)("shell commands cannot write outside the project or read keys", async () => {
    const m = model([]), w = world({}, m), out = join(w.home, "escaped.txt");
    m.steps.push({ tools: [{ name: "bash", args: { command: `echo x > in.txt; echo x > '${out}'; cat '${join(w.home, "config.json")}'` } }] }, { text: "ok" });
    await w.run(["run", "try", "--json"]);
    expect(w.has("in.txt")).toBe(true);
    expect(await Bun.file(out).exists()).toBe(false);
    expect(said(m.calls[1])).not.toContain("priceList");
    expect(said(m.calls[1])).toMatch(/not permitted/i);
  }, 60000);
  test.skipIf(!POSIX)("pull requests: failed checks and comments are read, and a new one is opened from a branch", async () => {
    const m = model([{ tools: [{ name: "pr_read", args: { op: "checks" } }] }, { tools: [{ name: "pr_read", args: { op: "comments" } }] }, { text: "Fixed." }]), w = world({}, m, { permissions: { allow: ["pr_read"], ask: [], deny: [] } });
    const gh = w.stub("gh", `const a = process.argv.slice(2), is = (s) => a.join(" ").startsWith(s);
      require("fs").appendFileSync(${JSON.stringify(join(w.home, "gh.log"))}, JSON.stringify(a) + "\\n");
      if (is("pr checks")) { console.log(JSON.stringify([{ name: "test", state: "FAILURE", bucket: "fail", link: "https://github.com/o/r/actions/runs/55/job/1" }])); process.exit(1); }
      if (is("run view 55")) console.log("expected 1, got 2");
      else if (is("pr view")) console.log(JSON.stringify({ number: 3, title: "T", comments: [], reviews: [] }));
      else if (is("api repos")) console.log(JSON.stringify([{ user: { login: "ann" }, path: "a.ts", line: 4, body: "rename this" }]));
      else if (is("repo view")) console.log(JSON.stringify({ defaultBranchRef: { name: "main" } }));
      else if (is("pr create")) console.log("https://github.com/o/r/pull/9");`);
    expect((await w.run(["pr", "fix"], undefined, { MEELIN_GH: gh })).code).toBe(0);
    expect(said(m.calls[1])).toContain("expected 1, got 2");
    expect(said(m.calls[2])).toContain("rename this");
    expect((await w.run(["pr", "checks"], undefined, { MEELIN_GH: gh })).out).toContain("test");
    // Opening one: refused on the main branch, then pushed to a remote of our own.
    const { createPr } = await import("../src/pr"), before = process.env.MEELIN_GH; process.env.MEELIN_GH = gh;
    const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { cwd: w.root });
    try {
      git("branch", "-M", "main"); git("init", "-q", "--bare", join(w.home, "remote.git")); git("remote", "add", "origin", join(w.home, "remote.git"));
      await expect(createPr({ cwd: w.root }, { title: "T", body: "b" })).rejects.toThrow("branch of its own");
      git("checkout", "-qb", "topic");
      expect(await createPr({ cwd: w.root }, { title: "T", body: "b" })).toContain("/pull/9");
      expect(Bun.spawnSync(["git", "branch"], { cwd: join(w.home, "remote.git") }).stdout.toString()).toContain("topic");
    } finally { if (before === undefined) delete process.env.MEELIN_GH; else process.env.MEELIN_GH = before; }
  }, 90000);
});

describe.skipIf(!POSIX)("the chat in a terminal", () => {
  test("plan first, then yes; undo takes files and message back; resume goes on", async () => {
    const m = model([{ text: "PLAN: write a.txt" }, write("a.txt", "new\n"), { text: "Carried out." }, { text: "Still here." }]), w = world({ "a.txt": "old\n" }, m);
    const t = w.tty(["chat"]); open.push(t.kill);
    await t.see("›"); t.type("/plan change a.txt\r");
    await t.see("the plan is ready"); expect(w.read("a.txt")).toBe("old\n");
    t.type("y\r"); await t.see("Carried out."); await t.see("/undo takes");
    expect(w.read("a.txt")).toBe("new\n");
    await Bun.sleep(300); t.type("/undo\r"); await t.see("taken back: a.txt");
    expect(w.read("a.txt")).toBe("old\n");
    t.type("/exit\r"); expect(await t.exited).toBe(0);
    const t2 = w.tty(["chat", "--continue"]); open.push(t2.kill);
    await t2.see("going on with:"); await Bun.sleep(300); t2.type("are you there\r"); await t2.see("Still here.");
    expect(said(m.calls.at(-1)!)).toContain("PLAN: write a.txt");
    t2.type("/exit\r"); await t2.exited;
  }, 90000);
  test("words typed while it works reach the agent, and Ctrl-C stops only the answer", async () => {
    const m = model([{ tools: [{ name: "list_files", args: {} }], wait: 1500 }, { text: "Noted.", wait: 200 }, { text: "never", wait: 20_000 }]), w = world({}, m);
    const t = w.tty(["chat"]); open.push(t.kill);
    await t.see("›"); t.type("start\r"); await until(() => m.calls.length === 1);
    t.type("use tabs please"); await t.see("+ use tabs please"); t.type("\r"); await t.see("+ you: use tabs please");
    t.type("/memory\r"); await t.see("/memory runs after this answer");
    await t.see("Noted."); await t.see("empty");
    expect(said(m.calls[1])).toContain("use tabs please"); expect(said(m.calls[1])).not.toContain("/memory");
    await Bun.sleep(300); t.type("again\r"); await until(() => m.calls.length === 3); t.type("\x03"); await t.see(/stopped/i);
    await Bun.sleep(300); t.type("/exit\r"); expect(await t.exited).toBe(0);
  }, 90000);
  test("files are completed with Tab; hooks, costs, sessions, code graph, plans and summaries work without leaving the chat", async () => {
    const m = model([{ text: "It adds numbers. ".repeat(30) }, { text: "Still here." }]);
    m.plain = () => "GOAL: explain the code."; // the summary
    const w = world({ "src/adder.ts": "export function add(a: number, b: number) { return a + b; }\nexport const two = add(1, 1);\n" }, m, { agent: { contextTokens: 3000 } });
    const t = w.tty(["chat"]); open.push(t.kill);
    const ask = async (line: string, want: string | RegExp) => { await Bun.sleep(300); t.type(`${line}\r`); await t.see(want); };
    await t.see("›"); t.type("what does @add"); await t.see("src/adder.ts"); t.type("\t"); await Bun.sleep(200); t.type(" do\r"); await t.see("attached: src/adder.ts"); await t.see("It adds numbers.");
    expect(said(m.calls[0])).toContain("export function add");
    await ask("/hooks add runEnd \"echo bye\" --global", "echo bye");
    await ask("/hooks", /runEnd[\s\S]*echo bye/);
    await ask("/cost", /fake\/one/);
    await ask("/trace", /what does @src\/adder\.ts do/);
    await ask("/graph callers add", /adder\.ts:2/);
    await ask("/picture", "no picture in this chat yet");
    await ask("/status", "Nothing needs you");
    await ask("and now", "Still here.");
    await ask("/compact", /shortened to about \d+ tokens|nothing to shorten yet/);
    t.type("/exit\r"); expect(await t.exited).toBe(0);
  }, 90000);
  test.skipIf(!MAC)("Ctrl-V adds the picture on the clipboard to the message", async () => {
    const m = model([{ text: "A red dot." }]), w = world({}, m);
    w.stub("osascript", `require("fs").writeFileSync(process.argv.at(-1), Buffer.from("${PNG}", "base64"))`); // never the clipboard of the person who runs the tests
    const t = w.tty(["chat"]); open.push(t.kill);
    await t.see("›"); t.type("\x16"); await t.see("▣ picture 1 · 1 × 1 PNG"); await t.see("[picture 1]"); t.type("what is this\r"); await t.see("A red dot.");
    expect(JSON.stringify(m.calls[0].messages.at(-1))).toContain(PNG);
    t.type("/exit\r"); await t.exited;
  }, 60000);
});

describe("editors (Agent Client Protocol)", () => {
  function editor(w: ReturnType<typeof world>) {
    const p = w.start(["acp"], { stdin: "pipe" }), got: any[] = []; open.push(() => p.kill());
    (async () => { let buf = ""; const dec = new TextDecoder(); for await (const c of p.stdout as any) { buf += dec.decode(c, { stream: true }); let i; while ((i = buf.indexOf("\n")) >= 0) { got.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } } })();
    let id = 0;
    const send = (m: any) => { (p.stdin as any).write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`); (p.stdin as any).flush(); };
    return { got, send, p, ask: async (method: string, params: any) => { const n = ++id; send({ id: n, method, params }); return (await until(() => got.find((m) => m.id === n && !m.method), 30_000)) as any; }, updates: (k: string) => got.filter((m) => m.params?.update?.sessionUpdate === k).map((m) => m.params.update) };
  }
  test("a session: text, tool calls, a permission, cancel, and loading it again", async () => {
    const m = model([write("a.txt", "new\n"), { text: "Wrote it.", wait: 50 }, { text: "late", wait: 20_000 }]), w = world({ "a.txt": "old\n" }, m, { approval: "ask" });
    const e = editor(w);
    expect((await e.ask("initialize", { protocolVersion: 1 })).result).toMatchObject({ protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } });
    const { sessionId } = (await e.ask("session/new", { cwd: w.root, mcpServers: [] })).result;
    const answer = e.ask("session/prompt", { sessionId, prompt: [{ type: "text", text: "write a.txt" }, { type: "resource", resource: { uri: "file:///n.md", text: "NOTE-FROM-EDITOR" } }] });
    const q = await until(() => e.got.find((x) => x.method === "session/request_permission"));
    expect(w.read("a.txt")).toBe("old\n");
    e.send({ id: q.id, result: { outcome: { outcome: "selected", optionId: "allow" } } });
    expect((await answer).result).toEqual({ stopReason: "end_turn" });
    expect(w.read("a.txt")).toBe("new\n");
    expect(said(m.calls[0])).toContain("NOTE-FROM-EDITOR");
    expect(e.updates("tool_call")[0]).toMatchObject({ kind: "edit", status: "in_progress" });
    expect(e.updates("tool_call_update")[0].status).toBe("completed");
    expect(e.updates("agent_message_chunk").map((u) => u.content.text).join("")).toBe("Wrote it.");
    const slow = e.ask("session/prompt", { sessionId, prompt: [{ type: "text", text: "more" }] });
    await until(() => m.calls.length === 3); e.send({ method: "session/cancel", params: { sessionId } });
    expect((await slow).result.stopReason).toBe("cancelled");
    expect((await e.ask("nonsense", {})).error.code).toBe(-32601);
    (e.p.stdin as any).end(); expect(await e.p.exited).toBe(0);
    const again = editor(w);
    await again.ask("initialize", { protocolVersion: 1 }); await again.ask("session/load", { sessionId, cwd: w.root, mcpServers: [] });
    expect(again.updates("agent_message_chunk").map((u) => u.content.text).join("")).toContain("Wrote it.");
  }, 90000);
});

describe("dashboard server", () => {
  async function serve(w: ReturnType<typeof world>) {
    const port = 20_000 + Math.floor(Math.random() * 30_000), p = w.start(["serve", "--port", String(port), "--no-open", "--no-workers"]); open.push(() => p.kill());
    let out = ""; (async () => { const d = new TextDecoder(); for await (const c of p.stdout as any) out += d.decode(c, { stream: true }); })();
    const token = (await until(() => out.match(/token=(\w+)/), 30_000))[1], base = `http://127.0.0.1:${port}`, headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const api = async (path: string, body?: any, method = body === undefined ? "GET" : "POST") => { const r = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }); return { status: r.status, data: (await r.json()) as any }; };
    const chat = async (threadId: string, content: any, more: any = {}) => {
      const r = await fetch(`${base}/agui`, { method: "POST", headers, body: JSON.stringify({ threadId, runId: "r", messages: [{ id: "1", role: "user", content }], tools: [], context: [], state: {}, forwardedProps: { stream: true, saved: true, ...more } }) });
      return (await r.text()).split("\n\n").filter((l) => l.startsWith("data: ")).map((l) => JSON.parse(l.slice(6)));
    };
    return { api, chat, base, headers };
  }
  test("chat with pictures, a word in between, stop, saved chats, undo, files", async () => {
    const m = model([write("a.txt", "new\n"), { text: "Changed." }, { tools: [{ name: "list_files", args: {} }], wait: 1200 }, { text: "With tabs." }, { text: "never", wait: 20_000 }]), w = world({ "a.txt": "old\n", "src/deep/name.ts": "1" }, m);
    const s = await serve(w);
    const one = await s.chat("ui-1", [{ type: "text", text: "change it" }, { type: "binary", mimeType: "image/png", data: PNG }]);
    expect(JSON.stringify(m.calls[0].messages.at(-1))).toContain(PNG);
    const [kept] = one.find((e) => e.name === "pictures").value, pic = await fetch(`${s.base}/api/pictures/${kept}`, { headers: s.headers });
    expect(Buffer.from(await pic.arrayBuffer()).toString("base64")).toBe(PNG);
    expect((await fetch(`${s.base}/api/pictures/${kept}`)).status).toBe(401);
    expect((await fetch(`${s.base}/api/pictures/..%2fbrain.db`, { headers: s.headers })).status).toBe(404);
    const cp = one.find((e) => e.name === "checkpoint").value.id;
    expect((await s.api(`/api/checkpoints/${cp}/undo`, {})).data.files).toEqual(["a.txt"]);
    expect(w.read("a.txt")).toBe("old\n");
    const two = s.chat("ui-1", "go on"); await until(() => m.calls.length === 3);
    expect((await s.api("/api/chat/steer", { threadId: "ui-1", text: "use tabs" })).data.ok).toBe(true);
    expect((await two).some((e) => e.name === "steered")).toBe(true);
    expect(said(m.calls[3])).toContain("use tabs");
    expect(said(m.calls[3])).toContain("Changed."); // the server kept the conversation
    const three = s.chat("ui-1", "slow"); await until(() => m.calls.length === 5);
    const began = Date.now(); expect((await s.api("/api/chat/stop", { threadId: "ui-1" })).data.ok).toBe(true); await three;
    expect(Date.now() - began).toBeLessThan(5000);
    expect((await s.api("/api/chats")).data[0]).toMatchObject({ thread: "ui-1", runs: 3 });
    expect((await s.api("/api/chats/ui-1")).data.messages.map((x: any) => x.content)).toContain("Changed.");
    expect((await s.api("/api/chats/ui-1")).data.messages[0].pictures).toEqual([kept]);
    expect((await s.api("/api/files?q=name")).data).toEqual(["src/deep/name.ts"]);
    expect((await s.chat("ui-2", [{ type: "binary", mimeType: "image/png", data: "bm90IGEgcGljdHVyZQ==" }])).length).toBe(0);
    expect((await fetch(`${s.base}/api/chat/stop`, { method: "POST", body: "{}" })).status).toBe(401);
  }, 90000);
  test("specs and loops run in the background and can be stopped", async () => {
    const m = model([{ text: "# Hi\n\n## Requirements\n- R1: a\n  - check: b\n" }]), w = world({ "check.ts": "process.exit(1)" }, m), s = await serve(w);
    expect((await s.api("/api/specs", { idea: "say hi" })).data.name).toBe("say-hi");
    const spec = await until(async () => { const l = (await s.api("/api/specs")).data; return l[0]?.busy === null && l[0]; });
    expect(spec).toMatchObject({ state: "draft", problems: [] });
    expect((await s.api("/api/specs/say-hi/build", {})).status).toBe(400);
    expect((await s.api("/api/specs/say-hi/approve", {})).data.state).toBe("approved");
    expect((await s.api("/api/specs/say-hi", { text: `${spec.text}\nmore\n` }, "PUT")).data.state).toBe("changed");
    m.steps.splice(0, 9, { text: "slow", wait: 20_000 });
    const { id } = (await s.api("/api/loops", { goal: "g", until: "bun check.ts" })).data;
    await until(() => m.calls.length >= 2);
    expect((await s.api("/api/loops")).data[0]).toMatchObject({ id, status: "running", mine: true });
    await s.api(`/api/loops/${id}/stop`, {});
    expect((await until(async () => { const l = (await s.api("/api/loops")).data[0]; return l.status !== "running" && l; })).note).toContain("stopped");
    expect((await s.api("/api/spend")).data.rows[0].model).toBe("fake/one");
  }, 90000);
});
