/** Memories say where they come from, and one about code that this checkout does not have is not passed off as true. */
import { describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeCtx } from "./helpers";
import { fakeModel, said, world } from "./world";
import { formatMemories, getMemory, recall, remember, silentMemories, switchMemory, updateMemory } from "../src/brain";
import { openDb } from "../src/db";
import { headOf } from "../src/place";

const git = (cwd: string, ...a: string[]) => { const r = Bun.spawnSync(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...a], { cwd }); if (r.exitCode) throw new Error(r.stderr.toString()); return r.stdout.toString().trim(); };
/** main has src/pay.ts with charge(); the branch adds refund() to it, and src/ledger.ts. */
function branches(root: string) {
  const main = git(root, "rev-parse", "--abbrev-ref", "HEAD");
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/pay.ts"), "export function charge() {}\n"); git(root, "add", "-A"); git(root, "commit", "-qm", "pay");
  git(root, "checkout", "-qb", "ledger");
  writeFileSync(join(root, "src/pay.ts"), "export function charge() {}\nexport function refund() {}\n"); writeFileSync(join(root, "src/ledger.ts"), "export const openLedger = 1;\n");
  git(root, "add", "-A"); git(root, "commit", "-qm", "ledger");
  return main;
}

describe("a branch switch", () => {
  test("a note about a file or function of the other branch is marked, goes last, and is trusted again after the merge", () => {
    const ctx = makeCtx(), main = branches(ctx.root);
    const file = remember(ctx, { kind: "lesson", text: "The payment ledger must be closed after every payment run", files: ["src/ledger.ts"] }).id;
    const fn = remember(ctx, { kind: "pitfall", text: "Payment: `refund()` needs the payment id", files: ["src/pay.ts"] }).id;
    const both = remember(ctx, { kind: "fact", text: "Every payment goes through charge()", files: ["src/pay.ts"] }).id;
    const get = () => recall(ctx, "payment ledger refund");
    expect(getMemory(ctx, fn)!.place).toMatchObject({ branch: "ledger", files: { "src/pay.ts": ["refund"] } });
    expect(get().some((m) => m.gone)).toBe(false);
    git(ctx.root, "checkout", "-q", main);
    const away = get(), hits = getMemory(ctx, file)!.hits;
    expect(away[0].id).toBe(both);
    expect(away.find((m) => m.id === file)!.gone).toEqual(["src/ledger.ts"]);
    expect(away.find((m) => m.id === fn)!.gone).toEqual(["refund in src/pay.ts"]);
    expect(formatMemories(away)).toContain("NOT IN THIS CHECKOUT: src/ledger.ts (written on branch ledger)");
    get();
    expect(getMemory(ctx, file)!.hits).toBe(hits); // being shown here does not make it stronger
    git(ctx.root, "merge", "-q", "ledger");
    expect(get().some((m) => m.gone)).toBe(false); // on main now, so the branch name alone would have been wrong
  });

  test("what a session taught belongs to its branch, even when it is written down after the switch", () => {
    const ctx = makeCtx(), main = branches(ctx.root), head = headOf(ctx.root)!;
    const s = (openDb(ctx).query("INSERT INTO sessions(prompt, head) VALUES('x', ?) RETURNING id").get(JSON.stringify(head)) as any).id;
    git(ctx.root, "checkout", "-q", main);
    const id = remember(ctx, { kind: "lesson", text: "Call openLedger before a payment, see src/ledger.ts", origin: `session:${s}` }).id;
    expect(getMemory(ctx, id)!.place).toMatchObject({ ...head, files: { "src/ledger.ts": ["openLedger"] } } as any);
    expect(recall(ctx, "payment ledger")[0].gone).toEqual(["src/ledger.ts"]);
  });

  test("a task's own checkout counts, notes from before are checked by their files, and one renamed name of many only marks", () => {
    const ctx = makeCtx(), main = branches(ctx.root), tree = `${ctx.root}-tree`;
    const old = remember(ctx, { kind: "fact", text: "The ledger file holds payment totals", files: ["src/ledger.ts"] }).id;
    openDb(ctx).query("UPDATE memories SET place=NULL").run();
    git(ctx.root, "worktree", "add", "-q", tree, main);
    expect(recall(ctx, "payment ledger")[0].gone).toBeUndefined();
    expect(recall(ctx, "payment ledger", 8, undefined, { cwd: tree })[0]).toMatchObject({ id: old, gone: ["src/ledger.ts"] });
    rmSync(tree, { recursive: true, force: true });
    writeFileSync(join(ctx.root, "src/many.ts"), "alphaOne betaTwo gammaThree deltaFour");
    const many = remember(ctx, { kind: "fact", text: "Order: alphaOne, betaTwo, gammaThree, deltaFour", files: ["src/many.ts"] }).id;
    writeFileSync(join(ctx.root, "src/many.ts"), "alphaOne betaTwo gammaThree");
    const hits = getMemory(ctx, many)!.hits;
    expect(recall(ctx, "order alphaOne").find((m) => m.id === many)!.gone).toEqual(["deltaFour in src/many.ts"]);
    expect(getMemory(ctx, many)!.hits).toBe(hits + 1); // still mostly right
  });

  test("the commit is a commit, with a branch and without one, and a file in the top folder counts when only the text names it", () => {
    const ctx = makeCtx(), main = git(ctx.root, "rev-parse", "--abbrev-ref", "HEAD");
    git(ctx.root, "checkout", "-qb", "refunds");
    writeFileSync(join(ctx.root, "refund.ts"), "export const refund = 2;\n"); git(ctx.root, "add", "-A"); git(ctx.root, "commit", "-qm", "refund");
    const commit = git(ctx.root, "rev-parse", "--short", "HEAD");
    expect(headOf(ctx.root)).toEqual({ branch: "refunds", commit });
    const id = remember(ctx, { kind: "fact", text: "Refunds live in refund.ts. Not in other.ts, e.g. v1.2" }).id;
    expect(getMemory(ctx, id)!.place).toMatchObject({ branch: "refunds", commit, files: { "refund.ts": [] } });
    git(ctx.root, "checkout", "-q", "--detach");
    expect(headOf(ctx.root)).toEqual({ branch: "", commit });
    git(ctx.root, "checkout", "-q", main);
    expect(recall(ctx, "refunds")[0].gone).toEqual(["refund.ts"]);
    // The branch is gone, the commit is still known: a session's note finds its file there.
    const s = (openDb(ctx).query("INSERT INTO sessions(prompt, head) VALUES('x', ?) RETURNING id").get(JSON.stringify({ branch: "refunds", commit })) as any).id;
    git(ctx.root, "branch", "-qD", "refunds");
    const late = remember(ctx, { kind: "lesson", text: "Round amounts in refund.ts", origin: `session:${s}` }).id;
    expect(getMemory(ctx, late)!.place!.files).toEqual({ "refund.ts": [] });
  });

  test("a note with paths outside the project, or without git, does no harm", () => {
    const ctx = makeCtx({ "a.txt": "x" }, false);
    const id = remember(ctx, { kind: "fact", text: "Look at /etc/hosts and ../secret/x.txt and a.txt", files: ["../x", "/etc/hosts", "a.txt"] }).id;
    expect(getMemory(ctx, id)!.place).toMatchObject({ files: { "a.txt": [] } } as any);
    expect(recall(ctx, "hosts secret look")[0].gone).toBeUndefined();
  });
});

