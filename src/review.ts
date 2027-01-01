/**
 * Looking through the notes: what agents want to make a rule, notes that disagree, and notes about code that changed.
 * Meelin finds them, a person decides. Questions never change what agents get until then. The terminal asks one by one
 * (`meelin memory review`, or /memory review in the chat); the dashboard shows the same list.
 */
import type { Ctx } from "./config";
import { LIVE, confirmMemory, forget, getMemory, memoryRef, rowToMemory, saidAt, switchMemory, updateMemory, waits, writtenBy, type Memory } from "./brain";
import { emit, kvGet, kvSet, openDb } from "./db";
import { checkout, headOf } from "./place";
import { chatJson, resolveModel } from "./providers";

export type ReviewItem =
  /** Not a rule yet. `over`: notes it takes the place of when it is approved. */
  | { type: "waiting"; note: Memory; over: Memory[] }
  /** Two notes about the same thing. `why` is missing when only their words are alike. */
  | { type: "pair"; newer: Memory; older: Memory; why?: string }
  /** The code it is about was edited, or is gone from the branch it was written on. */
  | { type: "changed"; note: Memory; changed: string[]; gone: string[] };

/** Meelin counts or refreshes these itself. */
const OWN = /^(trace$|forge$|job:|study:)/;
const live = (ctx: Ctx, more = "1") => (openDb(ctx).query(`SELECT * FROM memories WHERE ${LIVE} AND ${more} ORDER BY strength DESC, id DESC`).all() as any[]).map(rowToMemory);

export function reviewList(ctx: Ctx): ReviewItem[] {
  const db = openDb(ctx), get = (id: number) => { const r = db.query("SELECT * FROM memories WHERE id=?").get(id); return r ? rowToMemory(r) : null; };
  const all = live(ctx), used = new Set(all.map((m) => m.id)), out: ReviewItem[] = [], seen = new Set<string>(), shown = new Set<number>();
  const links = db.query("SELECT src, dst, kind FROM memory_links WHERE kind IN ('asks','newer') ORDER BY kind, rowid DESC").all() as { src: number; dst: number; kind: string }[];
  for (const note of all.filter((m) => waits(ctx, m))) {
    const over = links.filter((l) => l.kind === "asks" && l.src === note.id && used.has(l.dst)).map((l) => get(l.dst)!);
    for (const o of over) seen.add(`${note.id}:${o.id}`);
    shown.add(note.id); out.push({ type: "waiting", note, over });
  }
  for (const l of links) {
    // One that was retired may ask to come back; otherwise both have to be in use.
    if (!used.has(l.dst) || (l.kind === "newer" && !used.has(l.src)) || seen.has(`${l.src}:${l.dst}`) || seen.has(`${l.dst}:${l.src}`)) continue;
    const newer = get(l.src), older = get(l.dst);
    if (!newer || !older || OWN.test(newer.origin ?? "") || OWN.test(older.origin ?? "")) continue;
    seen.add(`${l.src}:${l.dst}`); shown.add(newer.id).add(older.id);
    out.push({ type: "pair", newer, older, ...(l.kind === "asks" ? { why: kvGet(db, `asks:${l.src}:${l.dst}`) ?? "an agent says it corrects the other one" } : {}) });
  }
  const compare = checkout(ctx.root), branch = headOf(ctx.root)?.branch;
  for (const note of all) {
    if (shown.has(note.id) || OWN.test(note.origin ?? "")) continue;
    const changed = compare.changed(note.text, note.place), gone = note.place?.branch && note.place.branch === branch ? compare(note.files, note.place).gone : []; // elsewhere it may only be on another branch
    if (changed.length || gone.length) out.push({ type: "changed", note, changed, gone });
  }
  return out;
}
/** How many rules wait. Quick, for after every answer; the rest needs a look at the files. */
export const waitingCount = (ctx: Ctx) => live(ctx, "ok IS NULL").filter((m) => waits(ctx, m)).length;

