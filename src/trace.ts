/**
 * Self-tracing + trajectory analysis.
 *  - Spans for every LLM call / tool / retrieval / approval wait (OpenTelemetry-shaped, exportable as OTLP JSON).
 *  - LoopGuard: live detection of repeated identical calls, error streaks and failures that stay the same → nudges the agent, then stops it.
 *  - analyzeTrajectories: offline pass over recent sessions → trajectory lessons (memories tagged "trajectory")
 *    and bounded auto-tuning of harness knobs (searchK, recallK, maxSteps per role).
 */
import type { Ctx } from "./config";
import { openDb, emit, kvGet, kvSet } from "./db";
import { remember } from "./brain";

export class Tracer {
  constructor(private ctx: Ctx, private sessionId: number) {}
  start(name: string, attrs: any = {}, parentId?: number): number {
    const r = openDb(this.ctx)
      .query("INSERT INTO spans(session_id, parent_id, name, start_ms, attrs) VALUES (?,?,?,?,?) RETURNING id")
      .get(this.sessionId, parentId ?? null, name, Date.now(), JSON.stringify(attrs)) as any;
    return r.id;
  }
  end(id: number, ok: boolean, attrs: any = {}) {
    const db = openDb(this.ctx);
    const prev = JSON.parse(((db.query("SELECT attrs FROM spans WHERE id=?").get(id) as any)?.attrs) ?? "{}");
    db.query("UPDATE spans SET end_ms=?, ok=?, attrs=? WHERE id=?").run(Date.now(), ok ? 1 : 0, JSON.stringify({ ...prev, ...attrs }), id);
  }
  async span<T>(name: string, attrs: any, fn: () => Promise<T>, parentId?: number): Promise<T> {
    const id = this.start(name, attrs, parentId);
    try { const r = await fn(); this.end(id, true); return r; }
    catch (e: any) { this.end(id, false, { error: String(e?.message ?? e).slice(0, 500) }); throw e; }
  }
}

