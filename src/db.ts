import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Ctx } from "./config";

/** Several Meelin processes share one brain (chat, dashboard, learning): wait for each other instead of failing. */
export const WAIT = "PRAGMA busy_timeout=5000";

const SCHEMA = `
PRAGMA journal_mode=WAL;
PRAGMA synchronous=NORMAL;
PRAGMA foreign_keys=ON;

-- Everything searchable: code chunks, jira issues, emails, meetings, session summaries.
CREATE TABLE IF NOT EXISTS docs (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL,            -- code | jira | email | meeting | session
  source TEXT NOT NULL,          -- path or external id
  title TEXT,
  symbol TEXT,                   -- function/class name for code chunks
  start_line INTEGER, end_line INTEGER,
  body TEXT NOT NULL,
  hash TEXT,
  meta TEXT,                     -- json
  embedding BLOB,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS docs_kind_source ON docs(kind, source);
CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
  title, symbol, source, body, content='docs', content_rowid='id', tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS docs_ai AFTER INSERT ON docs BEGIN
  INSERT INTO docs_fts(rowid, title, symbol, source, body) VALUES (new.id, new.title, new.symbol, new.source, new.body);
END;
CREATE TRIGGER IF NOT EXISTS docs_ad AFTER DELETE ON docs BEGIN
  INSERT INTO docs_fts(docs_fts, rowid, title, symbol, source, body) VALUES ('delete', old.id, old.title, old.symbol, old.source, old.body);
END;
CREATE TRIGGER IF NOT EXISTS docs_au AFTER UPDATE ON docs BEGIN
  INSERT INTO docs_fts(docs_fts, rowid, title, symbol, source, body) VALUES ('delete', old.id, old.title, old.symbol, old.source, old.body);
  INSERT INTO docs_fts(rowid, title, symbol, source, body) VALUES (new.id, new.title, new.symbol, new.source, new.body);
END;

-- Per-file fingerprint for incremental indexing / syncing.
CREATE TABLE IF NOT EXISTS sources (
  kind TEXT NOT NULL, source TEXT NOT NULL, hash TEXT NOT NULL, mtime INTEGER,
  PRIMARY KEY (kind, source)
);

-- Learned memories.
CREATE TABLE IF NOT EXISTS memories (
  id INTEGER PRIMARY KEY,
  title TEXT UNIQUE,             -- wiki page name; [[title]] links resolve here
  kind TEXT NOT NULL,            -- fact | lesson | pitfall | preference | decision
  text TEXT NOT NULL,
  files TEXT,                    -- json array
  tags TEXT,                     -- json array
  strength REAL NOT NULL DEFAULT 1,
  hits INTEGER NOT NULL DEFAULT 0,
  origin TEXT,                   -- session:<id> | meeting:<src> | user
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  last_seen INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(title, text, tags, content='memories', content_rowid='id', tokenize='porter unicode61');
CREATE TRIGGER IF NOT EXISTS mem_ai AFTER INSERT ON memories BEGIN
  INSERT INTO memories_fts(rowid, title, text, tags) VALUES (new.id, new.title, new.text, new.tags);
END;
CREATE TRIGGER IF NOT EXISTS mem_ad AFTER DELETE ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, text, tags) VALUES ('delete', old.id, old.title, old.text, old.tags);
END;
CREATE TRIGGER IF NOT EXISTS mem_au AFTER UPDATE OF title, text, tags ON memories BEGIN
  INSERT INTO memories_fts(memories_fts, rowid, title, text, tags) VALUES ('delete', old.id, old.title, old.text, old.tags);
  INSERT INTO memories_fts(rowid, title, text, tags) VALUES (new.id, new.title, new.text, new.tags);
END;

-- Hybrid memory graph: explicit [[wiki]] links, semantic neighbours, shared files, same session.
CREATE TABLE IF NOT EXISTS memory_links (
  src INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  dst INTEGER NOT NULL REFERENCES memories(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,            -- wiki | semantic | file | session | newer (src is newer than dst) | replaces (dst is retired)
  weight REAL NOT NULL DEFAULT 1,
  PRIMARY KEY (src, dst, kind)
);
CREATE INDEX IF NOT EXISTS memory_links_dst ON memory_links(dst);
-- What happened to notes, for \`meelin memory diff\`. Written by the database itself, so that no way of changing a note is missed.
-- A deleted note leaves no text behind: it may have been deleted because of what it said.
CREATE TABLE IF NOT EXISTS memory_log (
  id INTEGER PRIMARY KEY, memory_id INTEGER NOT NULL, what TEXT NOT NULL, -- edited | replaced | off | on | approved | deleted
  old TEXT, by INTEGER, at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS memory_log_note ON memory_log(memory_id);
CREATE TRIGGER IF NOT EXISTS memory_log_edit AFTER UPDATE OF text ON memories WHEN OLD.text IS NOT NEW.text BEGIN INSERT INTO memory_log(memory_id, what, old) VALUES (OLD.id, 'edited', OLD.text); END;
CREATE TRIGGER IF NOT EXISTS memory_log_replace AFTER INSERT ON memory_links WHEN NEW.kind='replaces' BEGIN INSERT INTO memory_log(memory_id, what, by) VALUES (NEW.dst, CASE WHEN NEW.src=NEW.dst THEN 'off' ELSE 'replaced' END, NEW.src); END;
CREATE TRIGGER IF NOT EXISTS memory_log_on AFTER DELETE ON memory_links WHEN OLD.kind='replaces' AND EXISTS (SELECT 1 FROM memories WHERE id=OLD.dst) BEGIN INSERT INTO memory_log(memory_id, what) VALUES (OLD.dst, 'on'); END;
CREATE TRIGGER IF NOT EXISTS memory_log_delete AFTER DELETE ON memories BEGIN DELETE FROM memory_log WHERE memory_id=OLD.id; INSERT INTO memory_log(memory_id, what) VALUES (OLD.id, 'deleted'); END;

-- Search learning: which files actually helped for which query terms.
CREATE TABLE IF NOT EXISTS file_affinity (
  term TEXT NOT NULL, path TEXT NOT NULL, weight REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (term, path)
);

-- Agent sessions + transcript.
CREATE TABLE IF NOT EXISTS sessions (
  id INTEGER PRIMARY KEY,
  task_id INTEGER,
  role TEXT, model TEXT, prompt TEXT,
  status TEXT NOT NULL DEFAULT 'running',  -- running | ok | error
  files_read TEXT, files_written TEXT,     -- json arrays
  tokens_in INTEGER DEFAULT 0, tokens_out INTEGER DEFAULT 0,
  reflected INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL DEFAULT (unixepoch()), ended_at INTEGER
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  role TEXT NOT NULL, content TEXT NOT NULL,  -- json
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Kanban.
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'backlog',  -- backlog | todo | in_progress | review | done | failed
  priority INTEGER NOT NULL DEFAULT 2,     -- 0 highest .. 3 lowest
  labels TEXT NOT NULL DEFAULT '[]',
  assignee TEXT,                            -- role or human name
  parent_id INTEGER REFERENCES tasks(id) ON DELETE SET NULL,
  auto INTEGER NOT NULL DEFAULT 1,          -- picked up by agent workers when in todo
  source TEXT NOT NULL DEFAULT 'manual',    -- manual | jira | meeting | email | agent
  external_ref TEXT,
  branch TEXT, worktree TEXT,
  rounds INTEGER NOT NULL DEFAULT 0,
  locked_by TEXT, locked_at INTEGER,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE UNIQUE INDEX IF NOT EXISTS tasks_ext ON tasks(source, external_ref) WHERE external_ref IS NOT NULL;
CREATE TABLE IF NOT EXISTS comments (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author TEXT NOT NULL, body TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY, type TEXT NOT NULL, data TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Tool Forge.
CREATE TABLE IF NOT EXISTS forged_tools (
  name TEXT PRIMARY KEY,
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL,              -- pending | active | rejected | disabled | failed
  capabilities TEXT NOT NULL,        -- json
  spec TEXT NOT NULL,                -- json tool.json
  report TEXT,                       -- json gate/test report
  author TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE IF NOT EXISTS tool_runs (
  id INTEGER PRIMARY KEY, tool TEXT NOT NULL, version INTEGER, ok INTEGER NOT NULL,
  ms INTEGER, session_id INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Human-in-the-loop approvals (audit trail of every decision).
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY,
  session_id INTEGER, task_id INTEGER,
  tool TEXT NOT NULL, args TEXT NOT NULL, reason TEXT,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending | approved | denied | expired
  decided_by TEXT, note TEXT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()), decided_at INTEGER
);

-- Self-editable dashboard: panels the agent (or a human) can add.
CREATE TABLE IF NOT EXISTS ui_panels (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,          -- markdown | stat | table | chart | html
  spec TEXT NOT NULL,          -- json
  position INTEGER NOT NULL DEFAULT 100,
  status TEXT NOT NULL DEFAULT 'active',  -- active | pending | disabled
  author TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL DEFAULT (unixepoch())
);

-- Self-tracing (OpenTelemetry-shaped): every LLM call, tool run, retrieval, approval wait.
CREATE TABLE IF NOT EXISTS spans (
  id INTEGER PRIMARY KEY,
  session_id INTEGER, parent_id INTEGER,
  name TEXT NOT NULL,              -- llm | tool:<name> | retrieve | approval | run
  start_ms INTEGER NOT NULL, end_ms INTEGER,
  ok INTEGER, attrs TEXT           -- json: model, tokens, args hash, error, step
);
CREATE INDEX IF NOT EXISTS spans_session ON spans(session_id);

-- File states before and after a run, for undo (src/checkpoint.ts).
CREATE TABLE IF NOT EXISTS checkpoints (
  id INTEGER PRIMARY KEY, session_id INTEGER, thread TEXT, prompt TEXT,
  before_commit TEXT NOT NULL, after_commit TEXT, undone INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
-- Loops: one goal in rounds until a check passes (src/loop.ts).
CREATE TABLE IF NOT EXISTS loops (
  id INTEGER PRIMARY KEY, goal TEXT NOT NULL, until_cmd TEXT, max_rounds INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'running', pid INTEGER, note TEXT, rounds TEXT NOT NULL DEFAULT '[]', cost REAL NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL DEFAULT (unixepoch()), ended_at INTEGER
);
-- Model costs per day (src/spend.ts).
CREATE TABLE IF NOT EXISTS spend (
  day TEXT NOT NULL, model TEXT NOT NULL, cost REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0, unpriced INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, model)
);

CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);

-- Code graph (src/codegraph.ts): per-file facts, keyed by checkout root so task worktrees get their own view.
-- Only per-file facts are stored; cross-file binding is resolved at query time, so a file edit re-parses one file.
CREATE TABLE IF NOT EXISTS graph_files (root TEXT NOT NULL, path TEXT NOT NULL, mtime INTEGER, hash TEXT, lang TEXT, PRIMARY KEY(root, path));
CREATE TABLE IF NOT EXISTS graph_defs (id INTEGER PRIMARY KEY, root TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL, qname TEXT NOT NULL,
  kind TEXT, start_line INTEGER, end_line INTEGER, exported INTEGER DEFAULT 0, is_default INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS graph_defs_name ON graph_defs(root, name);
CREATE INDEX IF NOT EXISTS graph_defs_path ON graph_defs(root, path);
CREATE TABLE IF NOT EXISTS graph_refs (root TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL, qual TEXT, line INTEGER, kind TEXT, from_q TEXT, recv TEXT);
CREATE INDEX IF NOT EXISTS graph_refs_name ON graph_refs(root, name);
CREATE INDEX IF NOT EXISTS graph_refs_path ON graph_refs(root, path);
CREATE TABLE IF NOT EXISTS graph_imports (root TEXT NOT NULL, path TEXT NOT NULL, local TEXT, imported TEXT, module TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS graph_imports_path ON graph_imports(root, path);
CREATE INDEX IF NOT EXISTS graph_imports_module ON graph_imports(root, module);
CREATE INDEX IF NOT EXISTS graph_imports_imported ON graph_imports(root, imported);
CREATE TABLE IF NOT EXISTS graph_types (root TEXT NOT NULL, path TEXT NOT NULL, scope TEXT NOT NULL, name TEXT NOT NULL, chain TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS graph_types_path ON graph_types(root, path);
CREATE INDEX IF NOT EXISTS graph_types_name ON graph_types(root, name);
`;