const note = (ctx: Ctx, id: number) => { const m = Number.isInteger(id) ? getMemory(ctx, id) : null; if (!m) throw new Error(`no memory #${id}`); return m; };
/** `keep` is true and `drop` is not. What is dropped stays stored, but no agent gets it, also when one notes it again. */
export function replaceMemory(ctx: Ctx, keep: number, drop: number) {
  note(ctx, keep); note(ctx, drop);
  if (keep === drop) throw new Error("these are the same note");
  const db = openDb(ctx);
  db.transaction(() => {
    db.query("DELETE FROM memory_links WHERE kind IN ('newer','asks','both','replaces') AND ((src=? AND dst=?) OR (src=? AND dst=?))").run(keep, drop, drop, keep);
    db.query("INSERT INTO memory_links(src,dst,kind,weight) VALUES(?,?,'replaces',1)").run(keep, drop);
  }).immediate();
  confirmMemory(ctx, keep);
}
/** Both are true: they are not about the same thing. Nobody is asked about these two again. */
export function keepBoth(ctx: Ctx, a: number, b: number) {
  note(ctx, a); note(ctx, b);
  if (a === b) throw new Error("these are the same note");
  const db = openDb(ctx);
  db.query("DELETE FROM memory_links WHERE kind IN ('newer','asks','replaces') AND ((src=? AND dst=?) OR (src=? AND dst=?))").run(a, b, b, a);
  db.query("INSERT OR IGNORE INTO memory_links(src,dst,kind,weight) VALUES(?,?,'both',1)").run(a, b);
  for (const id of [a, b]) confirmMemory(ctx, id);
}
/** Yes to a note, and with it to the corrections it stands for. Returns what it replaced. */
export function approveMemory(ctx: Ctx, id: number): number[] {
  note(ctx, id);
  const over = (openDb(ctx).query("SELECT dst FROM memory_links WHERE src=? AND kind='asks'").all(id) as any[]).map((r) => r.dst as number);
  confirmMemory(ctx, id);
  for (const o of over) replaceMemory(ctx, id, o);
  return over;
}

const CHECK = `You look for notes of one software project that cannot both be true today, or where one is an outdated version of the other.
Return JSON: {"pairs":[{"a":<number>,"b":<number>,"why":"<under 15 words: what they disagree about>"}]}
Only real contradictions about the same subject ("the database is Postgres" and "we moved to MySQL"). Two rules about different
things, a general rule and its detail, or two notes that say the same are not a contradiction. If there is none: {"pairs":[]}`;
/** Words cannot show that "we use Postgres" and "the data moved to MySQL" disagree, a model can. It only asks; it decides nothing. */
export async function findConflicts(ctx: Ctx, limit = 80): Promise<{ looked: number; found: number }> {
  const db = openDb(ctx), ms = live(ctx, "title IS NULL").filter((m) => !OWN.test(m.origin ?? "")).slice(0, limit);
  if (ms.length < 2) return { looked: ms.length, found: 0 };
  const out: any = await chatJson(resolveModel(ctx, "reflector"), CHECK, ms.map((m) => `#${m.id} ${m.kind}, ${day(m)}: ${m.text.replace(/\s+/g, " ").slice(0, 300)}`).join("\n"));
  if (!out) throw new Error("the model did not return JSON; try again");
  let found = 0;
  for (const p of Array.isArray(out.pairs) ? out.pairs.slice(0, 20) : []) {
    const [a, b] = [p?.a, p?.b].map((x) => ms.find((m) => m.id === Number(String(x).replace("#", ""))));
    if (!a || !b || a === b || db.query("SELECT 1 FROM memory_links WHERE kind IN ('asks','both','replaces') AND ((src=? AND dst=?) OR (src=? AND dst=?))").get(a.id, b.id, b.id, a.id)) continue;
    const at = (m: Memory) => saidAt(db, m.origin, m.created_at), [newer, older] = at(a) > at(b) || (at(a) === at(b) && a.id > b.id) ? [a, b] : [b, a];
    db.query("INSERT INTO memory_links(src,dst,kind,weight) VALUES(?,?,'asks',1)").run(newer.id, older.id);
    kvSet(db, `asks:${newer.id}:${older.id}`, String(p.why ?? "they disagree").replace(/\s+/g, " ").slice(0, 160));
    found++;
  }
  if (found) emit(db, "memory.updated", { conflicts: found });
  return { looked: ms.length, found };
}

/* ------------------------------------------------------------------ in the terminal */

