import { lstatSync, existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { WINDOWS, aliasName, gitBash, grepPath, killTree, relPath, slashed } from "./platform";
import type { Ctx } from "./config";
import { openDb, emit } from "./db";
import type { ToolSpec } from "./providers";
import { looksBlocked, shellSandboxArgv, shellSandboxed } from "./sandbox";
import { search, formatHits, terms } from "./search";
import { recall, remember, formatMemories, searchBrains, endOf, retiredNote, waitingNote, MEMORY_KINDS } from "./brain";

export type Capability = "read" | "write" | "exec" | "net";

export interface ToolEnv {
  ctx: Ctx;
  cwd: string;                 // task worktree or repo root
  sessionId?: number;
  taskId?: number;
  role: string;
  filesRead: Set<string>;
  filesWritten: Set<string>;
  active: Set<string>;         // tool names exposed to the model this session
  readonly?: boolean;          // sub-agents: only read tools may run
  depth?: number;              // delegation depth
  signal?: AbortSignal;        // stops helpers together with the agent that started them
  send?: (e: { type: string; [k: string]: any }) => void; // progress into this agent's event stream
  ask?: (question: string, always?: string) => Promise<boolean | "chat">; // interactive approval
  allowed?: Set<string>; // what the person said "yes, for this chat" to
  /** What this request has cost so far, helpers included. */
  purse?: { cost: number };
  /** A person has seen this very command and allowed it: it runs without the sandbox. */
  outside?: boolean;
  thread?: string;
  prompt?: string;
  /** Files as they were before the first change of this run (src/checkpoint.ts). */
  checkpoint?: Promise<number | null>;
  /** path → "mtime:start-end" of reads already in the transcript (dedupes unchanged re-reads). */
  readCache?: Map<string, string>;
}

export interface Tool {
  spec: ToolSpec;
  caps: Capability[];
  /** Core tools are always exposed; others are retrieved by the tool index. */
  core?: boolean;
  tags?: string[];
  run(args: any, env: ToolEnv): Promise<string>;
}

/* ------------------------------------------------------------------ guards */

const SECRET_FILE = /(^|\/)(\.env(\..*)?|id_rsa|id_ed25519|.*\.pem|.*\.key|credentials(\.json)?|\.npmrc|\.netrc|\.pypirc)$/i;
const DANGEROUS_SH = [
  /\brm\s+-[a-z]*r[a-z]*f?\s+(\/|~|\$HOME|\*)(\s|$)/i, /\bsudo\b/, /\bmkfs\b/, /\bdd\s+if=/, /:\(\)\s*\{\s*:\|:&\s*\};:/,
  /\b(curl|wget)\b[^|]*\|\s*(ba|z)?sh\b/, /\bgit\s+push\b.*(--force|-f)\b/, /\bchmod\s+-R\s+777\s+\//, />\s*\/dev\/sd/,
  /\bshutdown\b|\breboot\b/, /~\/\.ssh|\/etc\/shadow/, /\bprintenv\b|\benv\s*$/,
  // PowerShell and cmd: wiping a drive or the home folder, running a download
  /\b(remove-item|ri|rd|rmdir|del|erase)\b(?=.*\s[-\/](r|s)\w*)(?=.*\s["']?([a-z]:[\\\/]?|~|\$home|\$env:userprofile|%userprofile%)\*?["']?(\s|$))/i,
  /\b(iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|]*\|\s*(iex|invoke-expression)\b/i, /\bformat(-volume\b|(\.com)?\s+[a-z]:)/i,
];

/** Returns the matching rule if a shell command is refused outright (checked before any approval). */
export function dangerousCommand(cmd: string): RegExp | null {
  for (const re of DANGEROUS_SH) if (re.test(cmd)) return re;
  return null;
}

export function safePath(env: ToolEnv, p: string, write = false): string {
  const abs = resolve(env.cwd, p);
  const root = resolve(env.cwd);
  if (abs !== root && !abs.startsWith(root + sep)) throw new Error(`Path escapes workspace: ${p}`);
  const rel = relative(root, abs);
  if (WINDOWS && rel.split(sep).some(aliasName)) throw new Error(`Refused: ${p} uses a name that Windows reads as another one`);
  let part = root;
  for (const name of rel.split(sep).filter(Boolean)) {
    part = join(part, name);
    if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Refused symbolic link in workspace path");
  }
  if (SECRET_FILE.test(rel.split(sep).join("/"))) throw new Error(`Refused: ${rel} looks like a secrets file`);
  const low = slashed(rel).toLowerCase(); // ".GIT" is ".git" on Windows and macOS
  if (write && /^\.(git|meelin)(\/|$)/.test(low))
    throw new Error(`Refused: ${rel} is protected (harness state is changed only by humans or the forge pipeline)`);
  if (low.startsWith(".meelin/brain.db") || low.startsWith(".meelin/worktrees")) throw new Error(`Refused: ${rel} is harness state`);
  return abs;
}

export function scrubbedEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v == null) continue;
    if (/KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION/i.test(k)) continue;
    out[k] = v;
  }
  out.MEELIN_AGENT = "1"; // what agents start knows it: the CLI then refuses commands that only a person may give
  return out;
}

