import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadCtx, type Ctx } from "./config";
import { WAIT, openDb, openDbAt, brainPath, emit, kvGet, kvSet } from "./db";
import { findWorkspace } from "./workspaces";
import { chatJson, resolveModel } from "./providers";
import { terms, learnAffinity } from "./search";
import { checkout, git, placeOf, type Place } from "./place";

export type MemoryKind = "fact" | "lesson" | "pitfall" | "preference" | "decision";
export const MEMORY_KINDS: MemoryKind[] = ["fact", "lesson", "pitfall", "preference", "decision"];

export interface Memory {
  id: number; title: string | null; kind: MemoryKind; text: string; files: string[]; tags: string[];
  strength: number; hits: number; origin: string | null; created_at: number; via?: string;
  scope?: "workspace" | "global" | "connected";
  /** Id of a similar, newer memory: this one may be out of date. */
  newerId?: number;
  /** Branch, commit and code it was written about. */
  place?: Place | null;
  /** What it mentions and the current checkout does not have. */
  gone?: string[];
  /** Code it is about that changed since it was written. */
  changed?: string[];
  /** 1: approved, 2: a person said it in the chat, 0: from before there were approvals, null: nobody decided yet. */
  ok?: number | null;
  /** When it stops being true. */
  until?: number | null;
  /** Days since anybody said so, when that is long ago. */
  old?: number;
  /** Written by an agent, and no person approved it yet. */
  waiting?: boolean;
  /** Another note may correct this one; a person has to decide. */
  disputed?: number;
  /** Why it was picked for a request. */
  why?: string;
}

/* ------------------------------------------------------------------ approval: what an agent wrote is a suggestion */
type Written = { kind: string; origin?: string | null; ok?: number | null };
/** From an agent, or read from outside. What Meelin counts itself, and what a person wrote, needs no approval. */
const BY_AGENT = /^(session:|mcp$|history:|meeting|jira|email)/;
/**
 * Is this note still waiting for a person? By default only rules do (preferences and decisions): they are sent with every
 * request, so a wrong one does the most harm. Until then such a note is found like any other, but marked, and it does not
 * take the place of one that is in use. `ok` is missing in brains that an older version wrote: those count as decided.
 */
export function waits(ctx: Ctx, r: Written): boolean {
  const mode = ctx.config.brain?.approve ?? "rules";
  return mode !== "off" && r.ok === null && BY_AGENT.test(r.origin ?? "") && (mode === "all" || r.kind === "preference" || r.kind === "decision");
}
const unused = (ctx: Ctx, r: Written) => ctx.config.brain?.approve === "all" && waits(ctx, r);
/** Did a person say this in the message the session is about? Then it needs no second yes. Only for words typed by a person, not for cards, jobs or helpers. */
function saidByPerson(db: Database, origin: string | null | undefined, text: string): boolean {
  const s = /^session:(\d+)$/.exec(origin ?? ""), row = s && db.query("SELECT said FROM sessions WHERE id=?").get(+s[1]) as any;
  if (!row?.said || row.said.length > 2000) return false; // a long text is pasted from somewhere
  const said = new Set((row.said as string).split(/(?<=[.!?\n])\s+/).flatMap(terms)), all = terms(text);
  const heard = (w: string) => said.has(w) || (w.length > 4 && !/\d/.test(w) && [...said].some((x) => x.slice(0, 5) === w.slice(0, 5)));
  return all.length > 0 && all.filter((w) => /\d/.test(w)).every((w) => said.has(w)) && all.filter(heard).length / all.length >= 0.6 && (!NEGATED.test(text) || NEGATED.test(row.said));
}
/** A person agrees with a note: it is used from now on, as it is, with the code as it is. */
export function confirmMemory(ctx: Ctx, id: number) {
  const db = openDb(ctx), r = db.query("SELECT * FROM memories WHERE id=?").get(id) as any;
  if (!r) throw new Error(`no memory #${id}`);
  const files: string[] = JSON.parse(r.files || "[]"), place: Place | null = r.place ? JSON.parse(r.place) : null, now = ctx.root === ctx.dir ? null : placeOf(ctx.root, r.text, files);
  // Code of another branch stays noted as it was: not being here does not make the note about less.
  const here = now && (!checkout(ctx.root)(files, place).gone.length || now.branch === place?.branch);
  db.query("INSERT INTO memory_log(memory_id, what) VALUES (?, 'approved')").run(id);
  db.query("UPDATE memories SET ok=1, until=CASE WHEN until<=unixepoch() THEN NULL ELSE until END, last_seen=unixepoch(), place=?, files=? WHERE id=?").run(here ? JSON.stringify(now) : r.place, here ? JSON.stringify(files.filter((f) => existsSync(join(ctx.root, f)))) : r.files, id);
  emit(db, "memory.updated", { id, approved: true });
}

/* ------------------------------------------------------------------ global (per-user, cross-workspace) brain */
/** The global brain lives in the user's Meelin home; it holds lessons/pitfalls/preferences that proved useful in some repo. */
export function globalCtx(ctx: Ctx): Ctx | null {
  const gdir = ctx.layers?.globalDir;
  if (!gdir || gdir === ctx.dir) return null;
  return { root: gdir, dir: gdir, config: ctx.config };
}
const PROMOTABLE: MemoryKind[] = ["lesson", "pitfall", "preference"];

