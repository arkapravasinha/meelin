/**
 * Loops: the same goal again and again, each round with a clear head, until it is done. A command says when, or a
 * condition in plain words that a reviewer judges by looking at the work, or both: then the command has to pass first. What earlier rounds did is handed on in a few lines, so the context stays small. A loop
 * ends when the check passes, after the last round, at the budget, when two rounds in a row change nothing, or when
 * the same error comes back three times although files change.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { runAgent, type AgUiEvent, type RunOpts } from "./agent";
import type { Ctx } from "./config";
import { emit, openDb } from "./db";
import { money } from "./prices";
import { runVerify } from "./verify";

export interface LoopOpts extends Pick<RunOpts, "ask" | "signal" | "onEvent" | "stream" | "role"> { goal: string; /** A command, or a condition in plain words. */ until?: string; /** Always plain words. Together with a command, both have to hold. */ condition?: string; max?: number; budget?: number }
export interface Round { n: number; ok: boolean; summary: string; files: string[]; check: string; cost: number | null; sessionId: number }
export interface LoopRow { id: number; goal: string; until_cmd: string | null; until_words: string | null; max_rounds: number; pid: number | null; status: string; note: string | null; rounds: string; cost: number; started_at: number; ended_at: number | null }

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === "EPERM"; } };
export const listLoops = (ctx: Ctx, limit = 30) => (openDb(ctx).query("SELECT * FROM loops ORDER BY id DESC LIMIT ?").all(limit) as LoopRow[])
  .map((l) => (l.status === "running" && !(l.pid && alive(l.pid)) ? { ...l, status: "stopped", note: "Meelin was closed while it worked" } : l));
const TESTS = /(^|\/)(tests?|spec|__tests__)\/|(\.|_)(test|spec)\.\w+$/i;

const SHELL_WORDS = new Set(["test", "[", "[[", "!", "(", "{", "true", "false", "exit", "cd", "if", "for", "while", "grep", "diff", "cmp", "ls", "cat", "sh", "bash"]);
const SENTENCE = /\b(the|an?|is|are|has|have|every|no|not|sure|that|there|which|can|must|should|exists?|explains?|works?)\b/i;
const LOOSE = /\b(all|each|when|without|and|or|of|to|in|with)\b/i; // also found in commands: "bun run test all"
/**
 * Is it a command, or a condition in plain words? Some commands start like a sentence ("make sure the docs are right",
 * "test that every link works"), and a sentence must never reach the shell. When it is neither, the person has to say.
 */