/** Platform shell: sh on macOS/Linux; on Windows Git Bash if present (most agent commands are POSIX), else PowerShell. */
export function shellArgv(cmd: string): string[] {
  if (!WINDOWS) return ["sh", "-c", cmd];
  const bash = gitBash();
  if (bash) return [bash, "-lc", cmd];
  return [Bun.which("pwsh") ?? "powershell", "-NoProfile", "-NonInteractive", "-Command", cmd];
}

export async function runShell(cmd: string, cwd: string, timeoutMs = 120_000, extraEnv: Record<string, string> = {}, signal?: AbortSignal, sandbox?: Ctx) {
  if (signal?.aborted) return { code: 143, out: "", err: "stopped before it started" }; // an event that is over is not sent again
  const proc = Bun.spawn(sandbox ? shellSandboxArgv(sandbox, shellArgv(cmd), cwd) : shellArgv(cmd), { cwd, env: { ...scrubbedEnv(), ...extraEnv }, stdout: "pipe", stderr: "pipe" });
  const text = ["", ""], readers = [proc.stdout, proc.stderr].map((s) => s.getReader());
  const reading = Promise.all(readers.map(async (r, i) => {
    const dec = new TextDecoder();
    for (let x = await r.read(); !x.done; x = await r.read()) text[i] += dec.decode(x.value, { stream: true });
    text[i] += dec.decode();
  }));
  // Something that escaped the stop can keep the output open. Do not wait for it.
  let giveUp!: () => void;
  const stopped = new Promise<void>((done) => { giveUp = done; });
  const kill = () => { killTree(proc.pid); proc.kill(); setTimeout(giveUp, 2000); };
  const timer = setTimeout(kill, timeoutMs);
  signal?.addEventListener("abort", kill, { once: true });
  await Promise.race([reading, stopped]);
  const code = await Promise.race([proc.exited, stopped.then(() => proc.exitCode ?? 143)]);
  clearTimeout(timer);
  signal?.removeEventListener("abort", kill);
  for (const r of readers) r.cancel().catch(() => {});
  const [out, err] = text;
  return { code, out, err };
}

function cap(s: string, n = 30_000) {
  return s.length > n ? s.slice(0, n / 2) + `\n…[${s.length - n} chars trimmed]…\n` + s.slice(-n / 2) : s;
}

/* ------------------------------------------------------------------ built-in tools */

/** "Saved" is said only when the file says so too: a full disk, a network folder or a sync program can lose a write without an error. */
export function save(abs: string, text: string) {
  writeFileSync(abs, text);
  if (!readFileSync(abs).equals(Buffer.from(text))) throw new Error(`the file does not contain what was written. It may be full, locked, or changed by another program: ${abs}`);
}
const obj = (props: Record<string, any>, required: string[] = []) => ({ type: "object", properties: props, required });

/**
 * One replacement. Exact match first. If that fails, accept a snippet that differs only by indentation, and only when
 * it matches whole lines in exactly one place with one consistent shift; the replacement is shifted the same way.
 * Anything ambiguous is refused with the closest real text, so the model can correct itself instead of retrying blind.
 */
export function replaceText(text: string, old: string, neu: string, all = false): { text: string; count: number; reindented: boolean } {
  // Windows line endings: models write "\n". Match without the "\r", then put it back.
  if (text.includes("\r\n") && !/[^\r]\n|^\n/.test(text)) {
    const lf = (s: string) => s.replaceAll("\r\n", "\n"), r = replaceText(lf(text), lf(old), lf(neu), all);
    return { ...r, text: r.text.replaceAll("\n", "\r\n") };
  }
  if (!old) throw new Error("old text is empty; use write_file to create or replace a whole file.");
  const count = text.split(old).length - 1;
  if (count > 1 && !all) throw new Error(`old text matches ${count} times; add surrounding context or set replace_all.`);
  if (count) return { text: all ? text.split(old).join(neu) : text.replace(old, () => neu), count, reindented: false };

  const F = text.split("\n"), O = old.replace(/\n$/, "").split("\n"), N = neu.replace(/\n$/, "").split("\n");
  const lead = (s: string) => s.match(/^[ \t]*/)![0];
  const at: number[] = [];
  if (O.some((l) => l.trim())) for (let j = 0; j + O.length <= F.length; j++) if (O.every((l, i) => l.trim() === F[j + i].trim())) at.push(j);
  if (at.length === 1) {
    const j = at[0];
    const spaces = O.every((l, i) => !lead(l).includes("\t") && !lead(F[j + i]).includes("\t")) && N.every((l) => !lead(l).includes("\t"));
    const deltas = O.map((l, i) => (l.trim() ? lead(F[j + i]).length - lead(l).length : null));
    const rest = new Set(deltas.slice(1).filter((d) => d !== null));
    if (spaces && rest.size <= 1 && deltas[0] !== null) {
      const d0 = deltas[0], d = rest.size ? [...rest][0]! : d0;
      const shifted = N.map((l, i) => { const k = i ? d : d0; return !l.trim() ? l : k >= 0 ? " ".repeat(k) + l : lead(l).length >= -k ? l.slice(-k) : null; });
      if (shifted.every((l) => l !== null)) return { text: [...F.slice(0, j), ...(shifted as string[]), ...F.slice(j + O.length)].join("\n"), count: 1, reindented: true };
    }
  }
  const first = O.find((l) => l.trim())?.trim();
  const near = first ? F.findIndex((l) => l.trim() === first) : -1;
  throw new Error("old text not found. " + (near >= 0 ? `Closest text in the file (line ${near + 1}), copy it exactly:\n${F.slice(near, near + Math.min(O.length, 12)).join("\n")}` : "Re-read the file and copy the exact text."));
}