/** What makes two failures the same: the text without what differs on every run (times, line numbers, addresses, temporary paths). */
export const failureKey = (out: string) => out.replace(/\x1b\[[0-9;]*m/g, "")
  .replace(/\d{4}-\d\d-\d\d[T ][\d:.]+Z?|\b\d\d:\d\d:\d\d\b/g, "<time>").replace(/\b\d+(\.\d+)?\s?(ms|µs|us|ns|s|secs?|seconds?)\b/g, "<time>")
  .replace(/0x[0-9a-f]+/gi, "<address>").replace(/(\/private)?\/(tmp|var\/folders)\/[^\s"')]+/g, "<temp>").replace(/(\.\w+)(:\d+){1,2}/g, "$1").trim();

const REPEATED = (name: string) => `Trajectory check: you have called ${name} with identical arguments 3 times. The result will not change — try a different approach (search, read the exact text, or ask).`;
const EDITS = new Set(["write_file", "edit_file", "multi_edit", "apply_patch"]);
/**
 * Live loop detection inside a run. The same call three times with nothing changed in between, errors in a row, and the
 * same failure again and again although files change. For the last one a hint comes first, then the run has to stop.
 */
export class LoopGuard {
  private calls = new Map<string, number>();
  private failures = new Map<string, { key: string; n: number; edits: number }>();
  private errStreak = 0;
  private edits = 0;
  observe(name: string, args: any, result: string): { nudge: string; stop: boolean } | null {
    const call = `${name}:${JSON.stringify(args)}`, error = result.startsWith("Error"), exit = /^(?:\[The sandbox[^\n]*\n)?exit (-?\d+)\n?([\s\S]*)/.exec(result);
    if (EDITS.has(name) && !error) { this.calls.clear(); this.edits++; } // the same call can give another result now
    const n = (this.calls.get(call) ?? 0) + 1;
    this.calls.set(call, n);
    this.errStreak = error ? this.errStreak + 1 : 0;
    const what = name === "bash" ? `\`${String(args?.command ?? "").replace(/\s+/g, " ").slice(0, 120)}\`` : name;
    if (error || (exit && exit[1] !== "0")) {
      const key = failureKey(result), before = this.failures.get(call), again = before?.key === key;
      // Without a word and without an edit in between it is waiting for something (is the server up?), not going in circles.
      const waiting = again && !!exit && !exit[2].trim() && before!.edits === this.edits, same = again ? before!.n + (waiting ? 0 : 1) : 1;
      this.failures.set(call, { key, n: same, edits: this.edits });
      if (waiting) return n === 3 ? { stop: false, nudge: REPEATED(name) } : null;
      if (same === 5) return { stop: true, nudge: `${what} failed the same way ${same} times.` };
      if (same === 3) return { stop: false, nudge: `Trajectory check: ${what} failed the same way ${same} times, so the last changes did not touch the cause. Do not try another variation. Read the error and the code it points to, say what you now think is wrong, and check that first.` };
    } else this.failures.delete(call);
    if (n === 3) return { stop: false, nudge: REPEATED(name) };
    if (this.errStreak === 4) return { stop: false, nudge: "Trajectory check: 4 tool errors in a row. Stop, re-read the relevant file/state, state your hypothesis, then act." };
    return null;
  }
}

export function sessionTrace(ctx: Ctx, sessionId: number) {
  return (openDb(ctx).query("SELECT id, parent_id, name, start_ms, end_ms, ok, attrs FROM spans WHERE session_id=? ORDER BY id").all(sessionId) as any[]).map((s) => ({
    ...s, attrs: JSON.parse(s.attrs || "{}"), ms: s.end_ms ? s.end_ms - s.start_ms : null,
  }));
}

/** OTLP/JSON export so traces can go to Jaeger, Langfuse, Phoenix, Honeycomb, etc. */
export function toOtlp(ctx: Ctx, sessionId: number) {
  const hex = (n: number, len: number) => n.toString(16).padStart(len, "0");
  return {
    resourceSpans: [{
      resource: { attributes: [{ key: "service.name", value: { stringValue: "meelin" } }] },
      scopeSpans: [{
        scope: { name: "meelin" },
        spans: sessionTrace(ctx, sessionId).map((s) => ({
          traceId: hex(sessionId, 32), spanId: hex(s.id, 16), parentSpanId: s.parent_id ? hex(s.parent_id, 16) : undefined,
          name: s.name, startTimeUnixNano: String(s.start_ms * 1e6), endTimeUnixNano: String((s.end_ms ?? s.start_ms) * 1e6),
          status: { code: s.ok ? 1 : 2 },
          attributes: Object.entries(s.attrs).map(([key, v]) => ({ key, value: { stringValue: String(v) } })),
        })),
      }],
    }],
  };
}

export interface TrajectoryStats {
  sessions: number; avgSteps: number; toolErrorRate: number; loopSessions: number; stepLimitHits: number;
  avgLlmMs: number; slowTools: { tool: string; ms: number }[]; failingTools: { tool: string; rate: number; n: number }[];
  wastedReads: number; byRole: Record<string, { n: number; ok: number; avgSteps: number }>;
}

export function trajectoryStats(ctx: Ctx, lastN = 100): TrajectoryStats {
  const db = openDb(ctx);
  const sessions = db.query("SELECT id, role, status FROM sessions ORDER BY id DESC LIMIT ?").all(lastN) as any[];
  if (!sessions.length) return { sessions: 0, avgSteps: 0, toolErrorRate: 0, loopSessions: 0, stepLimitHits: 0, avgLlmMs: 0, slowTools: [], failingTools: [], wastedReads: 0, byRole: {} };
  const ids = sessions.map((s) => s.id);
  const ph = ids.map(() => "?").join(",");
  const spans = db.query(`SELECT session_id, name, start_ms, end_ms, ok, attrs FROM spans WHERE session_id IN (${ph})`).all(...ids) as any[];
  const per = new Map<number, any[]>();
  for (const s of spans) (per.get(s.session_id) ?? per.set(s.session_id, []).get(s.session_id)!).push(s);
  let steps = 0, loops = 0, limitHits = 0, llmMs = 0, llmN = 0, toolN = 0, toolErr = 0, wasted = 0;
  const toolMs = new Map<string, number[]>(), toolOk = new Map<string, [number, number]>();
  const byRole: TrajectoryStats["byRole"] = {};
  for (const sess of sessions) {
    const ss = per.get(sess.id) ?? [];
    const llm = ss.filter((s) => s.name === "llm");
    steps += llm.length;
    const role = (byRole[sess.role] ??= { n: 0, ok: 0, avgSteps: 0 });
    role.n++; role.ok += sess.status === "ok" ? 1 : 0; role.avgSteps += llm.length;
    for (const l of llm) if (l.end_ms) { llmMs += l.end_ms - l.start_ms; llmN++; }
    const seen = new Map<string, number>();
    const reads = new Set<string>();
    let looped = false;
    for (const s of ss.filter((x) => x.name.startsWith("tool:"))) {
      const t = s.name.slice(5);
      const a = JSON.parse(s.attrs || "{}");
      toolN++; if (!s.ok) toolErr++;
      const ms = (s.end_ms ?? s.start_ms) - s.start_ms;
      (toolMs.get(t) ?? toolMs.set(t, []).get(t)!).push(ms);
      const o = toolOk.get(t) ?? [0, 0]; o[0] += s.ok ? 1 : 0; o[1]++; toolOk.set(t, o);
      const k = `${t}:${a.argsHash}`;
      seen.set(k, (seen.get(k) ?? 0) + 1);
      if ((seen.get(k) ?? 0) >= 3) looped = true;
      if (t === "read_file") { if (reads.has(a.argsHash)) wasted++; reads.add(a.argsHash); }
    }
    if (looped) loops++;
    if (ss.some((s) => s.name === "run" && JSON.parse(s.attrs || "{}").stepLimit)) limitHits++;
  }
  for (const r of Object.values(byRole)) r.avgSteps = +(r.avgSteps / r.n).toFixed(1);
  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / (xs.length || 1);
  return {
    sessions: sessions.length, avgSteps: +(steps / sessions.length).toFixed(1), toolErrorRate: +(toolErr / (toolN || 1)).toFixed(3),
    loopSessions: loops, stepLimitHits: limitHits, avgLlmMs: Math.round(llmMs / (llmN || 1)),
    slowTools: [...toolMs].map(([tool, xs]) => ({ tool, ms: Math.round(avg(xs)) })).sort((a, b) => b.ms - a.ms).slice(0, 5),
    failingTools: [...toolOk].map(([tool, [ok, n]]) => ({ tool, rate: +(1 - ok / n).toFixed(2), n })).filter((t) => t.n >= 5 && t.rate > 0.25).sort((a, b) => b.rate - a.rate),
    wastedReads: wasted, byRole,
  };
}

/** Turn trajectory stats into lessons + bounded self-tuning. Every change is logged in kv "tuning.log". */
export function analyzeTrajectories(ctx: Ctx) {
  const db = openDb(ctx);
  const st = trajectoryStats(ctx);
  if (st.sessions < 5) return { stats: st, actions: [] as string[] };
  const actions: string[] = [];
  const note = (text: string) => { remember(ctx, { kind: "lesson", text, tags: ["trajectory"], origin: "trace" }); actions.push(text); };

  for (const t of st.failingTools) note(`Tool ${t.tool} fails ${(t.rate * 100).toFixed(0)}% of calls (${t.n} runs). Verify inputs (exact text/paths) before calling it.`);
  if (st.loopSessions / st.sessions > 0.15) note(`Agents repeat identical tool calls in ${st.loopSessions}/${st.sessions} sessions. When a call fails twice, change approach instead of retrying.`);
  if (st.wastedReads > st.sessions) note(`Agents re-read the same file range often (${st.wastedReads} times). Keep notes of what you read; use search snippets first.`);

  // Bounded auto-tuning (persisted overrides; config.json stays human-owned)
  const tune = JSON.parse(kvGet(db, "tuning") ?? "{}");
  const before = JSON.stringify(tune);
  if (st.stepLimitHits / st.sessions > 0.2) tune.maxSteps = Math.min(80, (tune.maxSteps ?? ctx.config.agent.maxSteps) + 10);
  if (st.wastedReads > st.sessions * 2) tune.searchK = Math.min(16, (tune.searchK ?? ctx.config.agent.searchK) + 2);
  if (st.avgSteps < 4 && st.toolErrorRate < 0.05) tune.recallK = Math.max(4, (tune.recallK ?? ctx.config.agent.recallK) - 1);
  if (JSON.stringify(tune) !== before) {
    kvSet(db, "tuning", JSON.stringify(tune));
    const log = JSON.parse(kvGet(db, "tuning.log") ?? "[]");
    log.push({ at: Date.now(), tune, reason: { stepLimitHits: st.stepLimitHits, wastedReads: st.wastedReads, avgSteps: st.avgSteps } });
    kvSet(db, "tuning.log", JSON.stringify(log.slice(-50)));
    actions.push(`tuned: ${JSON.stringify(tune)}`);
  }
  emit(db, "trajectory.analyzed", { actions: actions.length });
  return { stats: st, actions };
}

/** Apply learned tuning on top of config (bounded; `meelin tune reset` clears). */
export function applyTuning(ctx: Ctx) {
  const t = JSON.parse(kvGet(openDb(ctx), "tuning") ?? "{}");
  for (const k of ["maxSteps", "searchK", "recallK"] as const) if (typeof t[k] === "number") (ctx.config.agent as any)[k] = t[k];
  return t;
}
