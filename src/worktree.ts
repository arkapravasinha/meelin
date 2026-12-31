/** Git branches and worktrees: which checkout this is, which others exist, and making or removing one. */
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import type { Ctx } from "./config";
import { listTasks } from "./tasks";
import { git, headOf } from "./place";

export interface Tree { path: string; branch: string; commit: string; /** The original folder, which the others belong to. */ main: boolean; here: boolean; changed: number; /** The card an agent works on there. */ task?: number }
// The native one: on Windows it also turns short folder names (RUNNER~1) into the long ones that git prints.
const real = (p: string) => { try { return realpathSync.native(p); } catch { return resolve(p); } };

export function listTrees(ctx: Ctx): Tree[] {
  const out = git(ctx.root, "worktree", "list", "--porcelain");
  if (out === null) return [];
  const tasks = listTasks(ctx).filter((t) => t.worktree), here = real(ctx.root);
  return out.trim().split(/\r?\n\r?\n/).flatMap((block, i) => {
    const get = (k: string) => block.match(new RegExp(`^${k} (.*)$`, "m"))?.[1]?.trim() ?? "", path = get("worktree");
    if (!path || /^bare$/m.test(block) || !existsSync(path)) return [];
    const task = tasks.find((t) => real(t.worktree!) === real(path))?.id;
    return [{ path, branch: get("branch").replace("refs/heads/", ""), commit: get("HEAD").slice(0, 7), main: i === 0, here: real(path) === here, changed: (git(path, "status", "--porcelain", "--", ".", ":(exclude).meelin") ?? "").split("\n").filter(Boolean).length, ...(task ? { task } : {}) }];
  });
}

/** "branch pay-fix · worktree of shop", for the top of the chat. Null outside git. */
export function whereabouts(root: string): string | null {
  const h = headOf(root);
  if (!h) return null;
  const main = mainOf(root);
  return `${h.branch ? `branch ${h.branch}` : `no branch, at ${h.commit}`}${main && main !== real(root) ? ` · worktree of ${basename(main)}` : ""}`;
}
/** The folder that holds the repository. The same for all of its worktrees. */
export function mainOf(root: string): string | null {
  const dir = git(root, "rev-parse", "--git-common-dir")?.trim();
  return dir ? real(dirname(resolve(root, dir))) : null;
}

/** A second checkout next to the project, on its own branch, so that two pieces of work do not get in each other's way. */
export function addTree(ctx: Ctx, branch: string): Tree {
  if (!branch || branch.startsWith("-") || git(ctx.root, "check-ref-format", "--branch", branch) === null) throw new Error(`"${branch ?? ""}" is no good branch name. Use: meelin worktree new <branch>`);
  const main = mainOf(ctx.root);
  if (!main || !headOf(ctx.root)) throw new Error("this needs a git repository with at least one commit");
  const path = join(dirname(main), `${basename(main)}-${branch.replace(/[^\w.-]+/g, "-")}`);
  if (existsSync(path)) throw new Error(`${path} already exists`);
  const known = git(ctx.root, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`) !== null;
  run(ctx.root, "worktree", "add", ...(known ? [path, branch] : ["-b", branch, path, "HEAD"]));
  return listTrees(ctx).find((t) => real(t.path) === real(path))!;
}

/** Remove one again. The branch and its commits stay. Work that exists nowhere else is not thrown away. */
export function removeTree(ctx: Ctx, which: string, force = false): Tree {
  const t = listTrees(ctx).find((t) => t.branch === which || basename(t.path) === which || real(t.path) === real(which));
  if (!t) throw new Error(`no worktree "${which ?? ""}". Use: meelin worktree rm <branch>`);
  if (t.main) throw new Error("that is the project itself, not a worktree of it");
  if (t.here) throw new Error("you are in it. Go to another folder first");
  if (t.task) throw new Error(`card #${t.task} works there. It goes away when the card is merged`);
  if (t.changed) throw new Error(`${t.changed} changed file${t.changed > 1 ? "s are" : " is"} not committed in ${t.path}. Commit or discard first`);
  const notes = notesIn(t.path);
  if (notes && !force) throw new Error(`Meelin has ${notes} memories of its own in ${t.path}, and they would be deleted. Keep them by leaving it, or add --force`);
  run(ctx.root, "worktree", "remove", ...(force ? ["--force"] : []), t.path); // forced or not, changed files were ruled out above
  return t;
}
function notesIn(path: string): number {
  const file = join(path, ".meelin", "brain.db");
  if (!existsSync(file)) return 0;
  try { const db = new Database(file, { readonly: true }); try { return (db.query("SELECT count(*) n FROM memories").get() as any).n; } finally { db.close(); } } catch { return 1; } // cannot tell: ask
}
function run(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  if (r.exitCode !== 0) throw new Error(r.stderr.toString().trim() || `git ${args[0]} failed`);
}