export function doneWhen(o: Pick<LoopOpts, "until" | "condition">, root: string): { cmd?: string; words?: string } {
  const text = o.until?.trim() ?? "", also = o.condition?.trim() || undefined;
  if (!text) return { words: also };
  const parts = text.split(/\s+/), first = parts.find((p) => !/^\w+=/.test(p)) ?? "";
  const shell = /[|&;<>$`*=]|(^|\s)-{1,2}\w|["']\S*["']$/.test(text), runs = SHELL_WORDS.has(first) || !!Bun.which(first) || (/[\\/]/.test(first) && existsSync(join(root, first)));
  const sentence = !shell && (SENTENCE.test(text) || (!runs && LOOSE.test(text))) && parts.length >= (runs ? 4 : 3);
  if (!sentence && !runs) throw new Error(`"${first}" is not a command on this computer. If "${text}" is a condition in your own words, use --condition "${text}"`);
  return sentence ? { words: [text, also].filter(Boolean).join("\nAnd: ") } : { cmd: text, words: also };
}
/** Says in one line when a loop is done. */
export const doneText = (l: { until_cmd?: string | null; until_words?: string | null }) =>
  [l.until_cmd && `\`${l.until_cmd}\` passes`, l.until_words && `a reviewer agrees that: ${l.until_words.replace(/\s+/g, " ")}`].filter(Boolean).join(", and ") || "a reviewer agrees that the goal is reached";

const short = (review: string) => review.replace(/^\W*(VERDICT|PROGRESS):.*$/gim, "").replace(/\s+/g, " ").trim().slice(0, 300) || "it did not say more";
interface Check { ok: boolean; out: string; /** What the command said, without times and the like. */ key?: string; /** It failed without a word. */ silent?: boolean; /** A reviewer saw no progress. */ still?: boolean }
export const noProgress = (text: string) => /^\W*PROGRESS:\W*NO\b/im.test(text);
/** VERDICT line of a reviewer. Anything unclear is a no. */
export const approved = (text: string) => /^\W*VERDICT:\W*APPROVE\b/im.test(text) && !/^\W*VERDICT:\W*CHANGES\b/im.test(text);

export async function runLoop(ctx: Ctx, o: LoopOpts): Promise<{ id: number; status: "done" | "stopped"; note: string; rounds: Round[]; cost: number }> {
  if (!o.goal.trim()) throw new Error("a loop needs a goal");
  const when = doneWhen(o, ctx.root), db = openDb(ctx), max = Math.min(100, Math.max(1, o.max ?? 10)), rounds: Round[] = [];
  const id = (db.query("INSERT INTO loops(goal, until_cmd, until_words, max_rounds, pid) VALUES (?,?,?,?,?) RETURNING id").get(o.goal, when.cmd ?? null, when.words ?? null, max, process.pid) as any).id as number;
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
  /** A reviewer looks at the work. It also says whether it is getting closer, so that a loop without a telling check can end. */
  let review = "";
  const judge = async (last?: Round): Promise<Check> => {
    const what = when.words ? `Does this condition hold in the workspace as it is now? Judge the condition and nothing else.\n\nCondition:\n${when.words}\n\nThe goal it belongs to:\n${o.goal}` : `Is this goal fully reached in the workspace as it is now?\n\nGoal:\n${o.goal}`;
    const r = await run({ role: "reviewer", prompt: `${what}\n\nLook at the files and run what is needed to see it yourself; do not rely on what is claimed. Do not change anything. The first line of your answer is \`VERDICT: APPROVE\` if it holds completely, otherwise \`VERDICT: CHANGES\`. In that case the second line is \`PROGRESS: YES\` if the work came closer since your last review, or \`PROGRESS: NO\` if it did not, and then say what exactly is missing.\n\nYour last review:\n${review || "none, this is the first"}\n\nWhat the last round claims:\n${last?.summary ?? "nothing yet"}` });
    // What is missing now is fixed a round later: nothing to remember. The rounds themselves are learned from.
    if (r.sessionId) db.query("UPDATE sessions SET reflected=1 WHERE id=?").run(r.sessionId);
    review = (r.text || r.error || "no answer").slice(0, 3000);
    return { ok: r.status === "ok" && approved(r.text), out: review, still: noProgress(review) };
  };
  const check = async (last?: Round): Promise<Check> => {
    if (when.cmd) {
      const v = await runVerify(when.cmd, ctx.root, o.signal, ctx);
      if (!v.ok || !when.words) return { ok: v.ok, out: `\`${when.cmd}\` ended with exit ${v.code}\n${v.tail}`, key: v.key, silent: v.silent };
    }
    return judge(last);
  };

  try {
    let now: Check = when.cmd || when.words ? await check() : { ok: false, out: "" };
    const seen: Check[] = [];
    if (now.ok) return end("done", `${when.words ? "it holds already" : `\`${when.cmd}\` passes already`}: nothing to do`);
    review = ""; // progress is measured from the first round on
    for (let n = 1; n <= max; n++) {
      if (o.signal?.aborted) return end("stopped", "stopped by the user");
      if (o.budget != null && cost >= o.budget) return end("stopped", `the budget of ${money(o.budget)} is used up (${money(cost)})`);
      send("loop_round", { n, max, goal: o.goal.slice(0, 200) });
      const past = rounds.slice(-6).map((r) => `- Round ${r.n}: ${r.summary.replace(/\s+/g, " ").slice(0, 500)}${r.files.length ? ` (changed ${r.files.slice(0, 12).join(", ")})` : " (changed nothing)"}`).join("\n");
      const r = await run({ role: o.role ?? "default", checkedByCaller: !!when.cmd, prompt:
        `${o.goal}\n\n## You work in rounds\nThis is round ${n} of at most ${max}. You start fresh each time; the files hold what earlier rounds did.${when.cmd ? ` The work is done when \`${when.cmd}\` passes. Reach that by solving the problem, never by weakening the check or its tests.` : ""}${when.words ? ` ${when.cmd ? "Then a" : "A"} reviewer looks whether this holds: ${when.words}` : when.cmd ? "" : " A reviewer decides when it is done."} Do the most useful next step completely, then say in two or three sentences what you did, what you learned, and what is left.` +
        `${past ? `\n\n## Earlier rounds\n${past}` : ""}${now.out ? `\n\n## The check says now\n${now.out.slice(-4000)}` : ""}` });
      if (o.signal?.aborted) return end("stopped", "stopped by the user");
      const round: Round = { n, ok: false, summary: r.status === "ok" ? r.text : `did not finish: ${r.error}${r.text ? `. ${r.text.slice(0, 400)}` : ""}`, files: r.files ?? [], check: "", cost: r.usage?.cost ?? null, sessionId: r.sessionId };
      if (/spending limit/.test(r.error ?? "")) { rounds.push(round); return end("stopped", r.error!); }
      now = await check(round);
      round.ok = now.ok; round.check = now.out.slice(-1500);
      rounds.push(round);
      db.query("UPDATE loops SET rounds=?, cost=? WHERE id=?").run(JSON.stringify(rounds), cost, id);
      send("loop_checked", { n, ok: now.ok, check: round.check.slice(-600), ...(now.key == null && !now.ok ? { review: short(now.out) } : {}) });
      if (now.ok) {
        const tests = [...new Set(rounds.flatMap((x) => x.files).filter((f) => TESTS.test(f)))];
        return end("done", `reached in ${n} round${n > 1 ? "s" : ""}${tests.length ? `. Tests were changed on the way, have a look: ${tests.join(", ")}` : ""}`);
      }
      seen.push(now);
      const two = rounds.slice(-2), three = seen.slice(-3), same = three.length === 3 && three.every((x) => x.key != null && x.key === three[0].key);
      if (two.length === 2 && two.every((x) => !x.files.length) && now.key != null && seen.at(-2)!.key === now.key) return end("stopped", "two rounds in a row changed nothing");
      if (same && !now.silent) return end("stopped", "three rounds in a row ended with the same error, so more rounds would not help. Look at it, then start again with a hint in the goal");
      if (now.still && seen.at(-2)?.still) return end("stopped", `two reviews in a row saw no progress. The last one: ${short(now.out)}`);
      // The command does not say what is wrong, so somebody has to look whether the rounds lead anywhere.
      if (same && now.silent && n < max && n % 3 === 0) {
        const seenBy = await judge(round);
        if (o.signal?.aborted) return end("stopped", "stopped by the user");
        if (seenBy.still) return end("stopped", `\`${when.cmd}\` fails without saying why, and a reviewer sees no progress: ${short(seenBy.out)}`);
        now = { ...now, out: `${now.out}\n\nA reviewer says:\n${seenBy.out}` };
      }
    }
    return end("stopped", `not reached after ${max} rounds`);
  } catch (e: any) { return end("stopped", String(e?.message ?? e)); }
}