const cache = new Map<string, Database>();

/**
 * Where a workspace's brain lives. Default: <repo>/.meelin/brain.db. With brain.home = "global" it lives in the
 * user's Meelin home (~/.config/meelin/workspaces/<id>/brain.db), so learning survives clones and never touches the repo.
 */
export function brainPath(ctx: Ctx): string {
  const g = ctx.layers?.globalDir;
  if (ctx.config.brain?.home === "global" && g && g !== ctx.dir) {
    const d = join(g, "workspaces", Bun.hash(resolve(ctx.root)).toString(36));
    mkdirSync(d, { recursive: true, mode: 0o700 });
    return join(d, "brain.db");
  }
  return join(ctx.dir, "brain.db");
}

export function openDb(ctx: Ctx): Database { return openDbAt(brainPath(ctx)); }

export function openDbAt(path: string): Database {
  let db = cache.get(path);
  if (db) return db;
  db = new Database(path, { create: true });
  db.exec(WAIT); // before anything else: every step below can meet another process that is writing
  // SQLite does not wait when two processes switch a new file to WAL at once, so try again here.
  for (const end = Date.now() + 5000; ; Bun.sleepSync(10 + Math.random() * 40)) {
    try { db.exec(SCHEMA); break; } catch (e: any) { if (!/locked|busy/i.test(`${e?.message} ${e?.code}`) || Date.now() > end) { db.close(); throw e; } }
  }
  for (const m of ["ALTER TABLE sessions ADD COLUMN tokens_cached INTEGER DEFAULT 0", "ALTER TABLE graph_refs ADD COLUMN recv TEXT", "ALTER TABLE forged_tools ADD COLUMN candidate TEXT", "ALTER TABLE forged_tools ADD COLUMN prints TEXT", "ALTER TABLE loops ADD COLUMN until_words TEXT", "ALTER TABLE sessions ADD COLUMN thread TEXT", "ALTER TABLE sessions ADD COLUMN cost REAL", "ALTER TABLE sessions ADD COLUMN head TEXT", "ALTER TABLE memories ADD COLUMN place TEXT", "ALTER TABLE sessions ADD COLUMN said TEXT", "ALTER TABLE memories ADD COLUMN until INTEGER", "ALTER TABLE memories ADD COLUMN ok INTEGER; UPDATE memories SET ok=0", "CREATE INDEX IF NOT EXISTS sessions_thread ON sessions(thread)"]) { try { db.exec(m); } catch {} } // additive migrations
  cache.set(path, db);
  return db;
}

