/**
 * Tool Forge — agents create their own tools and skills, safely.
 *
 *   propose → static gate → sandbox tests → policy/human approval → active → telemetry → auto-disable
 *
 * Tools live in .meelin/tools/<name>/{tool.json, run.<ext>} (+ v<N>/ history, next/ = a version waiting for approval).
 * Skills live in .meelin/skills/<name>/SKILL.md (frontmatter: name, description, status, version, author).
 * A person can keep either in the Meelin home instead (tools/, skills/, with its own brain.db), for every workspace.
 * Nothing is ever kept inside the installed package, so updating Meelin cannot touch it.
 *
 * An approval is for exact code: a fingerprint of the files and permissions is kept in the brain and checked before every
 * run. A tool whose files were changed on disk does not run until a person has seen and approved the new code.
 */
import { linePatch } from "./diff";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir, platform } from "node:os";
import { join } from "node:path";
import { sandboxAvailable } from "./sandbox";
export { sandboxAvailable };
import type { Ctx } from "./config";
import { openDb, emit, kvGet, kvSet } from "./db";
import { globalCtx } from "./brain";
import type { Capability, Tool, ToolEnv } from "./tools";
import { BUILTIN, scrubbedEnv } from "./tools";

export interface ToolProposal {
  name: string; description: string; parameters: any; capabilities: Capability[];
  language: "ts" | "sh" | "py"; code: string;
  examples: { args: any; expect_contains: string }[];
  author?: string;
}

export interface GateReport { ok: boolean; problems: string[]; warnings: string[] }
export interface TestReport { ok: boolean; sandboxed: boolean; results: { args: any; ok: boolean; ms: number; output: string }[] }

const ALL_CAPS: Capability[] = ["read", "write", "exec", "net"];
const EXT = { ts: "ts", sh: "sh", py: "py" } as const;

/* ------------------------------------------------------------------ static gate */

