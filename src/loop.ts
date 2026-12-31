/**
 * Loops: the same goal again and again, each round with a clear head, until a check passes. The check is a command, or a
 * reviewer who reads the work. What earlier rounds did is handed on in a few lines, so the context stays small. A loop
 * ends when the check passes, after the last round, at the budget, when two rounds in a row change nothing, or when
 * the same error comes back three times although files change.
 */
import { runAgent, type AgUiEvent, type RunOpts } from "./agent";
import type { Ctx } from "./config";
import { emit, openDb } from "./db";
import { money } from "./prices";
import { runVerify } from "./verify";

export interface LoopOpts extends Pick<RunOpts, "ask" | "signal" | "onEvent" | "stream" | "role"> { goal: string; until?: string; max?: number; budget?: number }
export interface Round { n: number; ok: boolean; summary: string; files: string[]; check: string; cost: number | null; sessionId: number }
export interface LoopRow { id: number; goal: string; until_cmd: string | null; max_rounds: number; pid: number | null; status: string; note: string | null; rounds: string; cost: number; started_at: number; ended_at: number | null }

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };
export const listLoops = (ctx: Ctx, limit = 30) => (openDb(ctx).query("SELECT * FROM loops ORDER BY id DESC LIMIT ?").all(limit) as LoopRow[])
  .map((l) => (l.status === "running" && !(l.pid && alive(l.pid)) ? { ...l, status: "stopped", note: "Meelin was closed while it worked" } : l));
const TESTS = /(^|\/)(tests?|spec|__tests__)\/|(\.|_)(test|spec)\.\w+$/i;

/** VERDICT line of a reviewer. Anything unclear is a no. */
export const approved = (text: string) => /^\W*VERDICT:\W*APPROVE\b/im.test(text) && !/^\W*VERDICT:\W*CHANGES\b/im.test(text);

export async function runLoop(ctx: Ctx, o: LoopOpts): Promise<{ id: number; status: "done" | "stopped"; note: string; rounds: Round[]; cost: number }> {
  if (!o.goal.trim()) throw new Error("a loop needs a goal");
  const db = openDb(ctx), max = Math.min(100, Math.max(1, o.max ?? 10)), rounds: Round[] = [];
  const id = (db.query("INSERT INTO loops(goal, until_cmd, max_rounds, pid) VALUES (?,?,?,?) RETURNING id").get(o.goal, o.until ?? null, max, process.pid) as any).id as number;
  const send = (name: string, value: any) => { const e: AgUiEvent = { type: "CUSTOM", name, value: { id, ...value } }; o.onEvent?.(e); emit(db, name.replace("_", "."), e.value); };
  let cost = 0, unknown = false;
  const end = (status: "done" | "stopped", note: string) => {
    db.query("UPDATE loops SET status=?, note=?, rounds=?, cost=?, ended_at=unixepoch() WHERE id=?").run(status, note, JSON.stringify(rounds), cost, id);
    send("loop_ended", { status, note, rounds: rounds.length, cost: unknown ? null : cost });
    return { id, status, note, rounds, cost };
  };
  const run = async (opts: Pick<RunOpts, "prompt" | "role" | "checkedByCaller">) => {
    const r = await runAgent(ctx, { ...opts, ask: o.ask, signal: o.signal, onEvent: o.onEvent, stream: o.stream });
    if (r.usage?.cost == null) unknown = true; else cost += r.usage.cost;
    return r;
  };
  const check = async (last?: Round): Promise<{ ok: boolean; out: string; key?: string }> => {
    if (o.until) { const v = await runVerify(o.until, ctx.root, o.signal, ctx); return { ok: v.ok, out: `\`${o.until}\` ended with exit ${v.code}\n${v.tail}`, key: v.key }; }
    const r = await run({ role: "reviewer", prompt: `Is this goal fully reached in the workspace as it is now? Look at the files and run the checks yourself; do not rely on what is claimed. Do not change anything.\n\nGoal:\n${o.goal}\n\nWhat the last round claims:\n${last?.summary ?? "-"}` });
    return { ok: r.status === "ok" && approved(r.text), out: r.text || r.error || "no answer" };
  };

  try {
    let now: Awaited<ReturnType<typeof check>> = o.until ? await check() : { ok: false, out: "" };
    const keys: string[] = []; // what the check said after each round; empty when it says nothing
    if (now.ok) return end("done", `\`${o.until}\` passes already: nothing to do`);
    for (let n = 1; n <= max; n++) {
      if (o.signal?.aborted) return end("stopped", "stopped by the user");
      if (o.budget != null && cost >= o.budget) return end("stopped", `the budget of ${money(o.budget)} is used up (${money(cost)})`);
      send("loop_round", { n, max, goal: o.goal.slice(0, 200) });
      const past = rounds.slice(-6).map((r) => `- Round ${r.n}: ${r.summary.replace(/\s+/g, " ").slice(0, 500)}${r.files.length ? ` (changed ${r.files.slice(0, 12).join(", ")})` : " (changed nothing)"}`).join("\n");
      const r = await run({ role: o.role ?? "default", checkedByCaller: !!o.until, prompt:
        `${o.goal}\n\n## You work in rounds\nThis is round ${n} of at most ${max}. You start fresh each time; the files hold what earlier rounds did.${o.until ? ` The work is done when \`${o.until}\` passes. Reach that by solving the problem, never by weakening the check or its tests.` : " A reviewer decides when it is done."} Do the most useful next step completely, then say in two or three sentences what you did, what you learned, and what is left.` +
        `${past ? `\n\n## Earlier rounds\n${past}` : ""}${now.out ? `\n\n## The check says now\n${now.out.slice(-4000)}` : ""}` });
      if (o.signal?.aborted) return end("stopped", "stopped by the user");
      const round: Round = { n, ok: false, summary: r.status === "ok" ? r.text : `did not finish: ${r.error}${r.text ? `. ${r.text.slice(0, 400)}` : ""}`, files: r.files ?? [], check: "", cost: r.usage?.cost ?? null, sessionId: r.sessionId };
      if (/spending limit/.test(r.error ?? "")) { rounds.push(round); return end("stopped", r.error!); }
      now = await check(round);
      round.ok = now.ok; round.check = now.out.slice(-1500);
      rounds.push(round);
      db.query("UPDATE loops SET rounds=?, cost=? WHERE id=?").run(JSON.stringify(rounds), cost, id);
      send("loop_checked", { n, ok: now.ok, check: round.check.slice(-600) });
      if (now.ok) {
        const tests = [...new Set(rounds.flatMap((x) => x.files).filter((f) => TESTS.test(f)))];
        return end("done", `reached in ${n} round${n > 1 ? "s" : ""}${tests.length ? `. Tests were changed on the way, have a look: ${tests.join(", ")}` : ""}`);
      }
      keys.push(now.key ?? "");
      const two = rounds.slice(-2), three = keys.slice(-3);
      if (two.length === 2 && two.every((x) => !x.files.length) && two[0].check === two[1].check) return end("stopped", "two rounds in a row changed nothing");
      if (three.length === 3 && three[0] && three.every((k) => k === three[0])) return end("stopped", "three rounds in a row ended with the same error, so more rounds would not help. Look at it, then start again with a hint in the goal");
    }
    return end("stopped", `not reached after ${max} rounds`);
  } catch (e: any) { return end("stopped", String(e?.message ?? e)); }
}