const day = (m: Memory) => new Date(m.created_at * 1000).toISOString().slice(0, 10);
type Paint = { b(s: string): string; d(s: string): string; y(s: string): string; cy(s: string): string };
const row = (c: Paint, m: Memory, label = "") => `${label ? c.d(label.padEnd(7)) : ""}${c.b(memoryRef(m))} ${m.kind} ${c.d(`· ${day(m)}, ${writtenBy(m.origin)}`)}\n  ${m.text.replace(/\s+/g, " ")}`;
/** One question: what it is about, and what can be answered. */
export function itemText(i: ReviewItem, c: Paint): { text: string; keys: string } {
  const k = (key: string, what: string) => `${c.cy(`[${key}]`)} ${what}`;
  if (i.type === "waiting") return {
    text: `${c.y("An agent wrote this. It is not a rule until you agree.")}\n${row(c, i.note)}${i.over.map((o) => `\n  ${c.y("takes the place of")} ${memoryRef(o)}: ${o.text.replace(/\s+/g, " ").slice(0, 200)}`).join("")}`,
    keys: [k("y", "use it"), ...(i.over.length ? [k("b", "use both")] : []), k("n", "never use it"), k("e", "edit"), k("d", "delete")].join("  "),
  };
  if (i.type === "pair") return {
    text: `${c.y(i.why ? `These two disagree: ${i.why}` : "These two are about something alike. Is one of them out of date?")}\n${row(c, i.newer, "newer")}\n${row(c, i.older, "older")}`,
    keys: [k("1", "only the newer"), k("2", "only the older"), k("b", "both are true")].join("  "),
  };
  return {
    text: `${c.y(i.changed.length ? "The code changed since this was written. Is it still true?" : "The code it is about is gone. Is it still true?")}\n${row(c, i.note)}\n  ${c.y([i.changed.length ? `changed: ${i.changed.slice(0, 4).join(", ")}` : "", i.gone.length ? `gone: ${i.gone.slice(0, 4).join(", ")}` : ""].filter(Boolean).join(" · "))}`,
    keys: [k("y", "still true"), k("n", "never use it"), k("e", "edit"), k("d", "delete")].join("  "),
  };
}
/** Does what was answered. Returns a line about it, or null when the answer is none of the choices. */
export function decide(ctx: Ctx, i: ReviewItem, key: string, text?: string): string | null {
  if (i.type === "pair") {
    const { newer, older } = i, [a, b] = [newer, older].map(memoryRef);
    if (key === "1") { replaceMemory(ctx, newer.id, older.id); return `${a} is used, ${b} no longer`; }
    if (key === "2") { replaceMemory(ctx, older.id, newer.id); return `${b} is used, ${a} no longer`; }
    if (key === "b") { keepBoth(ctx, newer.id, older.id); return "both are used"; }
    return null;
  }
  const { id } = i.note, ref = memoryRef(i.note);
  if (key === "b" && i.type === "waiting" && i.over.length) { for (const o of i.over) keepBoth(ctx, id, o.id); return "both are used"; }
  if (key === "e" && text?.trim()) { updateMemory(ctx, id, { text: text.trim() }); if (i.type === "waiting") approveMemory(ctx, id); return `${ref} now says: ${text.trim()}`; }
  if (key === "y") { const over = approveMemory(ctx, id); return `${ref} is used${over.length ? `, ${over.map((o) => `#${o}`).join(" ")} no longer` : ""}`; }
  if (key === "n") { switchMemory(ctx, id, false); return `${ref} is not used, also when an agent notes it again`; }
  if (key === "d") { forget(ctx, id); return `${ref} is deleted`; }
  return null;
}
/** Asks about each one. `ask` returns null when the person wants to leave. */
export async function reviewInTerminal(ctx: Ctx, c: Paint, ask: (q: string) => Promise<string | null>, print: (s: string) => void): Promise<number> {
  const key = (i: ReviewItem) => (i.type === "pair" ? `${i.newer.id}:${i.older.id}` : `${i.type}:${i.note.id}`), done = new Set<string>();
  let n = 0;
  for (;;) {
    const open = reviewList(ctx).filter((i) => !done.has(key(i))), i = open[0]; // asked anew: one answer can settle others
    if (!i) break;
    done.add(key(i));
    const q = itemText(i, c);
    print(`\n${c.d(open.length > 1 ? `${open.length} left` : "the last one")}\n${q.text}`);
    for (;;) {
      const a = (await ask(`  ${q.keys}  ${c.d("[Enter] later  [q] stop")}\n  > `))?.trim().toLowerCase();
      if (a == null || a === "q") return n;
      if (!a) break;
      const text = a === "e" && i.type !== "pair" ? await ask("  new text: ") : undefined;
      if (text === null) return n;
      if (a === "e" && i.type !== "pair" && !text?.trim()) { print("  nothing changed"); continue; }
      const said = decide(ctx, i, a, text);
      if (!said) { print("  please type one of the letters"); continue; }
      print(`  ✓ ${said}`); n++;
      break;
    }
  }
  return n;
}