export const BUILTIN: Tool[] = [
  {
    core: true, caps: ["read"],
    spec: {
      name: "read_file",
      description: "Read a file. Each line is shown as its number, a tab, then the exact text. Reads at most 400 lines per call: use start/end for big files (find the spot first with grep or symbols — don't read whole files to look for something). Re-reading an unchanged range returns a short notice instead of the content.",
      parameters: obj({ path: { type: "string" }, start: { type: "integer", description: "1-based first line" }, end: { type: "integer", description: "last line (inclusive)" } }, ["path"]),
    },
    async run(a, env) {
      const abs = safePath(env, a.path);
      const st = statSync(abs);
      if (st.isDirectory()) return `${a.path} is a directory — use list_files or glob.`;
      const rel = relPath(env.cwd, abs);
      const buf = readFileSync(abs);
      if (buf.subarray(0, 8000).includes(0)) return `${rel} is a binary file (${st.size} bytes); not shown.`;
      const lines = buf.toString("utf8").split(/\r?\n/);
      const s = Math.max(1, a.start ?? 1), e = Math.min(lines.length, a.end ?? s + 399, s + 399);
      // Token saver: the same unchanged range is already in the transcript.
      const key = `${st.mtimeMs}:${s}-${e}`;
      env.readCache ??= new Map();
      if (env.readCache.get(rel) === key) return `${rel} lines ${s}-${e} are unchanged since you last read them (see above).`;
      env.readCache.set(rel, key);
      env.filesRead.add(rel);
      const body = lines.slice(s - 1, e).map((l, i) => `${String(s + i).padStart(5)}\t${l.length > 500 ? l.slice(0, 500) + " …[line truncated]" : l}`).join("\n");
      return body + (e < lines.length ? `\n… ${lines.length - e} more lines (${lines.length} total). Continue with start=${e + 1}.` : "");
    },
  },
  {
    core: true, caps: ["write"],
    spec: {
      name: "edit_file",
      description: "Replace an exact, unique snippet in a file. old must appear exactly once (add context to disambiguate). Use replace_all for renames.",
      parameters: obj({ path: { type: "string" }, old: { type: "string" }, new: { type: "string" }, replace_all: { type: "boolean" } }, ["path", "old", "new"]),
    },
    async run(a, env) {
      const abs = safePath(env, a.path, true);
      const text = readFileSync(abs, "utf8");
      const r = replaceText(text, a.old, a.new, a.replace_all);
      if (r.text === text) throw new Error("nothing changed: old and new are the same");
      save(abs, r.text);
      env.filesWritten.add(relPath(env.cwd, abs));
      return `Edited ${a.path} (${r.count} replacement${r.count > 1 ? "s" : ""}${r.reindented ? ", indentation adjusted to match the file" : ""}).`;
    },
  },
  {
    core: true, caps: ["write"],
    spec: { name: "write_file", description: "Create or overwrite a whole file.", parameters: obj({ path: { type: "string" }, content: { type: "string" } }, ["path", "content"]) },
    async run(a, env) {
      const abs = safePath(env, a.path, true);
      mkdirSync(dirname(abs), { recursive: true });
      if (typeof a.content !== "string") throw new Error("content is missing: nothing was written");
      save(abs, a.content);
      env.filesWritten.add(relPath(env.cwd, abs));
      return `Wrote ${a.path} (${Buffer.byteLength(a.content)} bytes).`;
    },
  },
  {
    core: true, caps: ["exec"],
    spec: {
      name: "bash",
      description: "Run a shell command in the workspace (tests, builds, git, package managers). Secrets are removed from env. Timeout default 120s. Commands run in a sandbox that can write only to the project, temporary folders and package caches.",
      parameters: obj({ command: { type: "string" }, timeout_s: { type: "integer" }, outside: { type: "boolean", description: "Run without the sandbox. Only after the sandbox blocked something the task needs: the human is asked first." } }, ["command"]),
    },
    async run(a, env) {
      const bad = dangerousCommand(a.command);
      if (bad) throw new Error(`Refused dangerous command (matches ${bad}). Ask the human to run it.`);
      const r = await runShell(a.command, env.cwd, Math.min(600, a.timeout_s ?? 120) * 1000, {}, env.signal, env.outside ? undefined : env.ctx);
      const blocked = r.code !== 0 && !env.outside && shellSandboxed(env.ctx) && looksBlocked(r.out + r.err);
      return (blocked ? "[The sandbox may have blocked this: commands can write only to the project, temporary folders and package caches, and cannot read keys and logins. If the task needs it, run it again with outside: true; the human is asked first.]\n" : "") + cap(`exit ${r.code}\n${r.out}${r.err ? `\n[stderr]\n${r.err}` : ""}`);
    },
  },
  {
    core: true, caps: ["read"],
    spec: {
      name: "search",
      description: "Hybrid semantic+keyword search over the codebase AND team knowledge (jira, email, meetings). Learns from past sessions. Use before grep.",
      parameters: obj({ query: { type: "string" }, kinds: { type: "array", items: { type: "string", enum: ["code", "jira", "email", "meeting", "session"] } }, k: { type: "integer" } }, ["query"]),
    },
    async run(a, env) {
      const hits = await search(env.ctx, a.query, { k: a.k ?? 8, kinds: a.kinds });
      for (const h of hits) if (h.kind === "code") env.filesRead.add(h.source);
      // brain.searchAlways: every search also looks in the brain(s), so learned pitfalls surface next to the code.
      const mem = env.ctx.config.brain?.searchAlways !== false && !a.kinds ? searchBrains(env.ctx, a.query, 4, undefined, env.cwd) : [];
      return formatHits(hits) + (mem.length ? `\n\n## From the brain\n${formatMemories(mem)}` : "");
    },
  },
  {
    core: true, caps: ["read"],
    spec: { name: "recall", description: "Search the brain: learned memories (facts, lessons, pitfalls, decisions, preferences) from this workspace, the global brain and every connected brain (other workspaces, shared @team brains). Results from other brains are marked with where they came from.", parameters: obj({ query: { type: "string" } }, ["query"]) },
    async run(a, env) {
      const ms = searchBrains(env.ctx, a.query, 12, undefined, env.cwd);
      return ms.length ? formatMemories(ms) : "No memories yet.";
    },
  },
  {
    core: true, caps: ["read"],
    spec: {
      name: "find_tools",
      description: "Search the tool & skill index for capabilities not currently loaded (forged tools, task board, git, skills). Matching tools become available immediately.",
      parameters: obj({ query: { type: "string" } }, ["query"]),
    },
    async run(a, env) {
      const { findTools } = await import("./toolindex");
      const found = await findTools(env.ctx, a.query, 6);
      if (!found.length) return "No matching tools or skills.";
      const lines: string[] = [];
      for (const f of found) {
        if (f.kind === "tool") { env.active.add(f.name); lines.push(`tool ${f.name}: ${f.description}  [now loaded]`); }
        else lines.push(`skill ${f.name}: ${f.description}  [load with use_skill]`);
      }
      env.active.add("use_skill");
      return lines.join("\n");
    },
  },
  {
    caps: ["read"], tags: ["files", "regex", "ripgrep"],
    spec: {
      name: "grep",
      description: "Fast regex search (ripgrep; respects .gitignore). Prefer this over reading files. mode: 'content' (matching lines, default), 'files' (just paths — cheapest), 'count' (matches per file). Use context for surrounding lines, glob or type to narrow (e.g. glob '*.ts', type 'py').",
      parameters: obj({
        pattern: { type: "string" }, path: { type: "string" }, glob: { type: "string" }, type: { type: "string" },
        mode: { type: "string", enum: ["content", "files", "count"] }, context: { type: "integer" }, ignore_case: { type: "boolean" }, limit: { type: "integer", description: "max lines returned (default 80; what is left out is counted per file)" },
      }, ["pattern"]),
    },
    async run(a, env) {
      const dir = slashed(safePath(env, a.path ?? "."));
      const limit = Math.min(Math.max(1, a.limit ?? 80), 1000);
      const rg = Bun.which("rg");
      const mode = a.mode ?? "content";
      let cmd: string[];
      if (rg) {
        cmd = [rg, "--no-heading", "--path-separator", "/", "--color", "never", "--max-columns", "240", "--max-columns-preview", ...(a.ignore_case ? ["-i"] : ["-S"]), ...(a.glob ? ["-g", a.glob] : []), ...(a.type ? ["-t", a.type] : [])];
        if (mode === "files") cmd.push("-l"); else if (mode === "count") cmd.push("-c"); else { cmd.push("-n"); if (a.context) cmd.push("-C", String(Math.min(a.context, 10))); }
        cmd.push("-e", a.pattern, dir);
      } else {
        const ex = ["--exclude-dir=.git", "--exclude-dir=node_modules", "--exclude-dir=.meelin", "--exclude-dir=dist", "--exclude-dir=build", "-I"];
        const grep = grepPath();
        if (!grep) return "grep error: no grep on this computer. Install ripgrep (rg) or Git.";
        cmd = [grep, "-rE", ...ex, ...(a.ignore_case ? ["-i"] : []), ...(a.glob ? [`--include=${a.glob}`] : []), ...(mode === "files" ? ["-l"] : mode === "count" ? ["-c"] : ["-n", ...(a.context ? ["-C", String(Math.min(a.context, 10))] : [])]), a.pattern, dir];
      }
      const r = Bun.spawnSync(cmd, { cwd: env.cwd });
      let lines = r.stdout.toString().replaceAll(slashed(env.cwd) + "/", "").split(/\r?\n/).filter(Boolean);
      if (mode === "count") lines = lines.filter((l) => !/:0$/.test(l));
      if (!lines.length) return r.exitCode === 2 ? `grep error: ${r.stderr.toString().slice(0, 300)}` : "No matches.";
      // ripgrep searches in parallel: sort by file so that a cut is the same every time (context blocks keep their order)
      const fileOf = (l: string) => (mode === "files" ? l : l.slice(0, Math.max(0, l.indexOf(":"))));
      const oneFile = statSync(dir).isFile(); // then lines carry no file name
      if (!oneFile && !(mode === "content" && a.context)) { const at = new Map(lines.map((l, i) => [l, i])); lines.sort((x, y) => { const p = fileOf(x), q = fileOf(y); return p < q ? -1 : p > q ? 1 : at.get(x)! - at.get(y)!; }); }
      const more = lines.length - limit;
      if (more <= 0) return lines.join("\n");
      let rest = "";
      if (!oneFile && mode === "content" && !a.context) {
        const left = new Map<string, number>();
        for (const l of lines.slice(limit)) left.set(fileOf(l), (left.get(fileOf(l)) ?? 0) + 1);
        const names = [...left].map(([f, n]) => `${f} (${n})`);
        rest = `\nNot shown: ${names.slice(0, 40).join(", ")}${names.length > 40 ? `, and ${names.length - 40} more files` : ""}`;
      }
      return `${lines.slice(0, limit).join("\n")}\n…${more} more lines (${lines.length} in all). Use a more specific pattern or path/glob/type; raise limit only if you need every line.${rest}`;
    },
  },
  {
    caps: ["read"], tags: ["files", "tree", "ls"],
    spec: { name: "list_files", description: "List a directory like `ls` (depth 1 by default; depth up to 4). Respects .gitignore. Large directories are summarized. Use glob to find files by pattern across the repo.", parameters: obj({ path: { type: "string" }, depth: { type: "integer" } }) },
    async run(a, env) {
      const base = safePath(env, a.path ?? ".");
      const depth = Math.min(Math.max(1, a.depth ?? 1), 4);
      const ign = new Set([...env.ctx.config.index.ignore, ".git", ".meelin"]);
      // git-aware: hide ignored files when inside a git repo.
      const tracked = Bun.spawnSync(["git", "ls-files", "-co", "--exclude-standard", "--directory", "--", "."], { cwd: base });
      const visible = tracked.exitCode === 0 ? new Set(tracked.stdout.toString().split("\n").filter(Boolean).map((p) => p.replace(/\/$/, "").split("/")[0])) : null;
      const out: string[] = [];
      const walk = (d: string, lvl: number, indent: string) => {
        let ents = readdirSync(d, { withFileTypes: true }).filter((e) => !ign.has(e.name) && (lvl > 1 || !visible || visible.has(e.name)));
        ents.sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
        const shown = ents.slice(0, 60);
        for (const e of shown) {
          if (out.length >= 600) return;
          const p = join(d, e.name);
          if (e.isDirectory()) {
            let n = 0; try { n = readdirSync(p).length; } catch {}
            out.push(`${indent}${e.name}/  (${n})`);
            if (lvl < depth) walk(p, lvl + 1, indent + "  ");
          } else { let sz = 0; try { sz = statSync(p).size; } catch {} out.push(`${indent}${e.name}  ${sz < 1024 ? sz + "B" : sz < 1048576 ? (sz / 1024).toFixed(1) + "K" : (sz / 1048576).toFixed(1) + "M"}`); }
        }
        if (ents.length > shown.length) out.push(`${indent}… ${ents.length - shown.length} more entries`);
      };
      walk(base, 1, "");
      return out.join("\n") || "(empty)";
    },
  },
  {
    caps: ["read"], tags: ["git", "diff", "review", "changes"],
    spec: { name: "git_diff", description: "Show git diff of the workspace (staged + unstaged), or against a ref.", parameters: obj({ ref: { type: "string" } }) },
    async run(a, env) {
      const ref = String(a.ref || "HEAD");
      if (!/^[a-zA-Z0-9_][a-zA-Z0-9_./~^-]*$/.test(ref)) throw new Error("Invalid git ref");
      const diff = Bun.spawnSync(["git", "diff", "--no-ext-diff", "--stat", "--patch", ref, "--"], { cwd: env.cwd, env: scrubbedEnv() });
      if (diff.exitCode) throw new Error(diff.stderr.toString());
      const added = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard"], { cwd: env.cwd, env: scrubbedEnv() });
      const paths = added.stdout.toString().trim();
      return cap((diff.stdout.toString() + (paths ? "\nUntracked files (inspect with read_file):\n" + paths : "")) || "No changes.", 40_000);
    },
  },
  {
    caps: ["read"], tags: ["git", "worktree", "branch", "checkout", "diff", "compare", "changes"],
    spec: { name: "worktrees", description: "Branches checked out in git worktrees of this repository: list them (path, branch, changed files, card), or see what one of them changed since it left the main checkout.", parameters: obj({ op: { type: "string", enum: ["list", "diff"] }, branch: { type: "string", description: "for diff: branch of the worktree; empty for the current checkout" }, path: { type: "string", description: "for diff: only this file" } }, ["op"]) },
    async run(a, env) {
      const ctx = { ...env.ctx, root: env.cwd };
      if (a.op !== "diff") { const { listTrees } = await import("./worktree"); return listTrees(ctx).map((t) => `${t.here ? "* " : "  "}${t.branch || `(no branch, ${t.commit})`}  ${t.path}  ${t.changed} changed files${t.task ? `  card #${t.task}` : ""}`).join("\n") || "Not a git repository."; }
      const { changes, partOf } = await import("./changes"), r = await changes(ctx, { since: "branch", tree: a.branch || undefined });
      const files = r.files.filter((f) => !SECRET_FILE.test(f.path) && (!a.path || f.path === a.path)); // read_file does not show those either
      return cap(`${r.title}: ${files.length} files\n${files.map((f) => `${f.state} ${f.path} ${f.add === null ? "(not text)" : `+${f.add} -${f.del}`}`).join("\n")}\n\n${files.map((f) => partOf(r.patch, f.path)).join("")}`, 40_000);
    },
  },
  {
    caps: ["write", "exec"], tags: ["git", "worktree", "branch", "checkout", "create", "remove"],
    spec: { name: "worktree_change", description: "Create a git worktree (a second checkout next to the project, on its own branch) or remove one; the branch stays. Only when the user asks for it. You keep working in the current checkout: tell the user where the new one is.", parameters: obj({ op: { type: "string", enum: ["create", "remove"] }, branch: { type: "string" } }, ["op", "branch"]) },
    async run(a, env) {
      const { addTree, removeTree } = await import("./worktree"), ctx = { ...env.ctx, root: env.cwd };
      if (a.op === "remove") { const t = removeTree(ctx, String(a.branch)); return `Removed ${t.path}. Branch ${t.branch} is still there.`; }
      const t = addTree(ctx, String(a.branch)); return `Created ${t.path} on branch ${t.branch}. The user can work there: cd "${t.path}" && meelin`;
    },
  },
  {
    caps: ["write"], tags: ["memory", "learn", "note"],
    spec: {
      name: "remember",
      description: "Store a durable memory about this codebase or team (only verified, specific knowledge). A rule for the whole project is a preference or decision without files: every later agent sees it. When something you recalled is no longer true, store the new statement with replaces = the old note's number.",
      parameters: obj({ kind: { type: "string", enum: MEMORY_KINDS }, text: { type: "string" }, files: { type: "array", items: { type: "string" } }, replaces: { type: "integer", description: "number of the note this one corrects" }, until: { type: "string", description: "YYYY-MM-DD, only for something temporary: its last day (a release freeze, a workaround until a fix). Nobody gets the note after that." } }, ["kind", "text"]),
    },
    async run(a, env) {
      const r = remember(env.ctx, { kind: a.kind, text: a.text, files: a.files, replaces: a.replaces, origin: `session:${env.sessionId}`, cwd: env.cwd, ...(a.until ? { until: endOf(String(a.until)) } : {}) });
      if (r.waiting || r.asks) { env.send?.({ type: "CUSTOM", name: "memory_waiting", value: { id: r.id, text: a.text, asks: r.asks } }); return waitingNote(r); }
      if (r.retired) return retiredNote(r.id, r.retired);
      return !r.created ? `Already known: #${r.id}.` : `Remembered #${r.id}.${a.replaces != null ? ` It replaces #${a.replaces}.` : r.similar ? ` A similar older note stays: #${r.similar.id} "${r.similar.text.slice(0, 160)}". The new one is shown first from now on; nothing more to do.` : ""}`;
    },
  },
  {
    caps: ["write"], tags: ["kanban", "jira", "board", "subtask", "plan", "delegate"],
    spec: {
      name: "task_create",
      description: "Create a task card on the board (e.g. split work into subtasks for parallel agents).",
      parameters: obj({ title: { type: "string" }, body: { type: "string" }, status: { type: "string", enum: ["backlog", "todo"] }, priority: { type: "integer" }, assignee: { type: "string" }, labels: { type: "array", items: { type: "string" } } }, ["title"]),
    },
    async run(a, env) {
      const { createTask } = await import("./tasks");
      const t = createTask(env.ctx, { ...a, parent_id: env.taskId ?? null, source: "agent" });
      return `Created MY-${t.id}: ${t.title} [${t.status}]`;
    },
  },
  {
    caps: ["write"], tags: ["schedule", "recurring", "cron", "job", "routine", "every day", "weekly", "automate"],
    spec: {
      name: "job_schedule",
      description: "Propose a recurring job (agent prompt, board card, or built-in loop). It is created PAUSED; a human enables it on the Jobs page. Schedules: 'every 30m', 'every weekday at 9am', 'mondays at 10:00', or 5-field cron.",
      parameters: obj({ name: { type: "string" }, kind: { type: "string", enum: ["agent", "task", "study", "sync", "evolve", "reflect", "index"] }, schedule: { type: "string" }, prompt: { type: "string", description: "for kind=agent" }, role: { type: "string", enum: ["default", "planner", "coder", "reviewer"] }, title: { type: "string", description: "for kind=task" }, body: { type: "string" }, todo: { type: "boolean" } }, ["name", "kind", "schedule"]),
    },
    async run(a, env) {
      const { createJob, describeCron } = await import("./jobs");
      const spec = a.kind === "agent" ? { prompt: a.prompt, role: a.role } : a.kind === "task" ? { title: a.title, body: a.body, todo: !!a.todo } : {};
      const j = createJob(env.ctx, { name: a.name, kind: a.kind, schedule: a.schedule, spec, createdBy: `agent:${env.role}` });
      return `Proposed job #${j.id} "${j.name}" — ${describeCron(j.cron)}. It is paused until a human enables it on the Jobs page.`;
    },
  },
  {
    caps: ["write"], tags: ["kanban", "comment", "handoff", "collaborate"],
    spec: { name: "task_comment", description: "Post to a task's thread (the shared blackboard between agents and humans).", parameters: obj({ task_id: { type: "integer" }, body: { type: "string" } }, ["body"]) },
    async run(a, env) {
      const { addComment } = await import("./tasks");
      const id = a.task_id ?? env.taskId;
      if (!id) throw new Error("task_id required");
      addComment(env.ctx, id, env.role, a.body);
      return `Commented on MY-${id}.`;
    },
  },
  {
    caps: ["read"], tags: ["kanban", "board", "status"],
    spec: { name: "task_list", description: "List board tasks, optionally by status.", parameters: obj({ status: { type: "string" } }) },
    async run(a, env) {
      const { listTasks } = await import("./tasks");
      return listTasks(env.ctx, a.status).map((t) => `MY-${t.id} [${t.status}] p${t.priority} ${t.title}`).join("\n") || "Empty.";
    },
  },
  {
    caps: ["read"], tags: ["skill", "playbook", "howto"],
    spec: { name: "use_skill", description: "Load a skill playbook (markdown instructions) by name.", parameters: obj({ name: { type: "string" } }, ["name"]) },
    async run(a, env) {
      const { loadSkill } = await import("./forge");
      return loadSkill(env.ctx, a.name);
    },
  },
  {
    caps: ["write"], tags: ["forge", "create tool", "automate", "script", "self-improve"],
    spec: {
      name: "forge_tool",
      description:
        "Create a reusable tool for future sessions, or extend one: read it with tool_source and forge it again under the same name. It is statically checked, run in a sandbox against your examples, and activated only if tests pass and policy/human approves.\n" +
        "Contract: the script gets its args as JSON on stdin, as env vars ARG_<NAME> (e.g. ARG_DIRECTORY), and as positional $1 $2 … in `parameters` order; cwd is the repo root; print the result to stdout and exit 0.\n" +
        "parameters must be a JSON schema: {\"type\":\"object\",\"properties\":{\"directory\":{\"type\":\"string\"}}}.\n" +
        "Example sh code: dir=\"${ARG_DIRECTORY:-.}\"; grep -rc TODO \"$dir\" | grep -v ':0$'\n" +
        "Each example's expect_contains must be text the script really prints for those args — pick something you are sure of (e.g. a file name), not a guessed count.",
      parameters: obj(
        {
          name: { type: "string", description: "snake_case" },
          description: { type: "string" },
          parameters: { type: "object", description: "JSON schema for args" },
          capabilities: { type: "array", items: { type: "string", enum: ["read", "write", "exec", "net"] }, description: "Least privilege." },
          language: { type: "string", enum: ["ts", "sh", "py"] },
          code: { type: "string" },
          examples: { type: "array", items: { type: "object", properties: { args: { type: "object" }, expect_contains: { type: "string" } }, required: ["args", "expect_contains"] } },
        },
        ["name", "description", "parameters", "capabilities", "language", "code", "examples"],
      ),
    },
    async run(a, env) {
      const { forgeTool } = await import("./forge");
      const r = await forgeTool(env.ctx, { ...a, author: `${env.role}:session:${env.sessionId}` });
      if (r.status === "active") env.active.add(r.name); // callable from the next step on
      return JSON.stringify(r, null, 2);
    },
  },
  {
    caps: ["read"], tags: ["forge", "extend tool", "improve tool", "source", "self-improve"],
    spec: { name: "tool_source", description: "Read the code, parameters and tests of a forged tool. Use it before improving one: call forge_tool with the same name and the changed code.", parameters: obj({ name: { type: "string" } }, ["name"]) },
    async run(a, env) {
      const { toolSource } = await import("./forge");
      return toolSource(env.ctx, String(a.name ?? ""));
    },
  },
  {
    core: true, caps: ["write"], tags: ["notify", "insight", "tell user", "alert", "proactive", "surface"],
    spec: {
      name: "ui_notify",
      description: "Proactively tell the human something worth knowing NOW, outside the chat: a risk you found, something broken outside your task, a decision they must make, or a valuable finding. Shows in the dashboard's Insights feed and goes to their notification channels (risk/decision are urgent). Not for routine progress or your final answer. Max 3 per session; duplicates within a day are dropped.",
      parameters: obj({
        title: { type: "string", description: "≤ 80 chars, specific (e.g. 'payments webhook has no signature check')" },
        body: { type: "string", description: "1-4 sentences: what, where (path:line), why it matters, suggested next step" },
        level: { type: "string", enum: ["finding", "tip", "risk", "decision"] },
        files: { type: "array", items: { type: "string" } },
      }, ["title", "body", "level"]),
    },
    async run(a, env) {
      const db = openDb(env.ctx);
      const title = String(a.title ?? "").trim().slice(0, 100);
      if (!title) return "Error: title required";
      const mine = (db.query("SELECT COUNT(*) n FROM events WHERE type='insight' AND json_extract(data,'$.sessionId')=?").get(env.sessionId ?? -1) as any).n;
      if (mine >= 3) return "Not sent: you already surfaced 3 insights this session. Put anything else in your final answer.";
      const dup = db.query("SELECT 1 FROM events WHERE type='insight' AND lower(json_extract(data,'$.title'))=lower(?) AND created_at > unixepoch()-86400").get(title);
      if (dup) return "Not sent: the same insight was surfaced in the last 24h.";
      const level = ["finding", "tip", "risk", "decision"].includes(a.level) ? a.level : "finding";
      emit(db, "insight", { title, body: String(a.body ?? "").slice(0, 1200), level, files: a.files ?? [], sessionId: env.sessionId, taskId: env.taskId, role: env.role });
      return `Surfaced to the human (${level}).`;
    },
  },
  {
    caps: ["write"], tags: ["forge", "skill", "playbook", "document procedure", "self-improve"],
    spec: {
      name: "forge_skill",
      description: "Save a reusable skill: a markdown playbook for a recurring multi-step procedure in this codebase.",
      parameters: obj({ name: { type: "string" }, description: { type: "string" }, body: { type: "string" } }, ["name", "description", "body"]),
    },
    async run(a, env) {
      const { proposeSkill } = await import("./forge");
      return JSON.stringify(proposeSkill(env.ctx, { ...a, author: `${env.role}:session:${env.sessionId}` }));
    },
  },
  {
    caps: ["write"], tags: ["dashboard", "ui", "panel", "chart", "visualize", "report", "theme"],
    spec: {
      name: "ui_update",
      description:
        "Change Meelin's own dashboard (on user request, or proactively when a view would clearly help). Prefer declarative kinds — they render with the dashboard's own polished components:\n" +
        "- stat{source|sql|rows, field, label?, format?: number|percent|ms|tokens|currency, deltaField?, sparkSource?}\n" +
        "- chart{source|sql|rows, type: bar|line|area|donut, label?:'label', value?:'value', format?}\n" +
        "- table{source|sql|rows, columns?:[{key,label,format?:number|percent|ms|date|badge}]}\n" +
        "- markdown{md}  · theme{accent:#hex, density:compact|comfortable}\n" +
        "- html{html}: sandboxed iframe, needs human approval. The design kit is injected: use classes card, grid grid-2/3/4, row, stat(.label/.value), delta up|down, badge ok|warn|bad|info, table.table, progress>i, bar-list, kv, muted, mono and CSS vars (--accent, --text-2, --border…). No external assets, no network. Keep it clean: no emojis as decoration, no gradients, aligned numbers.\n" +
        "Named sources: tasks_by_status, memories_by_kind, sessions_per_day, tokens_per_day, tool_success, docs_by_kind, pending_approvals, recent_failures. sql = read-only SELECT over tasks, memories, sessions, tool_runs, docs, approvals, spans.",
      parameters: obj(
        {
          action: { type: "string", enum: ["upsert", "remove"] },
          id: { type: "string", description: "kebab-case panel id" },
          title: { type: "string" },
          kind: { type: "string", enum: ["markdown", "stat", "table", "chart", "html", "theme"] },
          spec: { type: "object" },
          position: { type: "integer" },
        },
        ["action", "id"],
      ),
    },
    async run(a, env) {
      const { upsertPanel, removePanel } = await import("./ui");
      if (a.action === "remove") { removePanel(env.ctx, a.id); return `Removed panel ${a.id}.`; }
      const r = upsertPanel(env.ctx, { id: a.id, title: a.title ?? a.id, kind: a.kind, spec: a.spec, position: a.position }, `${env.role}:session:${env.sessionId}`);
      return `Panel ${r.id} is ${r.status}. It is live on the dashboard.`;
    },
  },
];

export const OWN = "my_";
/** All tools: built-ins + active forged tools. */
export async function allTools(ctx: Ctx): Promise<Map<string, Tool>> {
  const { forgedTools } = await import("./forge");
  const m = new Map<string, Tool>();
  for (const t of BUILTIN) m.set(t.spec.name, t);
  const { CODE_TOOLS } = await import("./codetools");
  for (const t of CODE_TOOLS) m.set(t.spec.name, t);
  const { GUIDE_TOOL } = await import("./agentsmd");
  m.set(GUIDE_TOOL.spec.name, GUIDE_TOOL);
  // A newer Meelin may bring a built-in with the name of a tool the user already has: theirs stays, as my_<name>.
  const off = ctx.config.agent.disabledTools ?? [];
  for (const t of forgedTools(ctx)) {
    const name = m.has(t.spec.name) ? OWN + t.spec.name : t.spec.name;
    if (!m.has(name) && !off.includes(t.spec.name)) m.set(name, { ...t, spec: { ...t.spec, name } });
  }
  const { mcpTools } = await import("./mcpclient");
  for (const t of mcpTools(ctx)) if (!m.has(t.spec.name)) m.set(t.spec.name, t);
  if (ctx.config.computer.enabled) {
    const { computerTools } = await import("./computer");
    for (const t of computerTools(ctx.config.computer.allowApps)) m.set(t.spec.name, t);
  }
  if (!(await import("./websearch")).webEngine(ctx)) m.delete("web_search");
  for (const n of ctx.config.agent.disabledTools ?? []) m.delete(n);
  return m;
}

export function readonlyFilter(t: Tool) {
  return t.caps.every((c) => c === "read");
}

export { terms };