/** Close a cached connection (needed before a brain file is moved). */
export function closeDb(path: string) { const db = cache.get(path); if (db) { db.close(); cache.delete(path); } }

export function kvGet(db: Database, k: string): string | undefined {
  return (db.query("SELECT v FROM kv WHERE k=?").get(k) as any)?.v;
}
export function kvSet(db: Database, k: string, v: string) {
  db.query("INSERT INTO kv(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v").run(k, v);
}

/** src = the brain file the event was written to, so one process serving many workspaces can route events. */
type Listener = (e: { id: number; type: string; data: any; src?: string }) => void;
const listeners = new Set<Listener>();
export function onEvent(fn: Listener) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
/** Fan-out without persistence (streaming AG-UI events, token deltas). */
export function emitLive(type: string, data: any = {}, src?: string) {
  for (const l of listeners) {
    try { l({ id: 0, type, data, src }); } catch {}
  }
}

export function emit(db: Database, type: string, data: any = {}) {
  const r = db.query("INSERT INTO events(type,data) VALUES(?,?) RETURNING id").get(type, JSON.stringify(data)) as any;
  for (const l of listeners) {
    try { l({ id: r.id, type, data, src: db.filename }); } catch {}
  }
}

/** Background learning that failed (model down, unusable reply) is retried later with growing waits, never dropped. */
const RETRY_MAX_MIN = 6 * 60;
export function retryDue(db: Database, key: string): boolean {
  return JSON.parse(kvGet(db, `retry.${key}`) ?? '{"until":0}').until <= Date.now();
}
export function retryLater(db: Database, key: string): { fails: number; waitMin: number } {
  const fails = (JSON.parse(kvGet(db, `retry.${key}`) ?? '{"fails":0}').fails as number) + 1;
  const waitMin = Math.min(2 ** fails, RETRY_MAX_MIN);
  kvSet(db, `retry.${key}`, JSON.stringify({ fails, until: Date.now() + waitMin * 60_000 }));
  return { fails, waitMin };
}
export function retryClear(db: Database, key: string) { db.query("DELETE FROM kv WHERE k=?").run(`retry.${key}`); }
