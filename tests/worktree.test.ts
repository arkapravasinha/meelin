/** Branches, worktrees and the view of what changed. */
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { makeCtx } from "./helpers";
import { fakeModel, world } from "./world";
import { changes, partOf, showPatch } from "../src/changes";
import { decide, personOnly } from "../src/approvals";
import { BUILTIN } from "../src/tools";
import { addTree, listTrees, removeTree, whereabouts } from "../src/worktree";

const git = (cwd: string, ...a: string[]) => { const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); };
const tool = (n: string) => BUILTIN.find((t) => t.spec.name === n)!;

test("a worktree is made next to the project, listed, compared and removed; the branch stays", async () => {
  const ctx = makeCtx({ "a.txt": "one\n" });
  const t = addTree(ctx, "fix/login");
  try {
    expect(basename(t.path)).toBe(`${basename(ctx.root)}-fix-login`);
    expect(whereabouts(t.path)).toBe(`branch fix/login · worktree of ${basename(ctx.root)}`);
    expect(listTrees(ctx).map((x) => [x.branch === "fix/login", x.main, x.here])).toEqual([[false, true, true], [true, false, false]]);
    writeFileSync(join(t.path, "a.txt"), "two\n"); git(t.path, "commit", "-qam", "two"); writeFileSync(join(t.path, "new file.txt"), "n\n");
    writeFileSync(join(t.path, ".env"), "TOKEN=abc\n");
    const d = await changes(ctx, { since: "branch", tree: "fix/login" });
    expect(d.files).toContainEqual({ path: "a.txt", state: "changed", add: 1, del: 1 });
    expect(d.files).toContainEqual({ path: "new file.txt", state: "new", add: 1, del: 0 });
    expect((await changes(ctx, { tree: "fix/login" })).files.map((f) => f.path)).not.toContain("a.txt"); // that one is committed
    const env = { ctx, cwd: ctx.root } as any, seen = await tool("worktrees").run({ op: "diff", branch: "fix/login" }, env);
    expect(seen).toContain("+two"); expect(seen).not.toContain("TOKEN");
    expect(await tool("worktrees").run({ op: "list" }, env)).toContain("fix/login");
    expect(() => removeTree(ctx, "fix/login")).toThrow(/2 changed files are not committed/);
    rmSync(join(t.path, "new file.txt")); rmSync(join(t.path, ".env"));
    expect(() => removeTree(ctx, listTrees(ctx)[0].branch)).toThrow(/project itself/);
    mkdirSync(join(t.path, ".meelin")); writeFileSync(join(t.path, ".meelin/note"), "x"); // Meelin's own folder, not ignored here
    expect(listTrees(ctx).find((x) => x.branch === "fix/login")!.changed).toBe(0);
    expect(() => removeTree(ctx, "fix/login")).toThrow(/--force/);
    removeTree(ctx, "fix/login", true);
    expect(existsSync(t.path)).toBe(false);
    expect(git(ctx.root, "branch", "--list", "fix/login")).toContain("fix/login");
    for (const bad of ["", "--force", "a b", "../x"]) expect(() => addTree(ctx, bad)).toThrow(/no good branch name/);
  } finally { rmSync(t.path, { recursive: true, force: true }); }
}, 30_000);

test("agents may look at worktrees, but making or removing one needs a yes", () => {
  const ctx = makeCtx(); ctx.config.approval = "auto";
  expect(decide(ctx, tool("worktrees"), { op: "list" }).decision).toBe("allow");
  expect(decide(ctx, tool("worktree_change"), { op: "create", branch: "x" }).decision).toBe("ask");
  ctx.config.approval = "readonly";
  expect(decide(ctx, tool("worktree_change"), { op: "create", branch: "x" }).decision).toBe("deny");
  expect(personOnly("worktree", ["rm"])).toBe(true);
  expect(personOnly("worktree", ["ls"])).toBe(false);
});

test("changes: new, changed, deleted, not text, and names with spaces or other letters", async () => {
  const ctx = makeCtx({ "a.txt": "1\n2\n", "gone.txt": "x\n", ".gitignore": "secret.txt\n" });
  git(ctx.root, "add", "-A"); git(ctx.root, "commit", "-qm", "all", "--allow-empty");
  const index = git(ctx.root, "ls-files", "--stage");
  writeFileSync(join(ctx.root, "a.txt"), "1\n3\n4\n"); rmSync(join(ctx.root, "gone.txt")); writeFileSync(join(ctx.root, "secret.txt"), "s");
  mkdirSync(join(ctx.root, "ü")); writeFileSync(join(ctx.root, "ü/ä b.txt"), "x\n"); writeFileSync(join(ctx.root, "p.bin"), Buffer.from([0, 1, 2, 0]));
  const d = await changes(ctx);
  expect(Object.fromEntries(d.files.map((f) => [f.path, [f.state, f.add, f.del]]))).toEqual({ "a.txt": ["changed", 2, 1], "gone.txt": ["deleted", 0, 1], "ü/ä b.txt": ["new", 1, 0], "p.bin": ["new", null, null] });
  expect(partOf(d.patch, "a.txt")).toContain("+4");
  expect(partOf(d.patch, "ü/ä b.txt")).toContain("+x");
  expect(git(ctx.root, "ls-files", "--stage")).toBe(index); // looking stages nothing
  await expect(changes(makeCtx({ "a.txt": "x" }, false))).rejects.toThrow(/git repository/);
});

test("the diff on screen has line numbers, and a file cannot steer the terminal", () => {
  const c = { b: String, d: String, g: String, r: String, cy: String };
  const p = "diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -9,3 +9,3 @@ function f() {\n same\n--- old\n+\x1b]0;evil\x07new\n last\n";
  const lines = showPatch(p, c, { width: 20 }).split("\n").slice(1);
  expect(lines).toEqual(["x.ts ───────────────", "     ⋯ function f() {", "    9   same", "   10 - -- old", "   10 + ]0;evilnew", "   11   last"]);
  expect(showPatch(p, c, { most: 3 })).toContain("4 more lines");
});

test("the real program: files changed after a message, diff, branch and worktrees", async () => {
  const m = fakeModel([{ tools: [{ name: "write_file", args: { path: "b.txt", content: "hello\n" } }] }, { text: "Wrote it." }]), w = world({ "a.txt": "1\n" }, m);
  git(w.root, "checkout", "-qb", "topic");
  const r = await w.run(["run", "write b.txt"]);
  expect(r.all).toContain("b.txt");
  expect(readFileSync(join(w.root, "b.txt"), "utf8")).toBe("hello\n");
  const d = (await w.run(["diff", "b.txt"])).out;
  expect(d).toContain("Not committed on topic"); expect(d).toMatch(/new\s+b\.txt\s+\+1/); expect(d).toContain("1 + hello");
  expect((await w.run(["diff", "last", "--stat"])).out).toContain('Changed by "write b.txt"');
  expect((await w.run(["status"])).out).toMatch(/Git\s+branch topic/);
  const made = await w.run(["worktree", "new", "side"]);
  const path = `${w.root}-side`;
  try {
    expect(made.code).toBe(0);
    const list = JSON.parse((await w.run(["worktree", "ls", "--json"])).out);
    expect(list.map((t: any) => t.branch)).toEqual(["topic", "side"]);
    expect((await w.run(["worktree", "rm", "side"])).out).toContain("branch side is still there");
    expect(existsSync(path)).toBe(false);
  } finally { rmSync(path, { recursive: true, force: true }); m.stop(); }
}, 60_000);