test("a memory that a person switched off stays off, also when an agent notes it again; editing refreshes it", () => {
  const ctx = makeCtx(), id = remember(ctx, { kind: "decision", text: "Always deploy on Friday afternoon" }).id;
  switchMemory(ctx, id, false);
  expect(recall(ctx, "deploy friday", 8, undefined, { rules: true })).toEqual([]);
  expect(remember(ctx, { kind: "decision", text: "Always deploy on Friday afternoon" })).toMatchObject({ id, created: false });
  expect(recall(ctx, "deploy friday")).toEqual([]);
  expect(silentMemories(ctx).get(id)).toBe("off");
  switchMemory(ctx, id, true);
  updateMemory(ctx, id, { text: "Always deploy on Monday" });
  expect(recall(ctx, "deploy monday")[0].text).toBe("Always deploy on Monday");
});

test("the real program: a run says which notes it got and why, and they can be changed", async () => {
  const m = fakeModel([{ text: "Done." }]), w = world({ "README.md": "x\n" }, m);
  const main = branches(w.root);
  await w.run(["memory", "add", "decision", "Payments use the ledger in src/ledger.ts"]);
  await w.run(["memory", "add", "preference", "Answer in short sentences"]);
  git(w.root, "checkout", "-q", main);
  const r = await w.run(["run", "how do payments work?"]);
  expect(r.all).toMatch(/2 notes from memory: .*#1/);
  const system = m.calls[0].messages[0].content;
  expect(system).toContain("a note can be out of date");
  expect(system).toMatch(/preference#2; \d{4}-\d\d-\d\d, from you\] Answer in short/);
  expect(system).toContain("NOT IN THIS CHECKOUT: src/ledger.ts (written on branch ledger)");
  const used = (await w.run(["memory", "used"])).out;
  expect(used).toContain("a preference: always sent");
  expect(used).toContain("! not in this checkout: src/ledger.ts");
  expect((await w.run(["memory", "show", "1"])).out).toMatch(/written on ledger at \w+/);
  await w.run(["memory", "off", "#1"]);
  expect((await w.run(["memory"])).out).toContain("(off)");
  await w.run(["memory", "edit", "2", "Answer in one word"]);
  expect((await w.run(["memory", "show", "x9"])).code).not.toBe(0);
  await w.run(["run", "how do payments work?"]);
  expect(said(m.calls.at(-1)!)).toContain("Answer in one word");
  expect(said(m.calls.at(-1)!)).not.toContain("Payments use the ledger");
  m.stop();
}, 60_000);