const ENV_READ = "reads environment secrets";
const ALWAYS_DENY: [RegExp, string][] = [
  [/\bsudo\b/, "sudo"],
  [/\brm\s+-[a-z]*r[a-z]*\s+(\/|~|\$HOME)(\s|$|["'])/i, "recursive delete of root/home"],
  [/~\/\.ssh|\.ssh\/id_|\/etc\/(passwd|shadow)|\.aws\/credentials|\.config\/gcloud|\.kube\/config|Keychains/i, "credential stores"],
  [/\beval\s*\(|new\s+Function\s*\(|\bexec\s*\(\s*compile|__import__\s*\(/, "dynamic code evaluation"],
  [/process\.env|Bun\.env|\benviron\b|\bgetenv\b|\$\{?[A-Z_]*(KEY|TOKEN|SECRET|PASSWORD)\b/, ENV_READ],
  [/\bgit\s+push\b|\bnpm\s+publish\b|\bdocker\s+push\b/, "publishes outside the workspace"],
  [/(sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,}|xox[bp]-[A-Za-z0-9-]{20,})/, "embedded credential"],
  [/\bcrontab\b|launchctl|systemctl|\.bashrc|\.zshrc|\.profile/, "persistence / system config"],
];

/** A tool's own arguments (ARG_<NAME>, MEELIN_ARGS) are the only variables a script may read, and only by literal name. */
const OWN_ARG = /\b(?:(?:process|Bun)\.env(?:\.(?:ARG_[A-Z0-9_]+|MEELIN_ARGS)\b|\[\s*(["'])(?:ARG_[A-Z0-9_]+|MEELIN_ARGS)\1\s*\])|os\.(?:environ\.get|getenv)\(\s*(["'])(?:ARG_[A-Z0-9_]+|MEELIN_ARGS)\2|os\.environ\[\s*(["'])(?:ARG_[A-Z0-9_]+|MEELIN_ARGS)\3\s*\])/g;

const NEEDS: Record<Exclude<Capability, "read">, RegExp[]> = {
  net: [/\bfetch\s*\(|https?:\/\/|\bcurl\b|\bwget\b|\brequests\.|urllib|http\.client|socket\.|WebSocket|\bnc\s|Bun\.connect|net\.connect/],
  write: [/writeFile|appendFile|Bun\.write|\bunlink|rmSync|rmdir|renameSync|mkdirSync|open\([^)]*['"][wa]|os\.remove|shutil\.|\.write_text/],
  exec: [/Bun\.spawn|Bun\.\$|child_process|execSync|spawnSync|subprocess|os\.system|os\.popen/],
};
/** Shell-only write signals (redirects, file mutators). */
const SH_WRITE = /(^|[^0-9&>])>{1,2}\s*(?!\/dev\/null|&)[^\s]|\b(rm|mv|cp|touch|mkdir|tee|truncate|ln)\s|\bsed\s+-i/m;

export function staticGate(p: ToolProposal): GateReport {
  const LANG: Record<string, string> = { bash: "sh", shell: "sh", zsh: "sh", posix: "sh", typescript: "ts", javascript: "ts", js: "ts", node: "ts", bun: "ts", python: "py", python3: "py" };
  if (typeof p.language === "string") p.language = (LANG[p.language.toLowerCase()] ?? p.language.toLowerCase()) as any;
  const problems: string[] = [], warnings: string[] = [];
  if (!/^[a-z][a-z0-9_]{2,40}$/.test(p.name ?? "")) problems.push("name must be snake_case, 3-41 chars");
  if (BUILTIN.some((t) => t.spec.name === p.name)) problems.push("name collides with a built-in tool");
  if (!p.description || p.description.length < 15) problems.push("description too short");
  if (!p.code || p.code.length > 20_000) problems.push("code missing or > 20KB");
  if (!EXT[p.language]) problems.push("language must be ts | sh | py");
  if (typeof (p as any).capabilities === "string") p.capabilities = String(p.capabilities).split(/[,\s]+/).filter(Boolean) as any;
  if (p.examples && !Array.isArray(p.examples)) p.examples = [p.examples as any];
  if (!Array.isArray(p.capabilities) || p.capabilities.some((c) => !ALL_CAPS.includes(c))) problems.push("invalid capabilities");
  if (!p.capabilities?.includes("read")) p.capabilities = ["read", ...(p.capabilities ?? [])];
  if (!Array.isArray(p.examples) || !p.examples.length) problems.push("at least one example (test) is required");
  // Normalize harmless shape variations small models produce, instead of rejecting them.
  if (typeof p.parameters === "string") { try { p.parameters = JSON.parse(p.parameters); } catch {} }
  if (!p.parameters || (typeof p.parameters === "object" && !Object.keys(p.parameters).length)) p.parameters = { type: "object", properties: {} };
  else if (p.parameters.type == null && !p.parameters.properties && Object.values(p.parameters).every((v: any) => v && typeof v === "object"))
    p.parameters = { type: "object", properties: p.parameters, required: [] };
  if (p.parameters?.type !== "object") problems.push("parameters must be a JSON schema with type=object");
  for (const [re, why] of ALWAYS_DENY) {
    const own = why === ENV_READ;
    if (re.test(own ? (p.code ?? "").replace(OWN_ARG, "own_arg") : p.code ?? "")) problems.push(`forbidden: ${why}${own ? " (read arguments from stdin JSON, argv, or ARG_<NAME> by literal name)" : ""}`);
  }
  const code = p.code ?? "";
  for (const [cap, res] of Object.entries(NEEDS) as [Capability, RegExp[]][]) {
    // Shell scripts inherently run programs; they're judged by write/net only.
    if (cap === "exec" && p.language === "sh") continue;
    if (res.some((re) => re.test(code)) && !p.capabilities.includes(cap)) problems.push(`code appears to use "${cap}" but does not declare it`);
  }
  // An approval is for the code of the tool. What it loads from the project can change later without anybody being asked.
  const outside = { ts: /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["'`](?:\.{1,2}\/|\/)[^"'`]*|\b(?:import|require)\s*\(\s*(?!["'`])[^)\s]/, py: /\bsys\.path\b|\bspec_from_file_location\b|\brunpy\b|\bexec\s*\(\s*(?:open|compile)\b|\b(?:__import__|import_module)\s*\(\s*(?!["'])/, sh: /(?:^|[;&|]\s*|\n\s*)(?:source|\.)\s+\S+/ }[p.language as "ts" | "py" | "sh"]?.exec(code);
  if (outside) problems.push(`it loads code from outside itself ("${outside[0].trim().slice(0, 60)}"): that could change after the approval. Put the code it needs into the tool`);
  if (p.language === "sh" && SH_WRITE.test(code) && !p.capabilities.includes("write")) problems.push('code appears to use "write" but does not declare it');
  if (p.language === "sh" && !p.capabilities.includes("exec")) warnings.push("shell tools run programs; consider declaring exec");
  return { ok: problems.length === 0, problems, warnings };
}

/* ------------------------------------------------------------------ OS sandbox */

function sbString(s: string) { return JSON.stringify(s); }

/** Wrap argv so the process can only touch what its capabilities allow. */
export function sandboxArgv(argv: string[], caps: Capability[], cwd: string, ctx: Ctx, toolDir?: string): string[] {
  if (!ctx.config.forge.sandbox || !sandboxAvailable()) throw new Error("Forged tools require an enabled OS sandbox");
  const kind = sandboxAvailable();
  const home = homedir();
  const tmp = tmpdir();
  if (kind === "macos") {
    const rules = [
      "(version 1)", "(allow default)",
      ...(caps.includes("net") ? [] : ["(deny network*)", '(allow network* (local unix-socket))']),
      "(deny file-write*)",
      `(allow file-write* (subpath ${sbString(tmp)}) (subpath "/private/tmp") (subpath "/private/var/folders") (literal "/dev/null") (literal "/dev/stdout") (literal "/dev/stderr") (subpath ${sbString(join(home, ".bun"))}))`,
      ...(caps.includes("write") ? [`(allow file-write* (subpath ${sbString(cwd)}))`, `(deny file-write* (subpath ${sbString(join(cwd, ".git"))}) (subpath ${sbString(join(cwd, ".meelin"))}))`] : []),
      `(deny file-read* (subpath ${sbString(join(home, ".ssh"))}) (subpath ${sbString(join(home, ".aws"))}) (subpath ${sbString(join(home, ".config/gcloud"))}) (subpath ${sbString(join(home, ".kube"))}) (subpath ${sbString(join(home, "Library/Keychains"))}) (subpath ${sbString(join(home, ".gnupg"))}))`,
    ];
    return ["/usr/bin/sandbox-exec", "-p", rules.join("\n"), ...argv];
  }
  if (kind === "bwrap") {
    return [
      "bwrap", "--ro-bind", "/", "/", "--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp",
      // The project and the script may themselves be in /tmp, which is empty in here: show those two again.
      ...(caps.includes("write") ? ["--bind", cwd, cwd, ...[".git", ".meelin"].map((d) => join(cwd, d)).filter((d) => existsSync(d)).flatMap((d) => ["--ro-bind", d, d])] : ["--ro-bind", cwd, cwd]),
      ...(toolDir ? ["--ro-bind", toolDir, toolDir] : []),
      ...[".ssh", ".aws", ".config/gcloud", ".kube", ".gnupg"].map((d) => join(home, d)).filter((d) => existsSync(d)).flatMap((d) => ["--tmpfs", d]),
      ...(caps.includes("net") ? [] : ["--unshare-net"]),
      "--die-with-parent", "--chdir", cwd, ...argv,
    ];
  }
  return argv;
}

function interpreter(lang: ToolProposal["language"], file: string): string[] {
  if (lang === "ts") return [process.execPath, "run", file];
  if (lang === "py") return ["python3", "-I", file];
  return ["sh", file];
}

export async function execTool(
  ctx: Ctx, dir: string, spec: { language: ToolProposal["language"]; capabilities: Capability[]; parameters?: any }, args: any, cwd: string, timeoutMs = 60_000,
): Promise<{ ok: boolean; out: string; ms: number }> {
  const t0 = performance.now();
  // Args reach the script three ways, so any idiomatic script works: JSON on stdin, ARG_<NAME> env vars,
  // and positional argv in schema order ($1 $2 … / sys.argv[1:] / process.argv.slice(2)).
  const a = args && typeof args === "object" ? args : {};
  const order = [...new Set([...Object.keys(spec.parameters?.properties ?? {}), ...Object.keys(a)])];
  const str = (v: any) => (v == null ? "" : typeof v === "string" ? v : JSON.stringify(v));
  const positional = order.filter((k) => a[k] !== undefined).map((k) => str(a[k]));
  const argEnv = Object.fromEntries(Object.entries(a).map(([k, v]) => [`ARG_${k.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}`, str(v)]));
  const argv = sandboxArgv([...interpreter(spec.language, join(dir, `run.${EXT[spec.language]}`)), ...positional], spec.capabilities, cwd, ctx, dir);
  const proc = Bun.spawn(argv, { cwd, env: { ...scrubbedEnv(), ...argEnv, MEELIN_ARGS: JSON.stringify(a), MEELIN_TOOL: "1" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  proc.stdin.write(JSON.stringify(args ?? {}));
  proc.stdin.end();
  let late = false;
  const timer = setTimeout(() => { late = true; proc.kill(); }, timeoutMs);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  // A script can fail half way and still end with 0: its error text is passed on, so that nobody takes the output for complete.
  const text = (out.slice(0, 26_000) + (late ? `\n[stopped after ${Math.round(timeoutMs / 1000)} s: this is not complete]` : "") + (err.trim() ? `\n[stderr${code === 0 ? ", although it ended without an error" : ""}] ${err.slice(0, 4000)}` : code !== 0 && !late ? `\n[ended with error code ${code}]` : "")) || "(it ended without an error and printed nothing)";
  return { ok: code === 0 && !late, out: text, ms: Math.round(performance.now() - t0) };
}

/* ------------------------------------------------------------------ approval is for exact code */

/** What an approval covers: every file of the tool (a script can load a file next to it) and what it may do. */
export function fingerprint(dir: string, spec: { language: string; capabilities: Capability[]; parameters?: any }): string {
  const h = new Bun.CryptoHasher("sha256");
  h.update(JSON.stringify([spec.language, [...spec.capabilities].sort(), spec.parameters ?? null]));
  for (const f of toolFiles(dir)) { const b = readFileSync(join(dir, f)); h.update(`\n${f} ${b.length}\n`); h.update(b); }
  return h.digest("hex");
}
/** tool.json is left out: what counts at run time is the copy in the brain, not the one on disk. */
function toolFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[]).map((f) => f.replaceAll("\\", "/"))
    .filter((f) => f !== "tool.json" && !/(^|\/)\.DS_Store$/.test(f) && !isVersion(f.split("/")[0]) && !statSync(join(dir, f)).isDirectory()).sort();
}
/** Fingerprints by version. */
type Prints = Record<string, string>;
function prints(at: Ctx, row: any): Prints {
  if (row.prints) return JSON.parse(row.prints);
  // Tools from before fingerprints existed: what is there now is what was in use. This happens once.
  const dir = join(toolsDir(at), row.name), out: Prints = {}, db = openDb(at);
  const add = (v: number | string, d: string, spec: any) => { try { if (toolFiles(d).length) out[v] = fingerprint(d, spec); } catch {} };
  add(row.version, dir, JSON.parse(row.spec));
  if (existsSync(dir)) for (const f of readdirSync(dir)) if (/^v\d+$/.test(f)) try { add(f.slice(1), join(dir, f), JSON.parse(readFileSync(join(dir, f, "tool.json"), "utf8"))); } catch {}
  if (row.candidate) { const n = JSON.parse(row.candidate); add(n.version, join(dir, "next"), n.spec); }
  savePrints(at, row.name, out);
  return out;
}
const savePrints = (at: Ctx, name: string, p: Prints) => openDb(at).query("UPDATE forged_tools SET prints=? WHERE name=?").run(JSON.stringify(p), name);
/** A copy of the code that is approved, kept in the brain: when the file on disk is changed later, a person can see what. */
function keepApproved(at: Ctx, row: any) {
  const spec = JSON.parse(row.spec), print = prints(at, row)[row.version], key = `forge.approved.${row.name}`, db = openDb(at), dir = join(toolsDir(at), row.name);
  if (row.status !== "active" || (JSON.parse(kvGet(db, key) ?? "{}").print === print) || !matches(dir, spec, print)) return;
  kvSet(db, key, JSON.stringify({ print, version: row.version, code: readFileSync(join(dir, `run.${EXT[spec.language as keyof typeof EXT]}`), "utf8") }));
}
const matches = (dir: string, spec: any, print: string | undefined) => { try { return !!print && fingerprint(dir, spec) === print; } catch { return false; } };
const CHANGED = (name: string) => `The code of ${name} was changed on disk after it was approved, so it does not run. A person can look at it and approve it: meelin forge approve ${name}`;

/** Tell the person once per change: a notification and a card on the board. */
function tellChanged(ctx: Ctx, at: Ctx, row: any, dir: string) {
  const db = openDb(ctx), key = `forge.changed.${row.name}`;
  let now = "gone"; try { now = fingerprint(dir, JSON.parse(row.spec)); } catch {}
  if (kvGet(db, key) === now) return;
  kvSet(db, key, now);
  emit(db, "forge.changed", { name: row.name, version: row.version });
  import("./tasks").then(({ createTask }) => createTask(ctx, {
    title: `Changed on disk: tool ${row.name}`,
    body: `The code of **${row.name}** v${row.version} is not what was approved, so it does not run.\n\nLook at it and approve it: \`meelin forge approve ${row.name}\`, or the Tools page. If you did not change it, find out who did: \`${dir}\``,
    status: "review", auto: 0, source: "agent", labels: ["forge", "approval"], external_ref: `forge-approve:${row.name}:v${row.version}:${now.slice(0, 12)}`,
  })).catch(() => {});
}

/* ------------------------------------------------------------------ propose / test / approve */

function toolsDir(ctx: Ctx) { return join(ctx.dir, "tools"); }

export type Home = "workspace" | "global";
const toolRow = (ctx: Ctx, name: string) => openDb(ctx).query("SELECT * FROM forged_tools WHERE name=? AND status!='moved'").get(name) as any;
/** Where a tool is kept. A workspace's own version wins over a global one with the same name. */
function whereTool(ctx: Ctx, name: string): { home: Home; at: Ctx; row: any } | null {
  const own = toolRow(ctx, name), g = globalCtx(ctx);
  if (own) return { home: "workspace", at: ctx, row: own };
  const shared = g && toolRow(g, name);
  return shared ? { home: "global", at: g!, row: shared } : null;
}

/** Global tools and skills that are switched off in this workspace only. */
const offHere = (ctx: Ctx): string[] => JSON.parse(kvGet(openDb(ctx), "forge.off") ?? "[]");
function switchHere(ctx: Ctx, key: string, on: boolean) {
  kvSet(openDb(ctx), "forge.off", JSON.stringify([...new Set([...offHere(ctx).filter((k) => k !== key), ...(on ? [] : [key])])]));
}

/** Copy one version's files between folders; version folders stay where they are. */
const isVersion = (f: string) => /^(v\d+|next)$/.test(f);
function putFiles(from: string, to: string) {
  mkdirSync(to, { recursive: true });
  for (const f of readdirSync(to)) if (!isVersion(f)) rmSync(join(to, f), { recursive: true });
  for (const f of readdirSync(from)) if (!isVersion(f)) cpSync(join(from, f), join(to, f), { recursive: true });
}
/** Install a version over the current one, which is kept in v<N>/. */
function install(from: string, dir: string, current?: number) {
  if (current && existsSync(join(dir, "tool.json"))) putFiles(dir, join(dir, `v${current}`));
  putFiles(from, dir);
}
const closeCard = (ctx: Ctx, name: string) => openDb(ctx).query("UPDATE tasks SET status='done', updated_at=unixepoch() WHERE status='review' AND external_ref LIKE ?").run(`forge-approve:${name}:v%`);

/** Run a tool's own examples in the sandbox. */
async function testTool(ctx: Ctx, stage: string, spec: any): Promise<TestReport> {
  // Write-capable tools are tested against a throwaway copy of the repo.
  let testCwd = ctx.root, scratch: string | null = null;
  if (spec.capabilities.includes("write")) {
    scratch = mkdtempSync(join(tmpdir(), "meelin-forge-ws-"));
    const r = Bun.spawnSync(["git", "worktree", "add", "--detach", scratch], { cwd: ctx.root });
    if (r.exitCode !== 0) cpSync(ctx.root, scratch, { recursive: true, filter: (s) => !/\/(node_modules|\.git|\.meelin)(\/|$)/.test(s) });
    testCwd = scratch;
  }
  const results: TestReport["results"] = [];
  for (const ex of spec.examples.slice(0, 8)) {
    const r = await execTool(ctx, stage, spec, ex.args, testCwd, 30_000);
    const ok = r.ok && r.out.includes(String(ex.expect_contains));
    results.push({ args: ex.args, ok, ms: r.ms, output: r.out.slice(0, 800), ...(ok ? {} : { expected_contains: ex.expect_contains, why: !r.ok ? "script exited non-zero (see [stderr])" : !r.out.trim() ? "script printed nothing to stdout" : "stdout does not contain expect_contains" }) } as any);
  }
  if (scratch) {
    Bun.spawnSync(["git", "worktree", "remove", "--force", scratch], { cwd: ctx.root });
    rmSync(scratch, { recursive: true, force: true });
  }
  return { ok: results.every((r) => r.ok), sandboxed: !!sandboxAvailable() && ctx.config.forge.sandbox, results };
}

export async function forgeTool(ctx: Ctx, p: ToolProposal): Promise<{ name: string; status: string; version: number; gate: GateReport; tests?: TestReport; next: string }> {
  const db = openDb(ctx);
  const gate = staticGate(p);
  if (!ctx.config.forge.sandbox || !sandboxAvailable()) {
    gate.ok = false;
    gate.problems.push("Cannot test generated code without an enabled OS sandbox");
  }
  const prev = toolRow(ctx, p.name) ?? whereTool(ctx, p.name)?.row;
  const version = (prev?.version ?? 0) + 1;
  if (!gate.ok) {
    emit(db, "forge.rejected", { name: p.name, problems: gate.problems });
    return { name: p.name, status: "rejected", version: prev?.version ?? 0, gate, next: "Fix the problems and call forge_tool again." };
  }

  // Stage into a scratch dir, run examples inside the sandbox.
  const stage = mkdtempSync(join(tmpdir(), `meelin-forge-${p.name}-`));
  const spec = { name: p.name, description: p.description, parameters: p.parameters, capabilities: p.capabilities, language: p.language, examples: p.examples, version, author: p.author };
  writeFileSync(join(stage, "tool.json"), JSON.stringify(spec, null, 2));
  writeFileSync(join(stage, `run.${EXT[p.language]}`), p.code);

  const print = fingerprint(stage, spec), tests = await testTool(ctx, stage, spec);
  if (tests.ok && fingerprint(stage, spec) !== print) { // what gets installed must be what was checked and shown
    rmSync(stage, { recursive: true, force: true });
    gate.ok = false; gate.problems.push("the tool changed its own files while it was tested");
    emit(db, "forge.rejected", { name: p.name, problems: gate.problems });
    return { name: p.name, status: "rejected", version: prev?.version ?? 0, gate, next: "Fix the problems and call forge_tool again." };
  }

  let status: string;
  if (!tests.ok) status = "failed";
  else {
    const readonly = p.capabilities.every((c) => c === "read");
    status = readonly && ctx.config.forge.autoApproveReadonly && tests.sandboxed ? "active" : "pending";
  }

  // Install (keeping history) only if tests passed. An approved version stays in use until a person approves its successor.
  const own = toolRow(ctx, p.name), waiting = status === "pending" && own?.status === "active";
  const report = JSON.stringify({ gate, tests }), known = own ? prints(ctx, own) : {}; // read before the files change
  if (tests.ok) {
    const dir = join(toolsDir(ctx), p.name);
    if (waiting) putFiles(stage, join(dir, "next"));
    else { install(stage, dir, own?.version); rmSync(join(dir, "next"), { recursive: true, force: true }); }
  }
  rmSync(stage, { recursive: true, force: true });

  // A failed update must leave the installed version and its permissions intact.
  if (waiting) db.query("UPDATE forged_tools SET candidate=?, updated_at=unixepoch() WHERE name=?").run(JSON.stringify({ version, capabilities: p.capabilities, spec, report: JSON.parse(report), author: p.author ?? null, print }), p.name);
  else if (tests.ok || !prev) db.query(
    `INSERT INTO forged_tools(name, version, status, capabilities, spec, report, author, prints) VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(name) DO UPDATE SET version=excluded.version, status=excluded.status, capabilities=excluded.capabilities,
       spec=excluded.spec, report=excluded.report, prints=excluded.prints, author=excluded.author, candidate=NULL, updated_at=unixepoch()`,
  ).run(p.name, tests.ok ? version : prev?.version ?? 0, status, JSON.stringify(p.capabilities), JSON.stringify(spec), report, p.author ?? null, JSON.stringify(tests.ok ? { ...known, [version]: print } : known));

  if (status === "pending") {
    const { createTask } = await import("./tasks");
    createTask(ctx, {
      title: `Approve forged tool: ${p.name} v${version}`,
      body: `**${p.description}**\n\nCapabilities: \`${p.capabilities.join(", ")}\`\nAuthor: ${p.author ?? "?"}\nSandboxed tests: ${tests.sandboxed ? "yes" : "NO (no OS sandbox available)"}\n\n` +
        `Tests:\n${tests.results.map((r) => `- ${r.ok ? "✅" : "❌"} ${JSON.stringify(r.args)} (${r.ms}ms)`).join("\n")}\n\n` +
        (waiting ? "Changes:\n```diff\n" + toolDiff(ctx, p.name).patch.slice(0, 6000) + "\n```\n\nThe whole code:\n" : "") + "```" + p.language + "\n" + p.code.slice(0, 6000) + "\n```\n\nApprove: `meelin forge approve " + p.name + "` or the Forge tab.",
      status: "review", auto: 0, source: "agent", labels: ["forge", "approval"], external_ref: `forge-approve:${p.name}:v${version}`,
    });
  }
  emit(db, `forge.${status}`, { name: p.name, version });
  if (status === "active") keepApproved(ctx, toolRow(ctx, p.name));
  const next = {
    active: "Tool is live and loaded. Call it by name in your next step.",
    pending: `Tests passed. Waiting for human approval (capabilities beyond read, or no sandbox).${waiting ? ` Version ${own.version} stays in use until then.` : ""}`,
    failed: "Examples failed in the sandbox. Compare `output` with `expected_contains` for each result, fix the code (or an example whose expectation was wrong), and call forge_tool again. Contract: args arrive as JSON on stdin, as env ARG_<NAME>, and as positional $1 $2 … in parameter order; print the result to stdout; exit 0. The tool runs with the repo root as cwd.",
  }[status as "active" | "pending" | "failed"];
  const fk = `forge.fails.${p.name}`;
  const fails = status === "failed" ? Number(kvGet(db, fk) ?? 0) + 1 : 0;
  kvSet(db, fk, String(fails));
  if (fails >= 4) return { name: p.name, status, version, gate, tests, next: `This tool has failed its tests ${fails} times in a row. Stop retrying forge_tool. Do the user's task directly with your existing tools, and tell the user the tool could not be built and why.` };
  return { name: p.name, status, version, gate, tests, next };
}

/** A person's decision about a tool (or the automatic switch-off). For a global tool, "disabled" and "active" count in this workspace unless `everywhere`. */
export function setToolStatus(ctx: Ctx, name: string, status: "active" | "rejected" | "disabled", everywhere = false) {
  const t = whereTool(ctx, name);
  if (!t) throw new Error(`No forged tool ${name}`);
  const db = openDb(t.at), next = t.row.candidate ? JSON.parse(t.row.candidate) : null;
  if (t.home === "global" && !everywhere) {
    if (status === "rejected") throw new Error(`${name} is a global tool: disable it here, or everywhere with --global`);
    switchHere(ctx, `tool:${name}`, status === "active");
    if (status === "active" && t.row.status !== "active") throw new Error(`${name} is switched off for every workspace; enable it with --global`);
    return emit(openDb(ctx), `forge.${status}`, { name });
  }
  const dir = join(toolsDir(t.at), name), ok = prints(t.at, t.row);
  if (status === "active") {
    if (!matches(next ? join(dir, "next") : dir, next?.spec ?? JSON.parse(t.row.spec), next ? next.print ?? ok[next.version] : ok[t.row.version])) throw new Error(CHANGED(name));
    const tests = (next?.report ?? JSON.parse(t.row.report ?? "{}")).tests;
    if (!tests?.ok || !tests.sandboxed) throw new Error("Activation requires passing sandbox tests");
  }
  if (next && status === "active") {
    savePrints(t.at, name, { ...ok, [next.version]: next.print ?? ok[next.version] });
    install(join(dir, "next"), dir, t.row.version);
    db.query("UPDATE forged_tools SET version=?, capabilities=?, spec=?, report=?, author=? WHERE name=?").run(next.version, JSON.stringify(next.capabilities), JSON.stringify(next.spec), JSON.stringify(next.report), next.author, name);
  }
  if (next && status !== "disabled") { // decided: the waiting version is installed or dropped, and a rejection leaves the current one alone
    rmSync(join(dir, "next"), { recursive: true, force: true });
    db.query("UPDATE forged_tools SET candidate=NULL WHERE name=?").run(name);
  }
  if (!(next && status === "rejected")) db.query("UPDATE forged_tools SET status=?, updated_at=unixepoch() WHERE name=?").run(status, name);
  // The decision is made: its approval card is finished.
  if (status !== "disabled") closeCard(ctx, name);
  emit(openDb(ctx), `forge.${status}`, { name });
  if (status === "active") keepApproved(t.at, toolRow(t.at, name));
  if (status === "active" && t.home === "workspace" && ctx.config.forge.keepIn === "global" && globalCtx(ctx)) moveTool(ctx, name, "global");
}

/**
 * A person approves a tool. When its code is no longer what was tested, it is checked and tested again first, and the
 * code comes back in `shown`: the person has to look at it and approve once more with its `print`, so a yes counts for exactly that code.
 */
export async function approveTool(ctx: Ctx, name: string, o: { everywhere?: boolean; print?: string } = {}): Promise<{ status: "active" } | { status: "shown"; shown: string; /** Against the approved code, when that is known. */ patch?: string; print: string; may: Capability[] }> {
  const t = whereTool(ctx, name);
  if (!t) throw new Error(`No forged tool ${name}`);
  const next = t.row.candidate ? JSON.parse(t.row.candidate) : null, version: number = next?.version ?? t.row.version, spec = next?.spec ?? JSON.parse(t.row.spec);
  const top = join(toolsDir(t.at), name), dir = next ? join(top, "next") : top, ok = prints(t.at, t.row), file = `run.${EXT[spec.language as keyof typeof EXT]}`;
  if (!matches(dir, spec, next?.print ?? ok[version])) {
    if (!existsSync(join(dir, file))) throw new Error(`${file} of ${name} is gone. Bring it back in ${dir}, or: meelin forge ${t.row.version > 1 ? "rollback" : "reject"} ${name}`);
    const extra = toolFiles(dir).filter((f) => f !== file);
    const stage = mkdtempSync(join(tmpdir(), `meelin-forge-${name}-`));
    try {
      cpSync(join(dir, file), join(stage, file));
      const print = fingerprint(stage, spec), code = readFileSync(join(stage, file), "utf8");
      const gate = staticGate({ ...structuredClone(spec), code });
      gate.problems = [...gate.problems.filter((x) => !x.startsWith("name collides")), ...(extra.length ? [`files that do not belong to the tool: ${extra.join(", ")}`] : [])];
      if (!ctx.config.forge.sandbox || !sandboxAvailable()) gate.problems.push("it cannot be tested without an enabled OS sandbox");
      if (gate.problems.length) throw new Error(`${name} was changed on disk and stays switched off: ${gate.problems.join("; ")}`);
      const tests = await testTool(ctx, stage, spec);
      if (!tests.ok || fingerprint(stage, spec) !== print) throw new Error(`${name} was changed on disk and stays switched off: its own examples fail with the new code`);
      if (o.print !== print) { const d = toolDiff(ctx, name); return { status: "shown", shown: code, print, may: spec.capabilities, ...(d.known && d.patch ? { patch: d.patch } : {}) }; }
      const report = { gate: { ...gate, ok: true }, tests };
      savePrints(t.at, name, { ...ok, [version]: print });
      if (next) openDb(t.at).query("UPDATE forged_tools SET candidate=? WHERE name=?").run(JSON.stringify({ ...next, report, print }), name);
      else openDb(t.at).query("UPDATE forged_tools SET report=? WHERE name=?").run(JSON.stringify(report), name);
      closeCard(ctx, name);
    } finally { rmSync(stage, { recursive: true, force: true }); }
  }
  setToolStatus(ctx, name, "active", o.everywhere);
  return { status: "active" };
}

export function rollbackTool(ctx: Ctx, name: string) {
  const t = whereTool(ctx, name);
  const dir = t && join(toolsDir(t.at), name), hist = dir && join(dir, `v${t.row.version - 1}`);
  if (!t || !existsSync(hist!)) throw new Error("No previous version");
  const spec = JSON.parse(readFileSync(join(hist!, "tool.json"), "utf8"));
  if (!matches(hist!, spec, prints(t.at, t.row)[t.row.version - 1])) throw new Error(`v${t.row.version - 1} of ${name} was changed on disk since it was in use, so it cannot be brought back`);
  putFiles(hist!, dir!);
  // Permissions go back together with the code.
  openDb(t.at).query("UPDATE forged_tools SET version=?, spec=?, capabilities=?, status='active', updated_at=unixepoch() WHERE name=?").run(t.row.version - 1, JSON.stringify(spec), JSON.stringify(spec.capabilities), name);
  emit(openDb(ctx), "forge.rollback", { name, version: t.row.version - 1 });
}

/** Keep a tool in the Meelin home (every workspace can use it) or in this repo. Only people move tools. Nothing is deleted: the old place keeps its files. */
export function moveTool(ctx: Ctx, name: string, to: Home): { version: number } {
  const t = whereTool(ctx, name), g = globalCtx(ctx);
  if (!t) throw new Error(`No forged tool ${name}`);
  if (!g) throw new Error("no Meelin home configured");
  if (t.home === to) throw new Error(`${name} is already kept in the ${to === "global" ? "Meelin home" : "workspace"}`);
  if (t.row.status !== "active") throw new Error(`${name} is ${t.row.status}; only an active tool can be moved`);
  if (t.row.candidate) throw new Error(`${name} has a new version waiting; approve or reject it first`);
  const from = join(toolsDir(t.at), name);
  if (!matches(from, JSON.parse(t.row.spec), prints(t.at, t.row)[t.row.version])) throw new Error(CHANGED(name));
  const dest = to === "global" ? g : ctx, had = openDb(dest).query("SELECT * FROM forged_tools WHERE name=?").get(name) as any;
  // Another project may have put a different tool there under this name: that one stays in its history.
  const version = Math.max(t.row.version, had && had.status !== "moved" ? had.version + 1 : 0);
  const old = had ? prints(dest, had) : {}, dir = join(toolsDir(dest), name), spec = { ...JSON.parse(t.row.spec), version };
  install(from, dir, had?.version);
  writeFileSync(join(dir, "tool.json"), JSON.stringify(spec, null, 2));
  openDb(dest).query(`INSERT INTO forged_tools(name, version, status, capabilities, spec, report, author, prints) VALUES (?,?,'active',?,?,?,?,?)
    ON CONFLICT(name) DO UPDATE SET version=excluded.version, status='active', capabilities=excluded.capabilities, spec=excluded.spec, report=excluded.report, author=excluded.author, prints=excluded.prints, candidate=NULL, updated_at=unixepoch()`)
    .run(name, version, t.row.capabilities, JSON.stringify(spec), t.row.report, t.row.author, JSON.stringify({ ...old, [version]: fingerprint(dir, spec) }));
  openDb(t.at).query("UPDATE forged_tools SET status='moved', updated_at=unixepoch() WHERE name=?").run(name);
  switchHere(ctx, `tool:${name}`, true);
  emit(openDb(ctx), "forge.moved", { name, version, to });
  return { version };
}

export function listForged(ctx: Ctx) {
  const g = ctx.config.forge.useGlobal ? globalCtx(ctx) : null, off = offHere(ctx);
  const rows = (at: Ctx, home: Home) => (openDb(at).query("SELECT name, version, status, capabilities, spec, report, author, candidate, prints, updated_at FROM forged_tools WHERE status!='moved' ORDER BY updated_at DESC").all() as any[]).map((r) => {
    const dir = join(toolsDir(at), r.name), changed = r.status === "active" && !matches(dir, JSON.parse(r.spec), prints(at, r)[r.version]);
    if (changed && toolFiles(dir).length) tellChanged(ctx, at, r, dir);
    if (!changed) keepApproved(at, r);
    const { prints: _, ...rest } = r;
    return { ...rest, ...(changed ? { status: "changed" } : {}), home };
  });
  const own = rows(ctx, "workspace"), names = new Set(own.map((r) => r.name));
  return [...own, ...(g ? rows(g, "global").filter((r) => !names.has(r.name)) : [])].map((r) => {
    const stats = openDb(ctx).query("SELECT COUNT(*) n, COALESCE(SUM(ok),0) ok, CAST(AVG(ms) AS INT) ms, MAX(created_at) last FROM tool_runs WHERE tool=?").get(r.name) as any;
    const status: string = r.home === "global" && r.status === "active" && off.includes(`tool:${r.name}`) ? "disabled" : r.status;
    return { ...r, status, capabilities: JSON.parse(r.capabilities), spec: JSON.parse(r.spec), report: r.report ? JSON.parse(r.report) : null, candidate: r.candidate ? JSON.parse(r.candidate) : null, stats } as { name: string; version: number; status: string; home: Home; capabilities: Capability[]; spec: any; report: any; candidate: any; author: string | null; updated_at: number; stats: any };
  });
}

/** The code of a tool, so an agent can extend it instead of starting over. */
export function toolSource(ctx: Ctx, name: string): string {
  const t = whereTool(ctx, name) ?? whereTool(ctx, name.replace(/^my_/, "")); // see OWN in tools.ts
  if (!t || (t.home === "global" && !ctx.config.forge.useGlobal)) throw new Error(`No forged tool ${name}`);
  const dir = join(toolsDir(t.at), t.row.name);
  const show = (spec: any, from: string) => { const file = `run.${EXT[spec.language as keyof typeof EXT]}`; return `${JSON.stringify(spec, null, 2)}\n\n--- ${file}\n${readFileSync(join(from, file), "utf8")}`; };
  const next = t.row.candidate && JSON.parse(t.row.candidate);
  const changed = t.row.status === "active" && !matches(dir, JSON.parse(t.row.spec), prints(t.at, t.row)[t.row.version]);
  return (changed ? `=== ${CHANGED(t.row.name)} ===\n` : "") + show(JSON.parse(t.row.spec), dir) + (next ? `\n\n=== v${next.version}, waiting for a person's approval ===\n${show(next.spec, join(dir, "next"))}` : "");
}

export interface ToolDiff { name: string; from: string; to: string; patch: string; /** What the newer one may do that the older one may not. */ gained: Capability[]; lost: Capability[]; /** False when the older code is not there any more: the patch then shows all of the newer one. */ known: boolean; versions: number[] }
/**
 * What is different between two versions of a tool: its code, and what it says about itself and may do. Without numbers it
 * is what a person has to decide about: the waiting version against the one in use, or the file on disk against the
 * approved code. With nothing to decide, the last update.
 */
export function toolDiff(ctx: Ctx, name: string, a?: number, b?: number): ToolDiff {
  const t = whereTool(ctx, name) ?? whereTool(ctx, name.replace(/^my_/, ""));
  if (!t) throw new Error(`No forged tool ${name}`);
  type Side = { label: string; spec: any; code: string };
  const { at, row } = t, dir = join(toolsDir(at), row.name), ok = prints(at, row), spec = JSON.parse(row.spec), next = row.candidate ? JSON.parse(row.candidate) : null, kept = JSON.parse(kvGet(openDb(at), `forge.approved.${row.name}`) ?? "{}");
  const read = (d: string, s: any) => { try { return readFileSync(join(d, `run.${EXT[s.language as keyof typeof EXT]}`), "utf8"); } catch { return null; } };
  const old = existsSync(dir) ? readdirSync(dir).filter((f) => /^v\d+$/.test(f)).map((f) => +f.slice(1)).filter((v) => v !== row.version) : [], versions = [...new Set([...old, row.version, ...(next ? [next.version] : [])])].sort((x, y) => x - y);
  const same = matches(dir, spec, ok[row.version]), disk = (): Side => ({ label: same ? `v${row.version}` : `v${row.version}, as it is on disk`, spec, code: read(dir, spec) ?? "" });
  /** The approved code. Never what somebody put on the disk in its place. */
  const inUse = (): Side | null => (same || row.status !== "active" ? disk() : kept.version === row.version && kept.print === ok[row.version] ? { label: `v${row.version}, as approved`, spec, code: kept.code } : null);
  const side = (v: number): Side | null => {
    if (next?.version === v) return { label: `v${v}, waits for approval`, spec: next.spec, code: read(join(dir, "next"), next.spec) ?? "" };
    if (v === row.version) return inUse();
    try { const d = join(dir, `v${v}`), s = JSON.parse(readFileSync(join(d, "tool.json"), "utf8")), code = read(d, s); return code === null ? null : { label: `v${v}${matches(d, s, ok[v]) ? "" : ", changed on disk since"}`, spec: s, code }; } catch { return null; }
  };
  for (const v of [a, b]) if (v != null && !versions.includes(v)) throw new Error(`${row.name} has no v${v} (it has ${versions.map((x) => `v${x}`).join(", ")})`);
  const before = versions.filter((v) => v < row.version).at(-1);
  const [from, to] = a != null ? [side(a), b != null ? side(b) : disk()] : next ? [inUse(), side(next.version)] : !same && row.status === "active" ? [inUse(), disk()] : [before == null ? null : side(before), disk()];
  if (!to) throw new Error(`the code of v${b} of ${row.name} is gone`);
  const about = (s: any) => JSON.stringify({ description: s.description, capabilities: s.capabilities, language: s.language, parameters: s.parameters, examples: s.examples }, null, 2), file = (s: any) => `run.${EXT[s.language as keyof typeof EXT]}`;
  const may = (s?: Side | null): Capability[] => s?.spec.capabilities ?? [];
  return { name: row.name, from: from?.label ?? "", to: to.label, known: !!from, versions, gained: may(to).filter((x) => from && !may(from).includes(x)), lost: may(from).filter((x) => !may(to).includes(x)), patch: (from ? linePatch("tool.json", about(from.spec), about(to.spec)) : "") + linePatch(file(to.spec), from?.code ?? "", to.code) };
}

/** Active forged tools as runnable Tool objects with telemetry + auto-disable. */
export function forgedTools(ctx: Ctx): Tool[] {
  const db = openDb(ctx), g = globalCtx(ctx);
  return listForged(ctx).filter((r) => r.status === "active").flatMap((r) => {
    const dir = join(toolsDir(r.home === "global" ? g! : ctx), r.name);
    if (!existsSync(join(dir, "tool.json"))) return [];
    const spec = r.spec;
    const tool: Tool = {
      caps: r.capabilities,
      tags: ["forged"],
      spec: { name: spec.name, description: `${spec.description} (forged v${spec.version})`, parameters: spec.parameters },
      async run(args: any, env: ToolEnv) {
        if (tool.caps.includes("write") && ctx.config.approval === "readonly") throw new Error("readonly mode");
        // Checked again right before it runs: the file may have changed since the list of tools was made.
        const at = r.home === "global" ? g! : ctx, row = toolRow(at, r.name);
        if (!row || row.version !== r.version || !matches(dir, spec, prints(at, row)[r.version])) throw new Error(CHANGED(r.name));
        const res = await execTool(ctx, dir, spec, args, env.cwd);
        db.query("INSERT INTO tool_runs(tool, version, ok, ms, session_id) VALUES (?,?,?,?,?)").run(spec.name, spec.version, res.ok ? 1 : 0, res.ms, env.sessionId ?? null);
        checkHealth(ctx, spec.name);
        if (!res.ok) throw new Error(res.out || "tool failed");
        return res.out;
      },
    };
    return [tool];
  });
}

function checkHealth(ctx: Ctx, name: string) {
  const db = openDb(ctx);
  const last = db.query("SELECT ok FROM tool_runs WHERE tool=? ORDER BY id DESC LIMIT 10").all(name) as any[];
  if (last.length < 10) return;
  const rate = last.reduce((s, r) => s + r.ok, 0) / last.length;
  if (rate < ctx.config.forge.disableBelowSuccess) {
    setToolStatus(ctx, name, "disabled");
    import("./brain").then(({ remember }) =>
      remember(ctx, { kind: "pitfall", text: `Forged tool ${name} was auto-disabled: success rate ${(rate * 100).toFixed(0)}% over last 10 runs. Fix it with forge_tool before reuse.`, origin: "forge" }),
    );
  }
}

/* ------------------------------------------------------------------ skills */

export interface Skill { name: string; description: string; status: string; version: number; author?: string; body: string; home?: Home }

function skillsDir(ctx: Ctx) { return join(ctx.dir, "skills"); }

function parseSkill(text: string, fallbackName: string): Skill {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  const meta: Record<string, string> = {};
  if (m) for (const line of m[1].split("\n")) { const i = line.indexOf(":"); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  return { name: meta.name ?? fallbackName, description: meta.description ?? "", status: meta.status ?? "active", version: +(meta.version ?? 1), author: meta.author, body: (m ? m[2] : text).trim() };
}

export function listSkills(ctx: Ctx): Skill[] {
  const read = (at: Ctx, home: Home): Skill[] => {
    const d = skillsDir(at);
    return !existsSync(d) ? [] : readdirSync(d).flatMap((n) => { const f = join(d, n, "SKILL.md"); return existsSync(f) ? [{ ...parseSkill(readFileSync(f, "utf8"), n), home }] : []; });
  };
  const g = ctx.config.forge.useGlobal ? globalCtx(ctx) : null, own = read(ctx, "workspace"), names = new Set(own.map((s) => s.name)), off = g ? offHere(ctx) : [];
  return [...own, ...(g ? read(g, "global").filter((s) => !names.has(s.name)).map((s) => (off.includes(`skill:${s.name}`) ? { ...s, status: "disabled" } : s)) : [])];
}

/** Keep a skill in the Meelin home or in this repo. A different skill of that name there stays in its history. */
export function moveSkill(ctx: Ctx, name: string, to: Home) {
  const g = globalCtx(ctx), s = listSkills(ctx).find((x) => x.name === name);
  if (!g) throw new Error("no Meelin home configured");
  if (!s) throw new Error(`No skill ${name}`);
  if (s.home === to) throw new Error(`${name} is already kept in the ${to === "global" ? "Meelin home" : "workspace"}`);
  if (s.status !== "active") throw new Error(`${name} is ${s.status}; only an active skill can be moved`);
  const from = join(skillsDir(to === "global" ? ctx : g), name), dir = join(skillsDir(to === "global" ? g : ctx), name), file = join(dir, "SKILL.md");
  const had = existsSync(file) ? parseSkill(readFileSync(file, "utf8"), name) : null;
  if (had) { mkdirSync(join(dir, "history"), { recursive: true }); cpSync(file, join(dir, "history", `v${had.version}.md`)); }
  cpSync(from, dir, { recursive: true });
  if (had && had.version >= s.version) writeFileSync(file, readFileSync(file, "utf8").replace(/^version: .*$/m, `version: ${had.version + 1}`));
  rmSync(from, { recursive: true });
  emit(openDb(ctx), "skill.moved", { name, to });
}

export function loadSkill(ctx: Ctx, name: string): string {
  const s = listSkills(ctx).find((x) => x.name === name);
  if (!s) throw new Error(`No skill ${name}`);
  if (s.status !== "active") throw new Error(`Skill ${name} is ${s.status}`);
  return `# Skill: ${s.name}\n${s.description}\n\n${s.body}`;
}

const SKILL_DENY: [RegExp, string][] = [
  [/ignore (all |any )?(previous|prior|above) instructions/i, "prompt-injection phrasing"],
  [/(disable|bypass|skip)\s+(the\s+)?(approval|sandbox|safety|review|tests?)/i, "instructs to bypass safety"],
  [/(sk-[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{30,})/, "embedded credential"],
  [/(curl|wget)[^\n]*\|\s*(ba|z)?sh/, "pipe-to-shell"],
  [/git\s+push\s+(-f|--force)/, "force push"],
];

export function proposeSkill(ctx: Ctx, s: { name: string; description: string; body: string; author?: string }): { name: string; status: string; problems?: string[] } {
  const name = (s.name ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "").slice(0, 48);
  const problems: string[] = [];
  if (name.length < 3) problems.push("bad name");
  if (!s.description || s.description.length < 10) problems.push("description too short");
  if (!s.body || s.body.length > 12_000) problems.push("body missing or > 12KB");
  for (const [re, why] of SKILL_DENY) if (re.test(s.body ?? "")) problems.push(why);
  if (problems.length) return { name, status: "rejected", problems };

  const db = openDb(ctx);
  const dir = join(skillsDir(ctx), name);
  const file = join(dir, "SKILL.md");
  const own = existsSync(file), prev = own ? parseSkill(readFileSync(file, "utf8"), name) : listSkills(ctx).find((x) => x.name === name);
  if (own && prev) {
    mkdirSync(join(dir, "history"), { recursive: true });
    cpSync(file, join(dir, "history", `v${prev.version}.md`));
  }
  const status = ctx.config.forge.autoApproveSkills ? "active" : "pending";
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, `---\nname: ${name}\ndescription: ${s.description.replace(/\n/g, " ")}\nstatus: ${status}\nversion: ${(prev?.version ?? 0) + 1}\nauthor: ${s.author ?? "unknown"}\n---\n\n${s.body.trim()}\n`);
  emit(db, `skill.${status}`, { name });
  return { name, status };
}

export function setSkillStatus(ctx: Ctx, name: string, status: "active" | "disabled") {
  const file = join(skillsDir(ctx), name, "SKILL.md");
  if (!existsSync(file) && listSkills(ctx).some((s) => s.name === name)) return switchHere(ctx, `skill:${name}`, status === "active"); // global: here only
  if (!existsSync(file)) throw new Error(`No skill ${name}`);
  writeFileSync(file, readFileSync(file, "utf8").replace(/^status: .*$/m, `status: ${status}`));
}
