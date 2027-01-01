/**
 * Looking through the notes: what agents want to make a rule, notes that disagree, and notes about code that changed.
 * Meelin finds them, a person decides. Questions never change what agents get until then. The terminal asks one by one
 * (`meelin memory review`, or /memory review in the chat); the dashboard shows the same list.
 */
import type { Ctx } from "./config";
import { LIVE, confirmedDays, minuteOf, confirmMemory, forget, getMemory, memoryRef, rowToMemory, saidAt, switchMemory, updateMemory, waits, writtenBy, type Memory } from "./brain";
import { showWords } from "./diff";
import { emit, kvGet, kvSet, openDb } from "./db";
import { checkout, headOf } from "./place";
import { chatJson, resolveModel } from "./providers";

export type ReviewItem =
  /** Not a rule yet. `over`: notes it takes the place of when it is approved. */
  | { type: "waiting"; note: Memory; over: Memory[] }
  /** Two notes about the same thing. `why` is missing when only their words are alike. */
  | { type: "pair"; newer: Memory; older: Memory; why?: string }
  /** The code it is about was edited, or is gone from the branch it was written on. */
  | { type: "changed"; note: Memory; changed: string[]; gone: string[] }
  /** Its last day is over, or no request needed it for a long time. */
  | { type: "old"; note: Memory; ended?: number; days?: number };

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
    else if (!note.hits && !note.title && !["preference", "decision"].includes(note.kind)) { const days = confirmedDays(db, note); if (days > 90) out.push({ type: "old", note, days }); } // rules are sent without a match, so they have no hits
  }
  for (const r of db.query("SELECT * FROM memories WHERE until<=unixepoch() AND id NOT IN (SELECT dst FROM memory_links WHERE kind='replaces') ORDER BY until DESC").all()) { const note = rowToMemory(r); out.push({ type: "old", note, ended: note.until! }); }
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
type Paint = Record<"b" | "d" | "y" | "cy" | "g" | "r", (s: string) => string>;
const flat = (m: Memory) => m.text.replace(/\s+/g, " ");
const head = (c: Paint, m: Memory, label = "") => `${label ? c.d(label.padEnd(7)) : ""}${c.b(memoryRef(m))} ${m.kind} ${c.d(`· ${day(m)}, ${writtenBy(m.origin, m.ok)}`)}`;
const row = (c: Paint, m: Memory) => `${head(c, m)}\n  ${flat(m)}`;
const keyText = (c: Paint) => (key: string, what: string) => `${c.cy(`[${key}]`)} ${what}`;
/** One question: what it is about, and what can be answered. Where two notes are about the same, the words that differ are colored. */
export function itemText(i: ReviewItem, c: Paint): { text: string; keys: string } {
  const k = keyText(c);
  if (i.type === "waiting") return {
    text: `${c.y("An agent wrote this. It is not a rule until you agree.")}\n${row(c, i.note)}${i.over.map((o) => `\n  ${c.y("takes the place of")} ${memoryRef(o)}:\n${showWords(flat(o), flat(i.note), c, "    ")}`).join("")}`,
    keys: [k("y", "use it"), ...(i.over.length ? [k("b", "use both")] : []), k("n", "never use it"), k("e", "edit"), k("d", "delete")].join("  "),
  };
  if (i.type === "pair") return {
    text: `${c.y(i.why ? `These two disagree: ${i.why}` : "These two are about something alike. Is one of them out of date?")}\n${head(c, i.older, "older")}\n${head(c, i.newer, "newer")}\n${showWords(flat(i.older), flat(i.newer), c)}`,
    keys: [k("1", "only the newer"), k("2", "only the older"), k("b", "both are true")].join("  "),
  };
  if (i.type === "old") return {
    text: `${c.y(i.ended ? `This was true until ${new Date(i.ended * 1000).toLocaleDateString()}. No agent gets it any more.` : `No request needed this in ${i.days} days. Keep it?`)}\n${row(c, i.note)}`,
    keys: [k("y", i.ended ? "still true, without an end" : "keep"), k("n", "never use it"), k("e", "edit"), k("d", "delete")].join("  "),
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

/**
 * Before the agent gets notes: the ones that need a look, one by one. `seen` keeps the answers of this chat, so that nobody
 * is asked about the same note with every message. Enter goes on as it is: the agent gets the note with its warning.
 */
export type Seen = Map<string, "skip" | "once" | "asis"> & { quiet?: boolean };
export async function reviewRecalled(ctx: Ctx, c: Paint, notes: Memory[], ask: (q: string) => Promise<string | null>, print: (s: string) => void, seen: Seen): Promise<{ skip: number[]; once: number[]; saved: boolean }> {
  const mode = ctx.config.brain.ask, own = notes.filter((m) => !m.scope), has = (id: number) => own.some((m) => m.id === id), all = new Map<string, ReviewItem | { type: "plain"; note: Memory }>();
  const ids = (i: ReviewItem | { type: "plain"; note: Memory }) => (i.type === "pair" ? [i.newer.id, i.older.id] : [i.note.id]), text = (m: Memory) => `${m.id}:${Bun.hash(m.text).toString(36)}`; // asked again when it says something else
  const key = (i: ReviewItem | { type: "plain"; note: Memory }) => (i.type === "pair" ? `${text(i.newer)}:${text(i.older)}` : `${i.type}:${text(i.note)}`);
  let saved = false;
  if (mode !== "off" && !seen.quiet && own.length) {
    // Notes whose words are merely alike are for /memory review: they are no reason to hold up a message.
    for (const i of reviewList(ctx)) if (i.type !== "old" && ids(i).some(has) && !(i.type === "pair" && !i.why)) all.set(key(i), i);
    if (mode === "all") for (const m of own) if (![...all.values()].some((i) => ids(i).includes(m.id))) all.set(`plain:${text(m)}`, { type: "plain", note: m });
  }
  const open = [...all].filter(([k]) => !seen.has(k)), k = keyText(c);
  if (open.length) print(`\n${c.y(`${open.length} note${open.length > 1 ? "s" : ""} to look at before the agent gets ${open.length > 1 ? "them" : "it"}`)}`);
  ask: for (const [id, i] of open) {
    const q = i.type === "plain" ? { text: row(c, i.note), keys: [k("n", "never use it"), k("e", "edit")].join("  ") } : itemText(i, c);
    print(`\n${q.text}`);
    for (;;) {
      const a = (await ask(`  ${q.keys.replace(/  \S*\[d\]\S* delete/, "")}\n  ${i.type === "plain" ? "" : `${k("o", "only this time")}  `}${k("s", i.type === "pair" ? "neither, this time" : "not this time")}  ${c.d(`[Enter] ${i.type === "plain" ? "use it" : "go on, marked as unsure"}  [q] stop asking`)}\n  > `))?.trim().toLowerCase();
      if (a == null) break ask;
      if (a === "q") { seen.quiet = true; break ask; }
      if (!a) { seen.set(id, "asis"); break; }
      if (a === "s") { seen.set(id, "skip"); print("  ✓ left out in this chat"); break; }
      if (a === "o" && i.type !== "plain") { seen.set(id, "once"); print("  ✓ used in this chat, nothing is saved"); break; }
      const words = a === "e" && i.type !== "pair" ? await ask("  new text: ") : undefined;
      if (words === null) break ask;
      if (a === "e" && i.type !== "pair" && !words?.trim()) { print("  nothing changed"); continue; }
      const said = a === "d" || (i.type === "plain" && a === "y") ? null : decide(ctx, i.type === "plain" ? { type: "changed", note: i.note, changed: [], gone: [] } : i, a, words);
      if (!said) { print("  please type one of the letters"); continue; }
      print(`  ✓ ${said}`); saved = true;
      break;
    }
  }
  // Answers from earlier in this chat count too, also when questions are off by now.
  const now = new Set(notes.map((m) => text(m))), from = (what: string) => [...seen].filter(([, v]) => v === what).flatMap(([id]) => [...id.matchAll(/(\d+):[0-9a-z]+/g)].filter((x) => now.has(x[0])).map((x) => +x[1]));
  return { skip: from("skip"), once: from("once"), saved };
}

/* ------------------------------------------------------------------ memory diff: what changed in the notes */

export interface NoteChange { what: "new" | "edited" | "replaced" | "off" | "on" | "approved" | "deleted"; id: number; at: number; kind?: string; by?: number; writer?: string; old?: string; now?: string }
/** What happened to one note, or to all of them since `days` ago. Oldest first. Edits from before 0.7 were not kept. */
export function noteChanges(ctx: Ctx, o: { id?: number; days?: number }): NoteChange[] {
  const db = openDb(ctx), since = o.id == null ? Math.floor(Date.now() / 1000) - (o.days ?? 7) * 86400 : 0;
  const notes = new Map((db.query("SELECT * FROM memories").all() as any[]).map((r) => [r.id as number, rowToMemory(r)])), log = db.query("SELECT * FROM memory_log ORDER BY id").all() as { id: number; memory_id: number; what: NoteChange["what"]; old: string | null; by: number | null; at: number }[];
  const out: (NoteChange & { n: number })[] = [], first = (id: number) => log.find((l) => l.memory_id === id && l.what === "edited")?.old ?? notes.get(id)!.text;
  for (const m of notes.values()) if (m.created_at >= since && (o.id == null || m.id === o.id)) out.push({ n: 0, what: "new", id: m.id, at: m.created_at, kind: m.kind, writer: writtenBy(m.origin, m.ok), now: first(m.id) });
  for (const l of log) {
    const m = notes.get(l.memory_id);
    if (l.at < since || (o.id != null && l.memory_id !== o.id) || (!m && l.what !== "deleted") || (m && l.what === "deleted")) continue; // a number can be used again after a note was deleted
    // The text an edit led to is what the next edit found.
    const next = l.what === "edited" ? log.find((x) => x.id > l.id && x.memory_id === l.memory_id && x.what === "edited")?.old ?? m!.text : l.what === "replaced" ? notes.get(l.by!)?.text : undefined;
    out.push({ n: l.id, what: l.what, id: l.memory_id, at: l.at, kind: m?.kind, ...(l.what === "replaced" ? { by: l.by!, old: m!.text } : l.what === "edited" ? { old: l.old! } : {}), ...(next != null ? { now: next } : {}) });
  }
  return out.sort((a, b) => a.at - b.at || a.n - b.n).map(({ n, ...x }) => x);
}
const DID = { new: "new", edited: "edited", replaced: "replaced", off: "switched off", on: "used again", approved: "approved", deleted: "deleted" };
export function showChanges(list: NoteChange[], c: Paint, most = 60): string {
  const line = (x: NoteChange) => {
    const color = x.what === "new" || x.what === "on" || x.what === "approved" ? c.g : x.what === "edited" ? c.y : c.r;
    const title = `${color(DID[x.what])} ${c.b(`#${x.id}`)}${x.by ? ` by ${c.b(`#${x.by}`)}` : ""} ${c.d([x.kind, minuteOf(x.at), x.writer].filter(Boolean).join(" · "))}`, one = (s: string) => s.replace(/\s+/g, " ");
    return x.old != null && x.now != null ? `${title}\n${showWords(one(x.old), one(x.now), c)}` : x.now != null ? `${title}\n  ${c.g("+")} ${one(x.now)}` : title;
  };
  return `${list.length > most ? c.d(`… ${list.length - most} earlier changes\n\n`) : ""}${list.slice(-most).map(line).join("\n")}`;
}
