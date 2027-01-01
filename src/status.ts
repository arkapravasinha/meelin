/** Everything at a glance, for the terminal: what needs the user first, then what is going on. The dashboard's Overview shows the same. */
import { listApprovals } from "./approvals";
import type { Ctx } from "./config";
import { kvGet, openDb } from "./db";
import { listJobs } from "./jobs";
import { listLoops } from "./loop";
import { money } from "./prices";
import { reviewList } from "./review";
import { listSpecs } from "./spec";
import { spentToday } from "./spend";
import { STATUSES, listTasks } from "./tasks";
import { listPanels } from "./ui";
import { listTrees, whereabouts } from "./worktree";

export interface Status { needsYou: { what: string; how: string }[]; now: [string, string][]; insights: { title: string; text: string }[] }

export function status(ctx: Ctx): Status {
  const db = openDb(ctx), one = (sql: string) => Object.values(db.query(sql).get() as any)[0] as number;
  const tasks = listTasks(ctx), specs = listSpecs(ctx), loops = listLoops(ctx).filter((l) => l.status === "running"), jobs = listJobs(ctx).filter((j) => j.status === "active");
  const where = whereabouts(ctx.root), trees = where ? listTrees(ctx) : [], here = trees.find((t) => t.here);
  const count = (s: string) => tasks.filter((t) => t.status === s).length, perDay = ctx.config.spend.perDay;
  const notes = reviewList(ctx).length;
  return {
    needsYou: [
      ...listApprovals(ctx, "pending").map((a) => ({ what: `${a.tool} waits for your yes: ${a.args.replace(/\s+/g, " ").slice(0, 80)}`, how: `/approve ${a.id} or /deny ${a.id}` })),
      ...tasks.filter((t) => t.status === "review").map((t) => ({ what: `Card #${t.id} is ready for your review: ${t.title}`, how: `/tasks show ${t.id}` })),
      ...specs.filter((s) => s.state === "draft" || s.state === "changed").map((s) => ({ what: `Spec "${s.title}" waits for your approval`, how: `/spec approve ${s.name}` })),
      ...specs.filter((s) => s.state === "failing").map((s) => ({ what: `Spec "${s.title}" has requirements that are not met`, how: `/spec build ${s.name}` })),
      ...(notes ? [{ what: `${notes} note${notes > 1 ? "s" : ""} to review: new rules, notes that disagree, or code that changed`, how: "/memory review" }] : []),
      ...listPanels(ctx, false).filter((p: any) => p.status === "pending").map((p) => ({ what: `An agent made a panel: ${p.title}`, how: "/dashboard" })),
    ],
    now: [
      ...(where ? [["Git", `${where}${here?.changed ? ` · ${here.changed} changed file${here.changed > 1 ? "s" : ""}` : ""}${trees.length > 1 ? ` · ${trees.length} worktrees` : ""}`] as [string, string]] : []),
      ["Board", STATUSES.filter(count).map((s) => `${count(s)} ${s.replace("_", " ")}`).join(" · ") || "empty"],
      ["Loops", loops.map((l) => `#${l.id} ${l.goal.replace(/\s+/g, " ").slice(0, 50)}`).join(" · ") || "none running"],
      ["Specs", specs.map((s) => `${s.name} (${s.state})`).join(" · ") || "none"],
      ["Jobs", jobs.map((j) => j.name).join(" · ") || "none"],
      ["Agents", `${one("SELECT count(*) FROM sessions WHERE status='running' AND started_at>unixepoch()-7200")} working · ${one("SELECT count(*) FROM sessions WHERE started_at>unixepoch()-604800")} sessions in 7 days`],
      ["Memory", `${one("SELECT count(*) FROM memories")} things learned`],
      ["Today", `${money(spentToday(ctx))} spent${perDay != null ? ` of ${money(perDay)}` : ""}`],
    ],
    insights: (db.query("SELECT data FROM events WHERE type='insight' AND id>? ORDER BY id DESC LIMIT 3").all(Number(kvGet(db, "insights.cleared") ?? 0)) as any[]).map((r) => { const d = JSON.parse(r.data); return { title: String(d.title ?? ""), text: String(d.body ?? "") }; }),
  };
}
