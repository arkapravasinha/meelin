/**
 * Human-in-the-loop permission engine.
 * Rules look like Claude Code permissions:  "bash:git push*", "edit_file:src/**", "forge_tool", "*".
 * Order: deny → readonly ceiling → ask → allow → mode default.  Pending requests block the run until a human decides
 * (dashboard, CLI `meelin approve <id>`, AG-UI client) or the timeout expires (→ denied).
 */
import { posix } from "node:path";
import type { Ctx } from "./config";
import { slashed } from "./platform";
import { openDb, emit } from "./db";
import type { Tool } from "./tools";
import { shellSandboxed } from "./sandbox";

export type Decision = "allow" | "ask" | "deny";

function primaryArg(tool: string, args: any): string {
  if (!args || typeof args !== "object") return "";
  if (tool === "bash" || tool === "process_start") return String(args.command ?? "");
  if ("url" in args) return String(args.url);
  if ("path" in args) return posix.normalize(slashed(String(args.path))); // so "./x" and "a/../x" meet the rule for "x"
  if ("kind" in args) return String(args.kind);
  if ("name" in args) return String(args.name);
  return JSON.stringify(args);
}

function globToRe(glob: string): RegExp {
  const re = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*\*/g, "\u0000").replace(/\*/g, ".*").replace(/\u0000/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${re}$`, "is");
}

export function matches(rule: string, tool: string, args: any): boolean {
  const i = rule.indexOf(":");
  const rt = i < 0 ? rule : rule.slice(0, i);
  if (rt !== "*" && rt !== tool && !(rt.includes("*") && globToRe(rt).test(tool))) return false;
  if (i < 0) return true;
  return globToRe(rule.slice(i + 1)).test(primaryArg(tool, args));
}

/** Non-overridable: agents may never reach the harness's own state (brain, approvals, tokens, config). */
export const HARD_DENY = [
  "bash:*brain.db*", "bash:*.meelin/*", "bash:*.meelin", "bash:*.config/meelin*", "bash:*meelin*approve*", "bash:*/api/approvals*",
  "bash:*MEELIN_AGENT*", "process_start:*MEELIN_AGENT*", "process_start:*meelin*approve*",
  "bash:*meelin*use-global*", "bash:*meelin* keep *global*", "bash:*meelin*config set*",
  "bash:*.meelin\\*", "bash:*AppData*meelin*", "process_start:*AppData*meelin*",
  "process_start:*brain.db*", "process_start:*.meelin*", "process_start:*.config/meelin*",
];

/** CLI commands that change what agents may do or use. Refused when an agent's shell runs them (MEELIN_AGENT, set in scrubbedEnv). */
export function personOnly(cmd: string, pos: string[]): boolean {
  const sub = pos[0];
  if (["approve", "deny", "trust", "use", "init", "setup", "update", "upgrade", "login", "logout", "undo", "redo", "hooks", "acp"].includes(cmd)) return true;
  if (cmd === "forge" || cmd === "skills") return !!sub && !["ls", "list", "show", "diff"].includes(sub);
  if (cmd === "config") return !!sub && sub !== "get";
  if (cmd === "providers") return !!sub && !["ls", "list", "test"].includes(sub);
  if (cmd === "mcp") return !!sub && !["ls", "list", "test", "serve"].includes(sub);
  if (cmd === "memory") return ["share", "promote", "keep", "forget", "edit", "off", "on", "approve", "replace", "both", "until"].includes(sub);
  if (cmd === "brain") return !!sub && !["ls", "list", "search", "show", "status", "new"].includes(sub);
  if (cmd === "agents") return ["accept", "dismiss"].includes(sub);
  if (cmd === "spec") return ["approve", "build", "loop"].includes(sub);
  if (cmd === "loop") return true;
  if (cmd === "worktree") return !!sub && !["ls", "list"].includes(sub);
  if (cmd === "tune") return sub === "reset";
  return false;
}

export function decide(ctx: Ctx, tool: Tool, args: any): { decision: Decision; rule?: string } {
  const name = tool.spec.name;
  const p = ctx.config.permissions;
  for (const r of HARD_DENY) if (matches(r, name, args)) return { decision: "deny", rule: `hard:${r}` };
  const names = name.startsWith("my_") ? [name, name.slice(3)] : [name]; // renamed next to a new built-in: rules for its old name still hold
  for (const r of p.deny) if (names.some((n) => matches(r, n, args))) return { decision: "deny", rule: r };
  if (ctx.config.approval === "readonly" && tool.caps.some(c => c !== "read")) return { decision: "deny", rule: "approval=readonly" };
  for (const r of p.ask) if (names.some((n) => matches(r, n, args))) return { decision: "ask", rule: r };
  // An allow rule was written with the sandbox in mind, so leaving it is always a question.
  if ((name === "bash" || name === "process_start") && args?.outside === true && shellSandboxed(ctx)) return { decision: "ask", rule: "outside the sandbox" };
  for (const r of p.allow) if (matches(r, name, args)) return { decision: "allow", rule: r };
  // Asked about even in auto mode, unless one of your own allow rules covers it. Not in the ask list: settings saved earlier have their own.
  if (name === "pr_create") return { decision: "ask", rule: "opens a pull request" };
  if (name === "worktree_change") return { decision: "ask", rule: "makes or removes a folder next to the project" };
  const readonly = tool.caps.every((c) => c === "read");
  if (readonly) return { decision: "allow" };
  if (ctx.config.approval === "readonly") return { decision: "deny", rule: "approval=readonly" };
  if (ctx.config.approval === "ask") return { decision: "ask", rule: "approval=ask" };
  return { decision: "allow" };
}

export interface ApprovalRow {
  id: number; session_id: number | null; task_id: number | null; tool: string; args: string; reason: string | null;
  status: string; decided_by: string | null; note: string | null; created_at: number; decided_at: number | null;
}

export function requestApproval(ctx: Ctx, r: { sessionId?: number; taskId?: number; tool: string; args: any; reason: string }): number {
  const db = openDb(ctx);
  const row = db
    .query("INSERT INTO approvals(session_id, task_id, tool, args, reason) VALUES (?,?,?,?,?) RETURNING id")
    .get(r.sessionId ?? null, r.taskId ?? null, r.tool, JSON.stringify(r.args ?? {}).slice(0, 20_000), r.reason) as any;
  emit(db, "approval.requested", { id: row.id, tool: r.tool, reason: r.reason, taskId: r.taskId, preview: JSON.stringify(r.args).slice(0, 300) });
  return row.id;
}

export function resolveApproval(ctx: Ctx, id: number, approved: boolean, by = "human", note?: string) {
  const db = openDb(ctx);
  const r = db
    .query("UPDATE approvals SET status=?, decided_by=?, note=?, decided_at=unixepoch() WHERE id=? AND status='pending' RETURNING id")
    .get(approved ? "approved" : "denied", by, note ?? null, id);
  if (!r) throw new Error(`Approval #${id} not pending`);
  emit(db, "approval.resolved", { id, approved, by });
}

/** Cross-process wait: polls the DB so a CLI in another terminal can approve. */
export async function waitForDecision(ctx: Ctx, id: number, timeoutMs: number): Promise<{ approved: boolean; note?: string }> {
  const db = openDb(ctx);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = db.query("SELECT status, note FROM approvals WHERE id=?").get(id) as any;
    if (r?.status === "approved") return { approved: true, note: r.note };
    if (r?.status === "denied") return { approved: false, note: r.note };
    await Bun.sleep(700);
  }
  db.query("UPDATE approvals SET status='expired', decided_at=unixepoch() WHERE id=? AND status='pending'").run(id);
  emit(db, "approval.expired", { id });
  return { approved: false, note: "timed out waiting for a human" };
}

export function listApprovals(ctx: Ctx, status?: string): ApprovalRow[] {
  const db = openDb(ctx);
  return (status
    ? db.query("SELECT * FROM approvals WHERE status=? ORDER BY id DESC LIMIT 200").all(status)
    : db.query("SELECT * FROM approvals ORDER BY id DESC LIMIT 200").all()) as ApprovalRow[];
}
