/** Work the dashboard has started in this process: chats that can be stopped and spoken to, loops and specs that can be stopped. */
import type { AgUiEvent } from "./agent";
import type { Ctx } from "./config";
import { brainPath, emit, openDb } from "./db";
import { doneWhen, listLoops, runLoop } from "./loop";
import { buildSpec, checkSpec, newSpec, planSpec, slug } from "./spec";

export interface Live { stop: AbortController; inbox: string[]; what: string; /** The step of a spec it is at. */ step?: any }
const live = new Map<string, Live>();
const key = (ctx: Ctx, id: string) => `${brainPath(ctx)}\0${id}`;

export const running = (ctx: Ctx, id: string) => live.get(key(ctx, id));
export function begin(ctx: Ctx, id: string, what: string): Live {
  if (live.has(key(ctx, id))) throw new Error("it is already at work");
  const l: Live = { stop: new AbortController(), inbox: [], what };
  live.set(key(ctx, id), l);
  return l;
}
/** Only the run that started it may end it. */
export const end = (ctx: Ctx, id: string, l: Live) => { if (live.get(key(ctx, id)) === l) live.delete(key(ctx, id)); };
export function stop(ctx: Ctx, id: string): boolean { const l = running(ctx, id); l?.stop.abort(); return !!l; }
export function steer(ctx: Ctx, id: string, text: string): boolean { const l = running(ctx, id); if (!l || l.stop.signal.aborted || !text.trim()) return false; l.inbox.push(text.trim()); return true; }
export function stopAll(ctx: Ctx) { for (const [k, l] of live) if (k.startsWith(`${brainPath(ctx)}\0`)) l.stop.abort(); }

export function startLoop(ctx: Ctx, o: { goal: string; until?: string; condition?: string; max?: number; budget?: number }): number {
  doneWhen(o, ctx.root); // says what is wrong before anything starts
  const ctl: Live = { stop: new AbortController(), inbox: [], what: "loop" };
  const done = runLoop(ctx, { goal: String(o.goal ?? ""), until: o.until?.trim() || undefined, condition: o.condition?.trim() || undefined, max: o.max, budget: o.budget, signal: ctl.stop.signal });
  // The row is written before the first wait, so its number is known here.
  const id = o.goal?.trim() ? listLoops(ctx, 1)[0]?.id : 0;
  if (!id) { done.catch(() => {}); throw new Error("a loop needs a goal"); }
  live.set(key(ctx, `loop:${id}`), ctl);
  done.catch((e) => emit(openDb(ctx), "background.error", { name: "loop", error: String(e?.message ?? e) })).finally(() => end(ctx, `loop:${id}`, ctl));
  return id;
}

/** Starts a step of a spec and returns at once. The events spec.finished and spec.failed tell how it ended. */
export function startSpec(ctx: Ctx, op: "new" | "plan" | "build" | "check", name: string, idea = ""): string {
  const at = op === "new" ? name || slug(idea) : name;
  const l = begin(ctx, `spec:${at}`, op), run = { signal: l.stop.signal, onEvent: (e: AgUiEvent) => { if (e.type === "CUSTOM" && e.name === "spec_step") l.step = e.value; } };
  const work = op === "new" ? newSpec(ctx, idea, run, at) : op === "plan" ? planSpec(ctx, at, run) : op === "check" ? checkSpec(ctx, at, run) : buildSpec(ctx, at, run);
  work.then((s) => ({ type: "spec.finished", data: { name: at, op, state: s.state } }), (e) => ({ type: "spec.failed", data: { name: at, op, error: String(e?.message ?? e) } }))
    .then((e) => { end(ctx, `spec:${at}`, l); emit(openDb(ctx), e.type, e.data); });
  return at;
}