/** Copy a workspace memory into the global brain. Only called for a person. */
export function promoteMemory(ctx: Ctx, id: number): { id: number; created: boolean } {
  const g = globalCtx(ctx); if (!g) throw new Error("no global brain configured");
  const m = openDb(ctx).query("SELECT * FROM memories WHERE id=?").get(id) as any;
  if (!m) throw new Error("no such memory");
  const repo = ctx.root.split(/[\\/]/).pop();
  const r = remember(g, { kind: m.kind, text: m.text, title: m.title ?? undefined, tags: [...JSON.parse(m.tags || "[]"), "promoted"], origin: `workspace:${repo}` });
  const db = openDb(ctx);
  db.query("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(`promoted:${id}`, String(r.id));
  kvSet(db, `shared.ok:${id}`, "1");
  emit(db, "memory.promoted", { id, globalId: r.id, actor: "human" });
  return r;
}

/**
 * Notes of this project that may help in all others: lessons, pitfalls and preferences that requests really matched
 * (hits ≥ 3), that name no file of this project, that nobody dismissed, and that were not learned from outside. Meelin
 * only suggests them: that something is often useful here does not say that it is true elsewhere, so a person decides.
 */
export function shareable(ctx: Ctx, minHits = 3): Memory[] {
  if (!globalCtx(ctx)) return [];
  const db = openDb(ctx);
  // Up to 0.5.1 a preference counted a hit each time it was sent along. Those counts mean nothing, so they start again.
  if (!kvGet(db, "hits.preferences")) { db.query("UPDATE memories SET hits=0 WHERE kind='preference'").run(); kvSet(db, "hits.preferences", "1"); }
  const dismissed = dismissedRules(db);
  return (db.query(`SELECT * FROM memories WHERE kind IN (${PROMOTABLE.map((k) => `'${k}'`).join(",")}) AND hits >= ? AND strength >= 1 AND id NOT IN (SELECT dst FROM memory_links WHERE kind IN ('newer','replaces'))
    AND id NOT IN (SELECT CAST(substr(k, 10) AS INTEGER) FROM kv WHERE k LIKE 'promoted:%') ORDER BY hits DESC, id`).all(minHits) as any[])
    .filter((r) => !JSON.parse(r.files || "[]").length && !dismissed(r) && !/^(meeting|jira|email|history:)/.test(r.origin ?? "")
      && !Object.keys((r.place ? JSON.parse(r.place) : placeOf(ctx.root, r.text, [])).files ?? {}).length)
    .map(rowToMemory);
}
const sharedAs = (db: Database, id: number) => Number(kvGet(db, `promoted:${id}`)) || 0;
/** Notes that versions up to 0.5.1 copied to all projects without asking, until a person decides about them. */
export function copiedUnasked(ctx: Ctx): { id: number; globalId: number; text: string }[] {
  const g = globalCtx(ctx); if (!g) return [];
  const db = openDb(ctx), seen = new Set<number>();
  return (db.query("SELECT data FROM events WHERE type='memory.promoted' ORDER BY id").all() as any[]).map((e) => JSON.parse(e.data))
    .filter((d) => d.actor === "auto" && !seen.has(d.id) && seen.add(d.id) && sharedAs(db, d.id) === d.globalId && !kvGet(db, `shared.ok:${d.id}`))
    .flatMap((d) => { const m = getMemory(g, d.globalId); return m ? [{ id: d.id, globalId: d.globalId, text: m.text }] : []; });
}
/** A person wants a note only in this project: it is not suggested again, and its copy for all projects goes away. */
export function keepHere(ctx: Ctx, id: number): { removed?: number } {
  const db = openDb(ctx), g = globalCtx(ctx), at = sharedAs(db, id);
  if (!at && !db.query("SELECT 1 FROM memories WHERE id=?").get(id)) throw new Error(`no memory #${id}`);
  const copy = at && g ? getMemory(g, at) : null, mine = copy?.origin === `workspace:${ctx.root.split(/[\\/]/).pop()}`;
  if (copy && !mine) throw new Error(`g${at} also came from somewhere else, so it stays. Remove it for all projects with: meelin memory forget g${at}`);
  if (copy) forget(g!, at);
  kvSet(db, `promoted:${id}`, "no");
  emit(db, "memory.updated", { id, keptHere: true });
  return copy ? { removed: at } : {};
}
/** Tells a person about new suggestions, once each. */
export function suggestSharing(ctx: Ctx): number {
  const db = openDb(ctx), told = new Set<number>(JSON.parse(kvGet(db, "share.told") ?? "[]")), fresh = shareable(ctx).filter((m) => !told.has(m.id));
  if (!fresh.length) return 0;
  kvSet(db, "share.told", JSON.stringify([...told, ...fresh.map((m) => m.id)]));
  emit(db, "memory.shareable", { ids: fresh.map((m) => m.id), text: fresh[0].text.slice(0, 200) });
  return fresh.length;
}

export function listBrainMemories(ctx: Ctx, label: string, limit = 200): Memory[] {
  const ref = connectedBrains(ctx).find((r) => r.label === label);
  if (!ref) throw new Error(`brain ${label} is not connected to this workspace`);
  return (brainDb(ref).query("SELECT * FROM memories ORDER BY strength DESC, last_seen DESC LIMIT ?").all(limit) as any[]).map((r) => ({ ...rowToMemory(r), scope: ref.scope, via: ref.label }));
}

export function listGlobalMemories(ctx: Ctx, limit = 200): Memory[] {
  const g = globalCtx(ctx); if (!g) return [];
  return (openDb(g).query("SELECT * FROM memories ORDER BY strength DESC, last_seen DESC LIMIT ?").all(limit) as any[]).map((r) => ({ ...rowToMemory(r), scope: "global" as const }));
}
export function forgetGlobal(ctx: Ctx, id: number) { const g = globalCtx(ctx); if (g) openDb(g).query("DELETE FROM memories WHERE id=?").run(id); }

/* ------------------------------------------------------------------ connected brains (other workspaces, shared @team brains) */
export interface BrainRef { label: string; path: string; scope: "global" | "connected"; writable: boolean; /** Another checkout of this same repository. */ sameRepo?: boolean }

const SHARED_NAME = /^@[a-z0-9][a-z0-9._-]{0,63}$/i;
/** Shared brains live in the Meelin home (brains/<name>/brain.db); any workspace can connect to them and share memories into them. */
export function sharedBrainCtx(ctx: Ctx, name: string): Ctx {
  const g = ctx.layers?.globalDir; if (!g) throw new Error("no Meelin home configured");
  if (!SHARED_NAME.test(name)) throw new Error(`shared brain names look like @team-web (got ${name})`);
  const dir = join(g, "brains", name.slice(1).toLowerCase());
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return { root: dir, dir, config: ctx.config };
}
export function listSharedBrains(ctx: Ctx): string[] {
  const g = ctx.layers?.globalDir; const d = g && join(g, "brains");
  return d && existsSync(d) ? readdirSync(d).filter((f) => existsSync(join(d, f, "brain.db"))).map((f) => "@" + f) : [];
}

const refCache = new Map<string, { at: number; refs: BrainRef[] }>();
/** Every brain this workspace reads besides its own: the global brain, then brain.connect entries (read-only for other workspaces). */
export function connectedBrains(ctx: Ctx): BrainRef[] {
  const key = ctx.root + "|" + JSON.stringify(ctx.config.brain?.connect ?? []);
  const hit = refCache.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.refs;
  const refs: BrainRef[] = [];
  const g = globalCtx(ctx);
  if (g) refs.push({ label: "global", path: brainPath(g), scope: "global", writable: true });
  const mine = brainPath(ctx);
  for (const c of ctx.config.brain?.connect ?? []) {
    try {
      if (c.startsWith("@")) { refs.push({ label: c, path: brainPath(sharedBrainCtx(ctx, c)), scope: "connected", writable: true }); continue; }
      const w = findWorkspace(c);
      if (!w || !existsSync(w.root)) continue;
      const path = brainPath(loadCtx(w.root));
      if (path !== mine && existsSync(path)) refs.push({ label: w.name, path, scope: "connected", writable: false, sameRepo: !!repoOf(ctx.root) && repoOf(w.root) === repoOf(ctx.root) });
    } catch {}
  }
  refCache.set(key, { at: Date.now(), refs });
  return refs;
}

const repoOf = (root: string) => { const d = git(root, "rev-parse", "--git-common-dir")?.trim(); try { return d ? realpathSync.native(resolve(root, d)) : null; } catch { return null; } };

const roDbs = new Map<string, Database>();
function brainDb(ref: BrainRef): Database {
  if (ref.writable) return openDbAt(ref.path);
  let db = roDbs.get(ref.path);
  if (!db) { db = new Database(ref.path, { readonly: true }); db.exec(WAIT); roDbs.set(ref.path, db); }
  return db;
}

/** FTS recall from another brain. Writable brains learn which memories proved useful (hits); other workspaces' brains are never written. */
function recallFrom(ctx: Ctx, ref: BrainRef, query: string, k: number, kinds?: MemoryKind[]): Memory[] {
  const db = brainDb(ref);
  const ts = terms(query);
  const hits = ts.length ? db.query(`SELECT m.*, bm25(memories_fts) AS rank FROM memories_fts f JOIN memories m ON m.id=f.rowid WHERE memories_fts MATCH ? AND m.${IN_USE} ORDER BY rank LIMIT ?`).all(ts.map((t) => `"${t}"*`).join(" OR "), k) as any[] : [];
  const prefs = ref.scope === "global" ? db.query(`SELECT *, 0 AS rank FROM memories WHERE kind='preference' AND ${IN_USE} ORDER BY strength DESC LIMIT 2`).all() as any[] : [];
  const seen = new Set<number>(); const rows = withNewer(db, [...hits, ...prefs.filter((r) => !waits(ctx, r))].filter((r) => !over(r) && !unused(ctx, r) && !seen.has(r.id) && seen.add(r.id) && (!kinds || kinds.includes(r.kind))).slice(0, k), (r) => waits(ctx, r));
  if (rows.length && ref.writable) db.query(`UPDATE memories SET hits=hits+1, last_seen=unixepoch() WHERE id IN (${rows.map(() => "?").join(",")})`).run(...rows.map((r) => r.id));
  return rows.map((r) => ({ ...rowToMemory(r), ...(waits(ctx, r) ? { waiting: true } : {}), scope: ref.scope, via: ref.scope === "global" ? "global brain" : `brain ${ref.label}`, why: `fits the request, from ${ref.scope === "global" ? "your global brain" : `the brain ${ref.label}`}` }));
}

/** Search every brain this workspace can see (own + global + connected): used by the brain_search tool, CLI and dashboard. */
export function searchBrains(ctx: Ctx, query: string, k = 12, kinds?: MemoryKind[], cwd?: string): Memory[] {
  return recall(ctx, query, k, kinds, { external: true, externalShare: 0.5, cwd });
}

/** Copy a memory from this workspace into a writable brain: the global brain or a shared @brain. */
export function shareMemory(ctx: Ctx, id: number, to: string, actor = "human"): { id: number; created: boolean; brain: string } {
  const m = openDb(ctx).query("SELECT * FROM memories WHERE id=?").get(id) as any;
  if (!m) throw new Error("no such memory");
  const target = to === "global" ? globalCtx(ctx) : sharedBrainCtx(ctx, to);
  if (!target) throw new Error("no global brain configured");
  const repo = ctx.root.split(/[\\/]/).pop();
  const r = remember(target, { kind: m.kind, text: m.text, title: m.title ?? undefined, tags: [...JSON.parse(m.tags || "[]"), "shared"], origin: `workspace:${repo}` });
  emit(openDb(ctx), "memory.shared", { id, to, targetId: r.id, actor });
  return { ...r, brain: to };
}

export const WIKI_LINK = /\[\[([^\]|]{1,120})(?:\|[^\]]*)?\]\]/g;

function jaccard(a: string[], b: string[]) {
  const A = new Set(a), B = new Set(b);
  let inter = 0;
  for (const x of A) if (B.has(x)) inter++;
  return inter / (A.size + B.size - inter || 1);
}

/** Same words in the same order. Only articles, case and surrounding punctuation are ignored: a changed day, number or "not" is a different statement. */
const wording = (s: string) => s.toLowerCase().split(/\s+/).map((w) => w.replace(/^[.,;:!?"'()`*_]+|[.,;:!?"'()`*_]+$/g, "")).filter((w) => w && !["the", "a", "an"].includes(w)).join(" ");
/** What took the place of a note. Its own id: a person switched it off. */
const retiredBy = (db: Database, id: number) => db.query("SELECT m.id AS by, m.text FROM memory_links l JOIN memories m ON m.id=l.src WHERE l.dst=? AND l.kind='replaces' ORDER BY m.id=l.dst DESC, m.id DESC LIMIT 1").get(id) as { by: number; text: string } | null;
const NEGATED = /\b(not|no|never|don'?t|doesn'?t|without|avoid|stop|instead)\b/i;
/**
 * Does `text` say what the retired `old` said, in other words? Careful, because a new fact must not get lost: it has to
 * be similar, hold every word (and number) that sets the old one apart from what replaced it, none that sets the new one
 * apart, and agree on "not".
 */
function saysAgain(text: string, old: string, replacedBy: string | null): boolean {
  const t = terms(text), o = terms(old), r = replacedBy ? terms(replacedBy) : [], numbers = (x: string[]) => x.filter((w) => /\d/.test(w)).sort().join();
  const only = o.filter((w) => !r.includes(w)), fresh = r.filter((w) => !o.includes(w));
  return only.length > 0 && jaccard(t, o) >= 0.5 && only.every((w) => t.includes(w)) && !fresh.some((w) => t.includes(w)) && numbers(t) === numbers(o) && NEGATED.test(text) === NEGATED.test(old);
}
/** Notes the harness writes itself; only their counters change. */
const COUNTED = /^(trace$|forge$|job:|study:errors$)/;
/** Read from outside, at an unknown time: never counts as newer than what is already known. */
const UNDATED = /^(history:|meeting|jira|email)/;

function sessionHead(db: Database, origin: string | null | undefined) {
  const s = /^session:(\d+)$/.exec(origin ?? ""), h = s && (db.query("SELECT head FROM sessions WHERE id=?").get(+s[1]) as any)?.head;
  return h ? JSON.parse(h) as { branch: string; commit: string } : undefined;
}

/** When a statement was made. Reflection runs late, so for a session it is the session's start and not the time of writing. */
export function saidAt(db: Database, origin: string | null | undefined, written: number): number {
  if (UNDATED.test(origin ?? "")) return 0;
  const s = /^session:(\d+)$/.exec(origin ?? "");
  return (s && (db.query("SELECT started_at t FROM sessions WHERE id=?").get(+s[1]) as any)?.t) || written;
}

/**
 * Memories that were replaced stay in the database, but nothing reads them out any more. One that a person switched off
 * is marked as replaced by itself, so it also stays off when an agent notes the same thing again.
 */
const IN_USE = "id NOT IN (SELECT dst FROM memory_links WHERE kind='replaces')";
export const LIVE = "id NOT IN (SELECT dst FROM memory_links WHERE kind='replaces' UNION ALL SELECT id FROM memories WHERE until<=unixepoch())";
const over = (r: { until?: number | null }) => r.until != null && r.until <= Date.now() / 1000;
/** "2027-02-01" (that day included), "10d", "3w", or "never". Null: no end. */
export function endOf(s: string): number | null {
  if (/^(never|none|off)$/i.test(s.trim())) return null;
  const n = /^(\d{1,4})\s*([dw])$/i.exec(s.trim());
  if (n) return Math.floor(Date.now() / 1000) + +n[1] * (n[2].toLowerCase() === "w" ? 7 : 1) * 86400;
  const d = /^(\d{4})-(\d\d)-(\d\d)$/.exec(s.trim()), at = d && new Date(+d[1], +d[2] - 1, +d[3], 23, 59, 59);
  if (!at || at.getMonth() !== +d![2] - 1) throw new Error(`"${s}" is not a date. Use 2027-02-01, 10d, 3w or never`);
  return Math.floor(at.getTime() / 1000);
}
/** Until when a note is true. After that no agent gets it, and `memory review` asks what to do with it. */
export function setEnd(ctx: Ctx, id: number, until: number | null) {
  const db = openDb(ctx);
  if (!db.query("UPDATE memories SET until=? WHERE id=? RETURNING id").get(until, id)) throw new Error(`no memory #${id}`);
  emit(db, "memory.updated", { id, until });
}
const OLD_DAYS = 90;
/** Days since a person or a session last said that this is so. Being sent to an agent does not count. */
export const confirmedDays = (db: Database, m: { id: number; created_at: number }) => Math.floor((Date.now() / 1000 - Math.max(m.created_at, (db.query("SELECT MAX(at) at FROM memory_log WHERE memory_id=? AND what IN ('approved','edited')").get(m.id) as any)?.at ?? 0)) / 86400);
/** Local time, as the person reads it. */
export const dayOf = (t: number) => { const d = new Date(t * 1000); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
export const minuteOf = (t: number) => `${dayOf(t)} ${new Date(t * 1000).toTimeString().slice(0, 5)}`;
export function switchMemory(ctx: Ctx, id: number, on: boolean) {
  const db = openDb(ctx);
  if (!db.query("SELECT 1 FROM memories WHERE id=?").get(id)) throw new Error(`no memory #${id}`);
  if (on) {
    db.query("DELETE FROM memory_links WHERE src=? AND dst=? AND kind='replaces'").run(id, id);
    db.query("UPDATE memories SET ok=1 WHERE id=?").run(id); // only a person switches notes
  } else {
    db.query("INSERT OR IGNORE INTO memory_links(src,dst,kind,weight) VALUES(?,?,'replaces',1)").run(id, id);
    db.query("DELETE FROM memory_links WHERE src=? AND kind='asks'").run(id); // a no to the note is a no to what it wanted to replace
  }
  emit(db, "memory.updated", { id, on });
}
/** Ids that are not read out: switched off by a person, or replaced by a newer one. */
export function silentMemories(ctx: Ctx): Map<number, "off" | "replaced" | "expired"> {
  const out = new Map<number, "off" | "replaced" | "expired">((openDb(ctx).query("SELECT id FROM memories WHERE until<=unixepoch()").all() as any[]).map((r) => [r.id, "expired"]));
  for (const l of openDb(ctx).query("SELECT src, dst FROM memory_links WHERE kind='replaces'").all() as any[]) if (out.get(l.dst) !== "off") out.set(l.dst, l.src === l.dst ? "off" : "replaced");
  return out;
}
/** Rules a person did not want in AGENTS.md. Such a note is still found when a request is about it, but no request carries it unasked. With new words it is a new rule. */
function dismissedRules(db: Database): (r: { id: number; text: string }) => boolean {
  const no = (JSON.parse(kvGet(db, "agentsmd.proposals") ?? "[]") as { kind: string; key: string; text: string; status: string }[]).filter((p) => p.kind === "rule" && p.status === "dismissed");
  const keys = new Set(no.map((p) => p.key)), said = new Set(no.map((p) => wording(p.text)));
  return (r) => no.length > 0 && (keys.has(ruleKey(r)) || said.has(wording(r.text)));
}
/** What an agent hears when it notes something that was retired. */
export const retiredNote = (id: number, r: { by: number; text: string }) => r.by === id
  ? `Already known as #${id}, but the user switched it off. It stays off.`
  : `Already known as #${id}, but #${r.by} took its place: "${r.text.slice(0, 160)}". That one stays in use. Only if #${id} is what is true now, store it again with replaces = ${r.by}.`;
/** What an agent hears when a person has to agree first. */
export const waitingNote = (r: { id: number; asks?: number }) => `Noted as #${r.id}. The user decides whether it is used as a rule${r.asks ? `, and whether it takes the place of #${r.asks}, which stays in use until then` : ""}. They are asked; do not store it again.`;
/** Names a note together with its words, for the proposal to make it a rule. */
export const ruleKey = (r: { id: number; text: string }) => `m${r.id}:${Bun.hash(r.text).toString(36)}`;
/** Who wrote it, in plain words. */
export function writtenBy(origin: string | null | undefined, ok?: number | null): string {
  // The model must see that the user stands behind it, or it treats an approved rule like any agent's guess.
  return wroteIt(origin) + (ok && BY_AGENT.test(origin ?? "") ? (ok === 2 ? ", said by the user" : ", approved by the user") : "");
}
function wroteIt(origin: string | null | undefined): string {
  const o = origin ?? "", s = o.match(/^session:(\d+)$/), w = o.match(/^workspace:(.+)$/);
  return !o || o === "user" ? "from you" : o === "mcp" ? "an agent's note" : s ? `an agent's note, session ${s[1]}` : w ? `from project ${w[1]}` : /^(meeting|jira|email|history)/.test(o) ? `read from ${o.split(":")[0]}` : `Meelin's own note (${o.split(":")[0]})`;
}
const when = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
/** The name a person can use for it: #12 here, g12 in the global brain. One from a connected brain is changed over there. */
export const memoryRef = (m: Memory) => `${m.scope === "global" ? "g" : m.scope === "connected" ? "x" : "#"}${m.id}`;
/** What a run was given, small enough to keep with its trace. */
export interface UsedMemory { gone?: string[]; changed?: string[]; waiting?: boolean; disputed?: number; branch?: string; ref: string; kind: string; date: string; by: string; why: string; text: string }
export const usedMemory = (m: Memory): UsedMemory => ({ ref: memoryRef(m), kind: m.kind, date: when(m.created_at), by: writtenBy(m.origin, m.ok), why: m.why ?? "fits the request", ...(m.gone ? { gone: m.gone.slice(0, 3) } : {}), ...(m.changed ? { changed: m.changed.slice(0, 3) } : {}), ...(m.waiting ? { waiting: true } : {}), ...(m.disputed ? { disputed: m.disputed } : {}), ...(m.place?.branch ? { branch: m.place.branch } : {}), text: (m.title ? `${m.title}: ` : "") + m.text.replace(/\s+/g, " ").slice(0, 160) });

/** The live memory that is similar to `id` and newer, if any. */
export const newerThan = (db: Database, id: number): any => db.query(`SELECT m.* FROM memory_links l JOIN memories m ON m.id=l.src WHERE l.dst=? AND l.kind='newer' AND m.${LIVE} ORDER BY m.id DESC LIMIT 1`).get(id);

/** Wherever an older statement is recalled, the newer one goes in front of it. */
function withNewer(db: Database, rows: any[], waiting: (r: any) => boolean): any[] {
  const out: any[] = [], placed = new Set<number>();
  const place = (r: any, open: Set<number>) => {
    if (placed.has(r.id) || open.has(r.id)) return;
    const last = newerThan(db, r.id), n = last && waiting(last) && !waiting(r) ? null : last; // a suggestion does not outrank what is in use
    if (n) place(rows.find((x) => x.id === n.id) ?? n, new Set([...open, r.id]));
    if (!placed.has(r.id)) { placed.add(r.id); out.push(n ? { ...r, newerId: n.id } : r); }
  };
  for (const r of rows) place(r, new Set());
  return out;
}

/**
 * Store a memory. The same statement again only makes the known one stronger. A similar but different statement is kept
 * next to the old one, because code cannot tell a correction ("Tuesday", not "Thursday") from a second fact about
 * something alike. The two are linked by age, so recall always shows the newer one first. `replaces` retires an old memory.
 */
export function remember(
  ctx: Ctx,
  m: { kind: MemoryKind; text: string; title?: string; files?: string[]; tags?: string[]; origin?: string; replaces?: number; /** It may correct this note: a person is asked. */ corrects?: number; /** When it stops being true. */ until?: number | null; /** The checkout it is about, if that is not the project's own folder. */ cwd?: string },
): { id: number; created: boolean; similar?: { id: number; text: string }; /** It is known but not used: another note took its place, or a person switched it off (then it is its own id). */ retired?: { by: number; text: string }; /** A person has to approve it first. */ waiting?: boolean; /** The note it takes the place of once a person agrees. */ asks?: number } {
  const db = openDb(ctx);
  if (m.replaces != null && !db.query("SELECT 1 FROM memories WHERE id=? AND title IS NULL").get(m.replaces)) throw new Error(`cannot replace #${m.replaces}: no such note in this workspace`);
  if (typeof m.text !== "string" || !m.text.trim()) throw new Error("memory text is required");
  const text = m.text.trim().slice(0, m.title ? 8000 : 1200);
  // Notes from a session are written after it, maybe with another branch checked out: they belong to where the session was.
  const about = ctx.root === ctx.dir ? null : JSON.stringify(placeOf(m.cwd ?? ctx.root, text, m.files ?? [], m.cwd ? undefined : sessionHead(db, m.origin)));
  if (m.title) {
    // Titled memories are wiki pages: upsert by title.
    const ex = db.query("SELECT id FROM memories WHERE lower(title)=lower(?)").get(m.title) as any;
    if (ex) {
      db.query("UPDATE memories SET text=?, kind=?, files=?, tags=?, place=?, strength=MIN(strength+0.2,10), last_seen=unixepoch() WHERE id=?")
        .run(text, m.kind, JSON.stringify(m.files ?? []), JSON.stringify(m.tags ?? []), about, ex.id);
      linkMemory(ctx, ex.id);
      return { id: ex.id, created: false };
    }
  }
  if (!text) throw new Error("empty memory");
  const kind = MEMORY_KINDS.includes(m.kind) ? m.kind : "fact";
  const ts = terms(text), now = Date.now() / 1000, at = saidAt(db, m.origin, now);
  const link = db.query("INSERT OR IGNORE INTO memory_links(src,dst,kind,weight) VALUES(?,?,?,1)");
  const cands = (ts.length
    ? db.query("SELECT m.* FROM memories_fts f JOIN memories m ON m.id=f.rowid WHERE memories_fts MATCH ? ORDER BY bm25(memories_fts) LIMIT 12").all(ts.map((t) => `"${t}"`).join(" OR "))
    : db.query("SELECT * FROM memories WHERE text=?").all(text)) as any[];
  const byPerson = !BY_AGENT.test(m.origin ?? ""), ok = byPerson ? null : saidByPerson(db, m.origin, text) ? 2 : null;
  // A suggestion does not retire a note that is in use: a person is asked instead.
  const target = (id?: number) => (id == null ? null : db.query(`SELECT * FROM memories WHERE id=? AND ${LIVE}`).get(id) as any), old = target(m.replaces);
  const ask = old && waits(ctx, { kind, origin: m.origin, ok }) && !waits(ctx, old) ? old.id as number : target(m.corrects)?.id as number | undefined;
  const replaces = ask != null && ask === m.replaces ? undefined : m.replaces;
  const question = (id: number) => { if (ask == null || ask === id || db.query("SELECT 1 FROM memory_links WHERE kind IN ('both','replaces') AND ((src=? AND dst=?) OR (src=? AND dst=?))").get(id, ask, ask, id) && !retiredBy(db, id)) return {}; link.run(id, ask, "asks"); return { asks: ask }; };
  const tell = (id: number, more: { asks?: number }) => { const r = db.query("SELECT * FROM memories WHERE id=?").get(id) as any, waiting = waits(ctx, r); if (waiting || more.asks) emit(db, "memory.waiting", { id, text: text.slice(0, 200), ...more }); return { ...more, ...(waiting ? { waiting } : {}) }; };
  const onPurpose = !m.origin || m.origin === "user" || replaces != null;
  const known = cands.find((c) => c.id !== m.replaces && !c.title && wording(c.text) === wording(text));
  if (known) {
    // Switched off by a person: nothing that is noted again changes that, nor does it take another note's place.
    if (db.query("SELECT 1 FROM memory_links WHERE src=? AND dst=? AND kind='replaces'").get(known.id, known.id)) return { id: known.id, created: false, retired: { by: known.id, text: known.text } };
    db.query("UPDATE memories SET strength=MIN(strength+0.5, 10), last_seen=unixepoch(), place=COALESCE(?, place), ok=COALESCE(?, ok), until=COALESCE(?, CASE WHEN ? AND until<=unixepoch() THEN NULL ELSE until END) WHERE id=?").run(about, !m.origin || m.origin === "user" ? 1 : ok, m.until ?? null, byPerson || ok ? 1 : 0, known.id);
    if (byPerson || ok) db.query("INSERT INTO memory_log(memory_id, what) VALUES (?, 'approved')").run(known.id); // true here, now
    // Said again after something else had taken its place: it is the current statement once more. A note that was retired
    // on purpose comes back only when a person says it, or an agent names the note it corrects. Repeating it is not enough.
    for (const l of db.query("SELECT l.src, l.kind, m.origin, m.created_at FROM memory_links l JOIN memories m ON m.id=l.src WHERE l.dst=? AND l.kind IN ('newer','replaces')").all(known.id) as any[])
      if ((l.kind === "newer" || onPurpose) && at >= saidAt(db, l.origin, l.created_at)) { db.query("DELETE FROM memory_links WHERE src=? AND dst=? AND kind=?").run(l.src, known.id, l.kind); link.run(known.id, l.src, l.kind); }
    if (replaces != null) link.run(known.id, replaces, "replaces");
    const by = retiredBy(db, known.id), more = question(known.id);
    return { id: known.id, created: false, ...(by ? { retired: by } : {}), ...(more.asks ? tell(known.id, more) : waits(ctx, { ...known, ok: ok ?? known.ok }) && !byPerson ? { waiting: true } : {}) };
  }
  // The same in other words is still the retired statement, as long as only a repeating agent says it.
  if (!onPurpose && !m.title) for (const c of cands) {
    const by = c.title ? null : retiredBy(db, c.id);
    if (by && saysAgain(text, c.text, by.by === c.id ? null : by.text)) return { id: c.id, created: false, retired: by };
  }
  const digits = (s: string) => wording(s).replace(/\d+/g, "#");
  const counted = COUNTED.test(m.origin ?? "") && cands.find((c) => c.origin === m.origin && digits(c.text) === digits(text));
  if (counted) {
    db.query("UPDATE memories SET text=?, strength=MIN(strength+0.5, 10), last_seen=unixepoch() WHERE id=?").run(text, counted.id);
    return { id: counted.id, created: false };
  }
  const similar = cands.filter((c) => !c.title && c.id !== m.replaces && jaccard(ts, terms(c.text)) >= 0.5); // only marks age, so it may be generous
  for (const c of similar) { const n = newerThan(db, c.id); if (n && n.id !== m.replaces && !similar.some((x) => x.id === n.id)) similar.push(n); } // what already corrected it counts too
  const r = db
    .query("INSERT INTO memories(title,kind,text,files,tags,origin,place,ok,until) VALUES(?,?,?,?,?,?,?,?,?) RETURNING id")
    .get(m.title ?? null, kind, text, JSON.stringify(m.files ?? []), JSON.stringify(m.tags ?? []), m.origin ?? "user", about, ok, m.until ?? null) as any;
  linkMemory(ctx, r.id);
  for (const c of similar) at >= saidAt(db, c.origin, c.created_at) ? link.run(r.id, c.id, "newer") : link.run(c.id, r.id, "newer");
  if (replaces != null) {
    link.run(r.id, replaces, "replaces");
    db.query("UPDATE memories SET strength=MAX(strength, (SELECT strength FROM memories WHERE id=?)) WHERE id=?").run(replaces, r.id); // it takes over the old one's rank
  }
  emit(db, "memory.created", { id: r.id, kind, text: text.slice(0, 200) });
  const before = similar.find((c) => (newerThan(db, c.id) as any)?.id === r.id);
  return { id: r.id, created: true, ...(before && before.id !== ask ? { similar: { id: before.id, text: before.text } } : {}), ...tell(r.id, question(r.id)) };
}

/* ------------------------------------------------------------------ hybrid memory graph */

/** (Re)build edges for one memory: wiki links (both directions), semantic neighbours, shared files, same session. */
export function linkMemory(ctx: Ctx, id: number) {
  const db = openDb(ctx);
  const m = db.query("SELECT * FROM memories WHERE id=?").get(id) as any;
  if (!m) return;
  const add = db.query("INSERT INTO memory_links(src,dst,kind,weight) VALUES(?,?,?,?) ON CONFLICT(src,dst,kind) DO UPDATE SET weight=excluded.weight");
  db.query("DELETE FROM memory_links WHERE src=? AND kind IN ('wiki','semantic','file','session')").run(id);
  db.transaction(() => {
    // wiki: [[Title]] in this memory → titled memory
    for (const [, name] of m.text.matchAll(WIKI_LINK)) {
      const t = db.query("SELECT id FROM memories WHERE lower(title)=lower(?)").get(name.trim()) as any;
      if (t && t.id !== id) add.run(id, t.id, "wiki", 1);
    }
    // backlinks: other memories that mention [[this.title]]
    if (m.title) {
      for (const r of db.query("SELECT id FROM memories WHERE text LIKE ? AND id!=?").all(`%[[${m.title}%`, id) as any[]) add.run(r.id, id, "wiki", 1);
    }
    // semantic: lexical-overlap neighbours (embeddings refine this when configured)
    const ts = terms(m.text);
    if (ts.length) {
      const cands = db
        .query("SELECT m.id, m.text FROM memories_fts f JOIN memories m ON m.id=f.rowid WHERE memories_fts MATCH ? AND m.id!=? ORDER BY bm25(memories_fts) LIMIT 12")
        .all(ts.slice(0, 16).map((t) => `"${t}"`).join(" OR "), id) as any[];
      cands
        .map((c) => ({ id: c.id, j: jaccard(ts, terms(c.text)) }))
        .filter((c) => c.j >= 0.18)
        .sort((a, b) => b.j - a.j)
        .slice(0, 4)
        .forEach((c) => add.run(id, c.id, "semantic", +c.j.toFixed(3)));
    }
    // files
    for (const f of JSON.parse(m.files || "[]") as string[]) {
      for (const r of db.query("SELECT id FROM memories WHERE files LIKE ? AND id!=? LIMIT 8").all(`%${JSON.stringify(f)}%`, id) as any[]) add.run(id, r.id, "file", 0.7);
    }
    // same origin session
    if (m.origin?.startsWith("session:")) {
      for (const r of db.query("SELECT id FROM memories WHERE origin=? AND id!=? LIMIT 8").all(m.origin, id) as any[]) add.run(id, r.id, "session", 0.4);
    }
  }).immediate();
}

export function neighbours(ctx: Ctx, id: number): { id: number; kind: string; weight: number; dir: "out" | "in" }[] {
  const db = openDb(ctx);
  return [
    ...(db.query("SELECT dst AS id, kind, weight, 'out' AS dir FROM memory_links WHERE src=?").all(id) as any[]),
    ...(db.query("SELECT src AS id, kind, weight, 'in' AS dir FROM memory_links WHERE dst=?").all(id) as any[]),
  ];
}

/** Whole graph for the viewer (nodes + typed edges + unresolved wiki links). */
export function memoryGraph(ctx: Ctx, limit = 1500) {
  const db = openDb(ctx);
  const nodes = (db.query("SELECT id, title, kind, text, strength, hits, files, origin FROM memories ORDER BY strength DESC LIMIT ?").all(limit) as any[]).map((r) => ({
    id: r.id, title: r.title, kind: r.kind, label: r.title ?? r.text.slice(0, 60), text: r.text, strength: r.strength, hits: r.hits, files: JSON.parse(r.files || "[]"), origin: r.origin,
  }));
  const ids = new Set(nodes.map((n) => n.id));
  const edges = (db.query("SELECT src, dst, kind, weight FROM memory_links").all() as any[]).filter((e) => ids.has(e.src) && ids.has(e.dst));
  const titles = new Set(nodes.filter((n) => n.title).map((n) => n.title.toLowerCase()));
  const unresolved = new Set<string>();
  for (const n of nodes) for (const [, name] of n.text.matchAll(WIKI_LINK)) if (!titles.has(name.trim().toLowerCase())) unresolved.add(name.trim());
  return { nodes, edges, unresolved: [...unresolved] };
}

export function updateMemory(ctx: Ctx, id: number, patch: { text?: string; title?: string | null; kind?: MemoryKind; tags?: string[] }) {
  const db = openDb(ctx);
  const sets: string[] = [], vals: any[] = [];
  if (patch.text != null) {
    const files = JSON.parse((db.query("SELECT files FROM memories WHERE id=?").get(id) as any)?.files || "[]");
    sets.push("text=?", "ok=1", "place=?"); vals.push(patch.text.slice(0, 8000), ctx.root === ctx.dir ? null : JSON.stringify(placeOf(ctx.root, patch.text, files)));
  }
  if (patch.title !== undefined) { sets.push("title=?"); vals.push(patch.title || null); }
  if (patch.kind && MEMORY_KINDS.includes(patch.kind)) { sets.push("kind=?"); vals.push(patch.kind); }
  if (patch.tags) { sets.push("tags=?"); vals.push(JSON.stringify(patch.tags)); }
  if (!sets.length) return;
  db.query(`UPDATE memories SET ${sets.join(",")}, last_seen=unixepoch() WHERE id=?`).run(...vals, id);
  linkMemory(ctx, id);
  emit(db, "memory.updated", { id });
}

export function getMemory(ctx: Ctx, id: number) {
  const r = openDb(ctx).query("SELECT * FROM memories WHERE id=?").get(id);
  if (!r) return null;
  const m = rowToMemory(r);
  const db = openDb(ctx);
  const ns = neighbours(ctx, id).map((n) => ({ ...n, label: ((db.query("SELECT COALESCE(title, substr(text,1,80)) l FROM memories WHERE id=?").get(n.id) as any)?.l ?? "") }));
  return { ...m, links: ns };
}

/** Rules every agent gets. Few: they are sent with every request. */
const RULES = 4;

/** A note that may correct this one, when nobody decided yet. */
const disputedBy = (db: Database, id: number) => (db.query(`SELECT src FROM memory_links WHERE dst=? AND kind='asks' AND src ${LIVE.slice(2)} ORDER BY src DESC LIMIT 1`).get(id) as any)?.src as number | undefined;

/** Relevance (BM25) × strength × recency decay; also counts the hit. */
export function recall(ctx: Ctx, query: string, k = 8, kinds?: MemoryKind[], opts: { external?: boolean; externalShare?: number; /** Add the project's rules, whatever the query is about. */ rules?: boolean; /** The checkout to compare with: a task has its own. */ cwd?: string } = {}): Memory[] {
  const db = openDb(ctx);
  const ts = terms(query);
  let rows: any[] = [];
  if (ts.length) {
    rows = db
      .query(`SELECT m.*, bm25(memories_fts) AS rank FROM memories_fts f JOIN memories m ON m.id=f.rowid WHERE memories_fts MATCH ? AND m.${LIVE} ORDER BY rank LIMIT 60`)
      .all(ts.map((t) => `"${t}"*`).join(" OR ")) as any[];
  }
  // Preferences are always relevant: include the strongest few. Being sent like that is no hit: it says nothing about their use.
  const dismissed = dismissedRules(db), bySelf = new Set<number>();
  const prefs = (db.query(`SELECT *, 0 AS rank FROM memories WHERE kind='preference' AND ${LIVE} ORDER BY strength DESC`).all() as any[]).filter((r) => !dismissed(r) && !waits(ctx, r)).slice(0, 3);
  rows = rows.filter((r) => !unused(ctx, r));
  const seen = new Set(rows.map((r) => r.id));
  for (const p of prefs) if (!seen.has(p.id)) { bySelf.add(p.id); rows.push({ ...p, why: "a preference: always sent" }); }
  const now = Date.now() / 1000, compare = checkout(opts.cwd ?? ctx.root);
  const here = (r: any) => (r.here ??= compare(JSON.parse(r.files || "[]"), r.place ? JSON.parse(r.place) : null)) as { gone: string[]; stale: boolean };
  const scored = rows
    .filter((r) => !kinds || kinds.includes(r.kind))
    .map((r) => {
      const ageDays = (now - r.last_seen) / 86400;
      const rel = r.rank ? -r.rank : 0.5; // bm25 is negative; lower = better
      return { r, s: (1 + rel) * r.strength * Math.exp(-ageDays / 120) * (here(r).stale ? 0.1 : 1) }; // about code that is not here: only when little else fits
    })
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map(({ r }) => r);
  // Spreading activation: pull in strongly linked neighbours of the top hits (wiki > semantic > file).
  const have = new Set(scored.map((r) => r.id));
  const extra: any[] = [];
  const kindW: Record<string, number> = { wiki: 1, semantic: 0.7, file: 0.5, session: 0.3 };
  for (const r of scored.slice(0, 4)) {
    for (const n of neighbours(ctx, r.id).filter((n) => n.kind in kindW).sort((a, b) => kindW[b.kind] * b.weight - kindW[a.kind] * a.weight).slice(0, 2)) {
      if (have.has(n.id) || extra.length >= Math.ceil(k / 2)) continue;
      const row = db.query(`SELECT * FROM memories WHERE id=? AND ${LIVE}`).get(n.id) as any;
      if (row && !unused(ctx, row) && (!kinds || kinds.includes(row.kind))) { have.add(n.id); extra.push({ ...row, via: `${n.kind}→#${r.id}`, why: `linked to #${r.id}` }); }
    }
  }
  // A rule for the whole project ("we never throw") applies to requests that share no word with it, so it never has to win a match.
  // One tied to files is about those files only, and is found through them. Only what a person or an agent here wrote counts:
  // text from mail, meetings or tickets must not become a rule that every request carries. Nor does being sent count as a hit.
  if (opts.rules) for (const row of (db.query(`SELECT * FROM memories WHERE kind IN ('preference','decision') AND COALESCE(files,'[]') IN ('[]','') AND (origin IS NULL OR origin='user' OR origin LIKE 'session:%') AND ${LIVE} ORDER BY strength DESC, last_seen DESC, id DESC`).all() as any[]).filter((r) => !dismissed(r) && !waits(ctx, r)).slice(0, RULES))
    if (!have.has(row.id) && (!kinds || kinds.includes(row.kind))) { have.add(row.id); bySelf.add(row.id); extra.push({ ...row, why: "a rule for the whole project: always sent" }); }
  const place = (r: any) => 2 * +here(r).stale + +waits(ctx, r); // what is in use comes before what is only suggested
  const all = withNewer(db, [...scored, ...extra], (r) => waits(ctx, r)).sort((a, b) => place(a) - place(b)); // the sort keeps the order otherwise
  const found = all.filter((r) => !bySelf.has(r.id) && !here(r).stale).map((r) => r.id);
  if (found.length) db.query(`UPDATE memories SET hits=hits+1 WHERE id IN (${found.map(() => "?").join(",")})`).run(...found);
  const local = all.map((r) => { const { gone } = here(r), { here: _, ...rest } = r, m = rowToMemory(rest), changed = compare.changed(m.text, m.place), other = disputedBy(db, m.id), old = confirmedDays(db, m); return { ...m, ...(old > OLD_DAYS && !COUNTED.test(m.origin ?? "") ? { old } : {}), ...(gone.length ? { gone } : {}), ...(changed.length ? { changed } : {}), ...(waits(ctx, m) ? { waiting: true } : {}), ...(other ? { disputed: other } : {}) }; });
  // Cross-workspace knowledge: the global brain is always consulted; connected brains when brain.searchAlways (default) or asked.
  // Together they fill up to a third of the budget (half for an explicit brain search), skipping what this repo already knows.
  const refs = connectedBrains(ctx).filter((r) => r.scope === "global" || opts.external || ctx.config.brain?.searchAlways !== false);
  if (!refs.length) return local;
  const budget = Math.max(2, Math.ceil(k * (opts.externalShare ?? 1 / 3)));
  const known = new Set(local.map((m) => m.text.slice(0, 80)));
  const per = refs.map((r) => { try {
    const got = recallFrom(ctx, r, query, budget, kinds);
    if (!r.sameRepo) return got;
    return got.map((m) => ({ m, at: compare(m.files, m.place) })).sort((a, b) => +a.at.stale - +b.at.stale).map(({ m, at }) => (at.gone.length ? { ...m, gone: at.gone } : m));
  } catch { return []; } });
  const ext: Memory[] = [];
  for (let i = 0; ext.length < budget && per.some((l) => l.length); i = (i + 1) % per.length) {
    const m = per[i].shift(); // round-robin so one big brain cannot crowd out the others
    if (m && !known.has(m.text.slice(0, 80))) { known.add(m.text.slice(0, 80)); ext.push(m); }
  }
  return [...local, ...ext];
}

export function rowToMemory(r: any): Memory {
  return { ...r, files: JSON.parse(r.files || "[]"), tags: JSON.parse(r.tags || "[]"), place: r.place ? JSON.parse(r.place) : null };
}

export function listMemories(ctx: Ctx, limit = 200): Memory[] {
  return (openDb(ctx).query("SELECT * FROM memories ORDER BY strength DESC, last_seen DESC LIMIT ?").all(limit) as any[]).map(rowToMemory);
}

export function forget(ctx: Ctx, id: number) {
  openDb(ctx).query("DELETE FROM memories WHERE id=?").run(id);
}

export function formatMemories(ms: Memory[]): string {
  return ms.map((m) => `- [${m.kind}#${m.scope === "global" ? "g" : m.scope === "connected" ? "x" : ""}${m.id}${m.title ? ` "${m.title}"` : ""}${m.via ? ` via ${m.via}` : ""}${m.newerId ? `; older than the similar #${m.newerId}, which wins where they disagree` : ""}; ${when(m.created_at)}, ${writtenBy(m.origin, m.ok)}${m.gone ? `; NOT IN THIS CHECKOUT: ${m.gone.slice(0, 3).join(", ")}${m.place?.branch ? ` (written on branch ${m.place.branch})` : ""}` : ""}${m.changed ? `; CHANGED SINCE: ${m.changed.slice(0, 3).join(", ")}` : ""}${m.old ? `; nobody confirmed it for ${m.old} days` : ""}${m.until ? `; true until ${dayOf(m.until)}` : ""}${m.waiting ? "; NOT CONFIRMED by the user" : ""}${m.disputed ? `; #${m.disputed} may correct it, not decided yet` : ""}] ${m.text.slice(0, 600)}${m.files.length ? ` (files: ${m.files.join(", ")})` : ""}`).join("\n");
}

/* ------------------------------------------------------------------ reflection */

const REFLECT_SYSTEM = `You are the memory consolidation system of a coding harness working on ONE codebase.
Read a finished agent session and extract durable knowledge that will help FUTURE sessions on this codebase.
Return JSON: {"memories":[{"kind":"fact|lesson|pitfall|preference|decision","text":"...","files":["path"],"tags":["..."],"until":"YYYY-MM-DD, only if the session names a day after which this stops being true"}],
"skill": null | {"name":"kebab-case","description":"when to use (one line)","body":"markdown step-by-step playbook"},
"tool": null | {"name":"snake_case","description":"...","why":"repeated pattern observed"}}
Rules:
- 0-6 memories. Each one self-contained, specific, verifiable (name files, commands, symbols). No generic advice.
- fact = how this code works; lesson = approach that worked; pitfall = what failed and why;
  preference = user/team style stated by the user; decision = an agreed choice.
- skill ONLY if the session completed a multi-step procedure likely to recur (e.g. "add a DB migration").
- tool ONLY if the agent repeated the same mechanical command sequence that a script could do.
- Notes listed as retired are no longer true or not wanted. Do not write them again, in no other words either. Only if the USER
  says in this session that one of them holds again: write it, with "replaces": the number of the note that took its place.
- Known notes are in use. Do not repeat them. If this session shows that one is wrong or out of date now: write what is true,
  with "corrects": its number. A person then decides. Not for a note that is only about something similar.
- Nothing about secrets, credentials or personal data.`;

export interface Reflection { memories: number; skill?: string; tool?: string; tokensIn?: number; tokensOut?: number; ms?: number; /** The model call failed; the session is kept and tried again later. */ error?: string }

/**
 * Reflection state per session, in kv `reflect.<id>`: failures so far and the time before which nobody else should try.
 * The time doubles as a claim, so the CLI, the server timer and the orchestrator never reflect one session twice.
 */
const REFLECT_CLAIM_MS = 35 * 60_000, REFLECT_MAX_FAILS = 12;
interface ReflectState { fails: number; until: number; claimed?: boolean }
const reflectState = (db: ReturnType<typeof openDb>, id: number): ReflectState => JSON.parse(kvGet(db, `reflect.${id}`) ?? '{"fails":0,"until":0}');

/** A date from a model: only a real one counts, and only one that is still ahead. */
export const ends = (s: unknown): { until: number } | null => { try { const t = typeof s === "string" ? endOf(s) : null; return t && t > Date.now() / 1000 ? { until: t } : null; } catch { return null; } };
/** Notes in use that a session may have shown to be wrong: the rules, and what shares words with it. Reading them here is no use of them. */
function related(ctx: Ctx, about: string): Memory[] {
  const db = openDb(ctx), ts = terms(about);
  const hits = ts.length ? db.query(`SELECT m.* FROM memories_fts f JOIN memories m ON m.id=f.rowid WHERE memories_fts MATCH ? AND m.title IS NULL AND m.${LIVE} ORDER BY bm25(memories_fts) LIMIT 12`).all(ts.map((t) => `"${t}"`).join(" OR ")) as any[] : [];
  const rules = db.query(`SELECT * FROM memories WHERE kind IN ('preference','decision') AND title IS NULL AND ${LIVE} ORDER BY strength DESC, id DESC LIMIT 8`).all() as any[], seen = new Set<number>();
  return [...hits, ...rules].filter((r) => !COUNTED.test(r.origin ?? "") && !seen.has(r.id) && seen.add(r.id)).map(rowToMemory);
}

export async function reflectSession(ctx: Ctx, sessionId: number, opts: { force?: boolean } = {}): Promise<Reflection> {
  const db = openDb(ctx);
  // Check and claim in one write transaction: another process may be about to do the same.
  const claimed = db.transaction(() => {
    const row = db.query("SELECT * FROM sessions WHERE id=?").get(sessionId) as any;
    if (!row || row.reflected) return null;
    const state = reflectState(db, sessionId);
    const running = state.until > Date.now() && state.claimed;
    if (running || (!opts.force && state.until > Date.now())) return null;
    kvSet(db, `reflect.${sessionId}`, JSON.stringify({ fails: state.fails, until: Date.now() + REFLECT_CLAIM_MS, claimed: true }));
    return { row, fails: state.fails };
  }).immediate();
  if (!claimed) return { memories: 0 };
  const s = claimed.row;
  const msgs = db.query("SELECT role, content FROM messages WHERE session_id=? AND role!='compact' ORDER BY id").all(sessionId) as any[];
  const transcript = compressTranscript(msgs);
  const filesRead: string[] = JSON.parse(s.files_read || "[]");
  const filesWritten: string[] = JSON.parse(s.files_written || "[]");
  const ok = s.status === "ok";
  if (!claimed.fails) learnAffinity(ctx, s.prompt ?? "", filesWritten, filesRead, ok);

  // The reflector knows meaning, which comparing words does not: so it is told what was retired.
  const retired = db.query("SELECT o.text old, n.id by, n.text now FROM memory_links l JOIN memories o ON o.id=l.dst JOIN memories n ON n.id=l.src WHERE l.kind='replaces' ORDER BY l.rowid DESC LIMIT 20").all() as { old: string; by: number; now: string }[];
  const line = (r: (typeof retired)[number]) => `- "${r.old.replace(/\s+/g, " ").slice(0, 200)}"${r.old === r.now ? " (switched off by the user)" : `, replaced by #${r.by} "${r.now.replace(/\s+/g, " ").slice(0, 200)}"`}`;
  const known = related(ctx, `${s.prompt ?? ""} ${filesWritten.join(" ")}`);
  let out: any = null, tokensIn = 0, tokensOut = 0;
  const t0 = performance.now();
  try {
    out = await chatJson(
      resolveModel(ctx, "reflector"),
      REFLECT_SYSTEM,
      `Outcome: ${s.status}\nFiles read: ${filesRead.join(", ") || "-"}\nFiles written: ${filesWritten.join(", ") || "-"}${known.length ? `\n\nKnown notes:\n${known.map((m) => `- #${m.id} ${m.kind}: ${m.text.replace(/\s+/g, " ").slice(0, 200)}`).join("\n")}` : ""}${retired.length ? `\n\nRetired notes:\n${retired.map(line).join("\n")}` : ""}\n\nTranscript:\n${transcript}`,
      (u) => { tokensIn += u.in; tokensOut += u.out; },
    );
    if (!out) throw new Error("the model did not return JSON");
  } catch (e) {
    // Model down or unusable reply: keep the session for later instead of losing what it taught.
    const fails = claimed.fails + 1, giveUp = fails >= REFLECT_MAX_FAILS;
    const waitMs = Math.min(2 ** fails * 60_000, 6 * 3600_000);
    kvSet(db, `reflect.${sessionId}`, JSON.stringify({ fails, until: Date.now() + waitMs }));
    if (giveUp) db.query("UPDATE sessions SET reflected=1 WHERE id=?").run(sessionId);
    emit(db, "reflect.error", { sessionId, error: String(e), attempt: fails, ...(giveUp ? { gaveUp: true } : { retryInMin: Math.round(waitMs / 60_000) }) });
    return { memories: 0, tokensIn, tokensOut, error: String((e as any)?.message ?? e) };
  }
  let n = 0;
  for (const m of out?.memories ?? []) {
    if (!m?.text) continue;
    remember(ctx, { kind: m.kind, text: m.text, files: m.files, tags: m.tags, origin: `session:${sessionId}`, ...(retired.some((r) => r.by === m.replaces && r.old !== r.now) && getMemory(ctx, m.replaces) ? { replaces: m.replaces, ...ends(m.until) } : ends(m.until) ? { ...ends(m.until), ...(known.some((k) => k.id === m.corrects) ? { corrects: m.corrects } : {}) } : known.some((k) => k.id === m.corrects) ? { corrects: m.corrects } : {}) });
    n++;
  }
  const result: Reflection = { memories: n, tokensIn, tokensOut };
  if (out?.skill?.name && out.skill.body) {
    const { proposeSkill } = await import("./forge");
    const r = proposeSkill(ctx, { ...out.skill, author: `reflector:session:${sessionId}` });
    result.skill = `${r.name} (${r.status})`;
  }
  if (out?.tool?.name) {
    // Tool ideas become board cards; a coder agent forges + tests them through the gate.
    const { createTask } = await import("./tasks");
    createTask(ctx, {
      title: `Forge tool: ${out.tool.name}`,
      body: `${out.tool.description}\n\nWhy: ${out.tool.why}\n\nUse the forge_tool tool. Include examples (tests). Declare minimal capabilities.`,
      status: "backlog", source: "agent", labels: ["forge"], external_ref: `forge:${out.tool.name}`,
    });
    result.tool = out.tool.name;
  }
  db.query("UPDATE sessions SET reflected=1 WHERE id=?").run(sessionId);
  db.query("DELETE FROM kv WHERE k=?").run(`reflect.${sessionId}`);
  exportMemoryMd(ctx);
  result.ms = Math.round(performance.now() - t0);
  emit(db, "session.reflected", { sessionId, ...result });
  return result;
}

export function compressTranscript(msgs: { role: string; content: string }[], budget = 24_000): string {
  const parts: string[] = [];
  for (const m of msgs) {
    let c: any;
    try { c = JSON.parse(m.content); } catch { c = m.content; }
    if (m.role === "system") continue;
    if (m.role === "tool") parts.push(`TOOL RESULT: ${String(c.content ?? c).slice(0, 600)}`);
    else if (m.role === "assistant") {
      if (c.content) parts.push(`ASSISTANT: ${String(c.content).slice(0, 1500)}`);
      for (const t of c.tool_calls ?? []) parts.push(`CALL ${t.name}(${JSON.stringify(t.args).slice(0, 300)})`);
    } else parts.push(`USER: ${String(c.content ?? c).slice(0, 3000)}`);
  }
  let s = parts.join("\n");
  if (s.length > budget) s = s.slice(0, budget / 2) + "\n…[middle trimmed]…\n" + s.slice(-budget / 2);
  return s;
}

/** Human-readable mirror of the brain; review it, edit via CLI, or commit it. */
export function exportMemoryMd(ctx: Ctx) {
  const db = openDb(ctx), ms = (db.query(`SELECT * FROM memories WHERE ${LIVE} ORDER BY strength DESC, last_seen DESC LIMIT 500`).all() as any[]).map(rowToMemory);
  const by = new Map<string, Memory[]>();
  for (const m of ms) by.set(m.kind, [...(by.get(m.kind) ?? []), m]);
  const titles: Record<string, string> = { preference: "Preferences", decision: "Decisions", fact: "How the code works", lesson: "Lessons", pitfall: "Pitfalls" };
  let md = `# Meelin memory\n\n_Auto-generated ${new Date().toISOString()}. Strength ↑ = reinforced more often._\n`;
  for (const k of ["preference", "decision", "fact", "lesson", "pitfall"]) {
    const list = by.get(k);
    if (!list?.length) continue;
    md += `\n## ${titles[k]}\n\n` + list.map((m) => `- ${m.text} _(#${m.id}, ×${m.strength.toFixed(1)}${newerThan(db, m.id) ? `, older than #${newerThan(db, m.id).id}` : ""})_`).join("\n") + "\n";
  }
  writeFileSync(join(ctx.dir, "MEMORY.md"), md);
}

/** Reflect every finished, un-reflected session. `force` retries ones that failed recently (a person asked). */
export async function reflectPending(ctx: Ctx, opts: { force?: boolean } = {}) {
  const db = openDb(ctx);
  const due = (db.query("SELECT id FROM sessions WHERE reflected=0 AND status!='running' ORDER BY id").all() as any[])
    .filter((r) => opts.force || reflectState(db, r.id).until <= Date.now()).slice(0, 20);
  let memories = 0, failed = 0, error: string | undefined;
  for (const r of due) {
    const x = await reflectSession(ctx, r.id, opts);
    memories += x.memories;
    if (x.error) { failed++; error = x.error; }
  }
  return { sessions: due.length - failed, memories, ...(failed ? { failed, error } : {}) };
}
