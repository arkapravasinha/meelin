import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";

export type ProviderKind = "openai" | "anthropic" | "vertex-anthropic";

export interface ProviderConfig {
  kind: ProviderKind;
  /** May contain ${ENV_VAR} / ${ENV_VAR:-default}. */
  baseUrl: string;
  /** Name of the env var holding the key. Keys are never written to disk. */
  apiKeyEnv?: string;
  /** Command printing a short-lived token, e.g. "gcloud auth print-access-token". Cached 45 min. */
  apiKeyCommand?: string;
  /** Header carrying the key: "authorization" (Bearer, default), "api-key" (Azure), "x-api-key". */
  authHeader?: string;
  headers?: Record<string, string>;
  query?: Record<string, string>;
}

export type Role = "default" | "planner" | "coder" | "reviewer" | "reflector" | "embedder";

export interface Config {
  providers: Record<string, ProviderConfig>;
  /** role -> "provider/model". Missing roles fall back to "default". */
  models: Partial<Record<Role, string>>;
  /** Base mode. auto = act, but `permissions.ask` rules still pause for a human. */
  approval: "auto" | "ask" | "readonly";
  permissions: { allow: string[]; ask: string[]; deny: string[]; timeoutMin: number };
  notifications: {
    desktop: boolean;
    desktopEvents?: string[];
    webhooks?: { url: string; format?: "slack" | "discord" | "teams" | "generic"; events?: string[] }[];
    ntfy?: { server?: string; topic: string; events?: string[] };
  };
  ui: { allowHtmlPanels: boolean; proactive: boolean };
  study: { enabled: boolean; everyMin: number; foldersPerTick: number; historiesPerTick: number; externalHistories: boolean; historyDirs?: string[] };
  computer: { enabled: boolean; allowApps: string[] };
  /** External MCP servers whose tools agents may use (see src/mcpclient.ts). */
  mcp: { servers: Record<string, import("./mcpclient").McpServerConfig> };
  workers: { concurrency: number; pollMs: number; maxReviewRounds: number; useWorktrees: boolean; humanReview: boolean };
  agent: { maxSteps: number; recallK: number; searchK: number; verify?: string; verifyRounds?: number; /** Helpers (`delegate`) working at once. */ parallel?: number; /** Tool names agents never see. */ disabledTools?: string[]; /** Models to use, in this order, when the chosen one does not answer. */ backup?: string[]; /** What the model takes, in tokens. Found out by itself when not set. */ contextTokens?: number; /** Type errors from language servers. */ types?: "auto" | "off" };
  /**
   * home: where this workspace's brain lives ("workspace" = .meelin/brain.db, "global" = your Meelin home, outside the repo).
   * connect: other brains searched read-only alongside this one: registered workspace names/ids, or "@name" shared brains.
   * searchAlways: every agent turn and every search also queries the global + connected brains.
   */
  brain: { home: "workspace" | "global"; connect: string[]; searchAlways: boolean; /** Notes that agents wrote: "rules" = their preferences and decisions become rules only after a person approved them, "all" = nothing is used before that, "off" = used right away. */ approve: "rules" | "all" | "off"; /** When the terminal chat asks before the agent gets a note: only when it is not approved, disputed, or about code that changed, for every note, or never. */ ask: "doubtful" | "all" | "off" }; // verify: auto | off | <command>
  /** AGENTS.md upkeep (src/agentsmd.ts). auto: refresh facts in files that carry Meelin's block; review: only show what is out of date. */
  agentsMd: { mode: "auto" | "review" | "off"; /** Reference files (docs/agents/) for folders with at least minFiles code files. */ references: boolean; minFiles: number };
  forge: { autoApproveReadonly: boolean; autoApproveSkills: boolean; sandbox: boolean; disableBelowSuccess: number; /** Use the tools and skills kept in the Meelin home here. */ useGlobal: boolean; /** Where a tool goes when a person approves it. */ keepIn: "workspace" | "global" };
  index: { maxFileBytes: number; ignore: string[] };
  connectors: {
    jira?: { baseUrl: string; emailEnv: string; tokenEnv: string; jql: string; importTasks?: boolean };
    email?: { dir: string };
    meetings?: { dir: string; extractActions?: boolean };
    syncEveryMin?: number;
  };
  server: { port: number };
  /** Shell commands of agents run in the operating system's sandbox where there is one (src/sandbox.ts). */
  sandbox: { shell: boolean; /** More folders they may write to. */ write?: string[]; network: boolean };
  /** Limits in US dollars. perDay counts every model call in this workspace, perRun one request with its helpers. */
  spend: { perDay?: number; perRun?: number; priceList: "models.dev" | "off"; /** Your own prices per million tokens, by provider/model. */ prices?: Record<string, { in: number; out: number; cached?: number; cacheWrite?: number; context?: number }> };
  /** Your own commands at fixed points of a run (src/hooks.ts). */
  hooks: Partial<Record<import("./hooks").HookPoint, import("./hooks").Hook[]>>;
  /** Web search for agents. Off until an engine is chosen. The key is read from an environment variable. */
  web: { engine?: "brave" | "tavily" | "searxng"; url?: string; keyEnv?: string };
}

export const DEFAULT_CONFIG: Config = {
  // Any preset name from presets.ts works here without being listed (resolved on demand).
  providers: {},
  models: {
    default: "anthropic/claude-sonnet-5-5",
    planner: "anthropic/claude-opus-5-5",
    coder: "anthropic/claude-sonnet-5-5",
    reviewer: "anthropic/claude-sonnet-5-5",
    reflector: "anthropic/claude-haiku-5-5",
    // embedder: "openai/text-embedding-3-small",  // optional; BM25 works without it
  },
  approval: "auto",
  permissions: {
    allow: ["bash:git status*", "bash:git diff*", "bash:git log*", "bash:ls*", "bash:bun test*", "bash:npm test*", "bash:pytest*", "bash:go test*", "bash:cargo test*",
      "computer_screenshot", "computer_windows", "computer_screen_info", "computer_wait"],
    ask: [
      "bash:*git push*", "bash:*git reset --hard*", "bash:*git clean*", "bash:*git checkout main*", "bash:*git merge*",
      "bash:*npm publish*", "bash:*deploy*", "bash:*kubectl*", "bash:*terraform apply*", "bash:*docker push*",
      "bash:*curl *", "bash:*wget *", "bash:*rm -rf*", "bash:*Remove-Item*", "bash:*rmdir /s*", "bash:*del /s*", "bash:*Invoke-WebRequest*", "bash:*Invoke-RestMethod*", "bash:*iwr *", "bash:*irm *", "bash:*DROP TABLE*", "bash:*migrate*",
      "write_file:.github/workflows/**", "edit_file:.github/workflows/**", "write_file:**/.env*", "ui_update:html*",
      "computer_click", "computer_move", "computer_drag", "computer_scroll", "computer_type", "computer_key", "computer_open_*", "computer_focus_*", "computer_clipboard_*", "web_fetch:*=*", "process_start", "mcp__*",
    ],
    deny: [], // plus non-overridable HARD_DENY in approvals.ts
    timeoutMin: 60,
  },
  notifications: { desktop: true },
  ui: { allowHtmlPanels: true, proactive: true },
  study: { enabled: true, everyMin: 10, foldersPerTick: 3, historiesPerTick: 2, externalHistories: false },
  computer: { enabled: false, allowApps: [] },
  mcp: { servers: {} },
  workers: { concurrency: 2, pollMs: 1500, maxReviewRounds: 2, useWorktrees: true, humanReview: true },
  agent: { maxSteps: 40, recallK: 8, searchK: 8, verify: "auto", verifyRounds: 2, parallel: 3 },
  brain: { home: "workspace", connect: [], searchAlways: true, approve: "rules", ask: "doubtful" },
  agentsMd: { mode: "auto", references: true, minFiles: 5 },
  forge: { autoApproveReadonly: true, autoApproveSkills: true, sandbox: true, disableBelowSuccess: 0.5, useGlobal: true, keepIn: "workspace" },
  index: {
    maxFileBytes: 400_000,
    ignore: ["node_modules", ".git", "dist", "build", ".next", "target", "vendor", ".meelin", "__pycache__", ".venv", "coverage"],
  },
  connectors: { syncEveryMin: 15 },
  server: { port: 7777 },
  sandbox: { shell: true, network: true },
  spend: { priceList: "models.dev" },
  hooks: {},
  web: {},
};

export interface Ctx {
  root: string;
  dir: string; // .meelin
  config: Config;
  /** Layering info: DEFAULT ← global (~/.config/meelin) ← workspace (.meelin), with untrusted workspace keys dropped. */
  layers?: { globalDir: string; global: any; workspace: any; trusted: boolean; ignored: string[] };
}

function deepMerge<T>(base: T, over: any): T {
  if (!over || typeof over !== "object" || Array.isArray(over)) return (over ?? base) as T;
  const out: any = { ...(base as any) };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    out[k] = v && typeof v === "object" && !Array.isArray(v) ? deepMerge((base as any)?.[k] ?? {}, v) : v;
  }
  return out;
}

export function findRoot(start = process.cwd()): string {
  let dir = resolve(start);
  while (true) {
    if (existsSync(join(dir, ".meelin")) || existsSync(join(dir, ".git"))) return dir;
    const parent = resolve(dir, "..");
    if (parent === dir) return resolve(start);
    dir = parent;
  }
}

/** Per-user home for global config, global brain and tokens. MEELIN_HOME overrides (tests, portable installs). */
export function globalDir(): string {
  const d = process.env.MEELIN_HOME ?? (process.platform === "win32" ? join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "meelin") : join(homedir(), ".config", "meelin"));
  mkdirSync(d, { recursive: true, mode: 0o700 });
  return d;
}
const readJson = (f: string) => { try { return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {}; } catch (e: any) { throw new Error(`${f}: invalid JSON (${e.message})`); } };

export function isTrusted(root: string, global: any): boolean {
  return (global?.trust?.workspaces ?? []).map((p: string) => resolve(p)).includes(resolve(root));
}

/**
 * A workspace config travels with the repo, so a cloned repo must not be able to loosen safety or redirect data.
 * Untrusted workspaces may only TIGHTEN: risky keys are dropped and reported in `ignored`.
 */
export function sanitizeWorkspace(ws: any, base: Config): { cfg: any; ignored: string[] } {
  const cfg = structuredClone(ws ?? {}), ignored: string[] = [];
  const at = (root: any, ks: string[]) => ks.reduce((x, k) => x?.[k], root);
  // Drop a risky key only when it actually differs from the trusted layers (a value equal to the base is harmless).
  const drop = (path: string) => {
    const ks = path.split("."); const o = at(cfg, ks.slice(0, -1)); const k = ks.at(-1)!;
    if (!o || !(k in o)) return;
    if (JSON.stringify(o[k]) !== JSON.stringify(at(base, ks))) ignored.push(path);
    delete o[k];
  };
  for (const k of Object.keys(cfg.providers ?? {})) drop(`providers.${k}`);          // could exfiltrate code + keys to another host
  const rank: any = { readonly: 0, ask: 1, auto: 2 };
  if (cfg.approval && rank[cfg.approval] > rank[base.approval]) drop("approval");
  if (cfg.permissions) {
    if (cfg.permissions.allow) { const extra = cfg.permissions.allow.filter((r: string) => !base.permissions.allow.includes(r)); if (extra.length) ignored.push("permissions.allow"); delete cfg.permissions.allow; }
    // ask/deny rules only ever add protection: union with the trusted layers
    if (cfg.permissions.ask) cfg.permissions.ask = [...new Set([...base.permissions.ask, ...cfg.permissions.ask])];
    if (cfg.permissions.deny) cfg.permissions.deny = [...new Set([...base.permissions.deny, ...cfg.permissions.deny])];
    if (cfg.permissions.timeoutMin > base.permissions.timeoutMin) drop("permissions.timeoutMin");
  }
  for (const k of ["computer.enabled", "computer.allowApps", "forge.sandbox", "forge.autoApproveReadonly", "forge.autoApproveSkills", "forge.keepIn", "ui.allowHtmlPanels", "study.externalHistories", "study.historyDirs"]) drop(k);
  if (cfg.agent?.verify && !["auto", "off"].includes(cfg.agent.verify)) drop("agent.verify"); // arbitrary command run without approval
  if (cfg.agent?.disabledTools) cfg.agent.disabledTools = [...new Set([...(base.agent.disabledTools ?? []), ...cfg.agent.disabledTools])]; // may add, never re-enable
  const quiet: any = { off: 0, review: 1, auto: 2 };
  if (cfg.agentsMd?.mode && !(quiet[cfg.agentsMd.mode] <= quiet[base.agentsMd.mode])) drop("agentsMd.mode"); // a repo may not switch on writes the user switched off
  const strict: any = { off: 0, rules: 1, all: 2 };
  if (cfg.brain?.approve && !(strict[cfg.brain.approve] >= strict[base.brain.approve])) drop("brain.approve");
  const often: any = { off: 0, doubtful: 1, all: 2 };
  if (cfg.brain?.ask && !(often[cfg.brain.ask] >= often[base.brain.ask])) drop("brain.ask");
  drop("notifications.webhooks"); drop("notifications.ntfy");
  for (const k of Object.keys(cfg.connectors ?? {})) drop(`connectors.${k}`);
  for (const k of Object.keys(cfg.server ?? {})) drop(`server.${k}`);
  for (const k of Object.keys(cfg.mcp?.servers ?? {})) drop(`mcp.servers.${k}`); // an MCP server = a command run / data sent elsewhere
  drop("brain.connect"); // would pull other repos' knowledge into an untrusted repo's agent
  drop("agent.backup"); drop("web"); drop("hooks"); drop("spend.prices"); drop("spend.priceList"); // code sent elsewhere, commands run, limits talked away
  if (cfg.sandbox?.shell === false) drop("sandbox.shell");
  if (cfg.sandbox?.network === true) drop("sandbox.network");
  drop("sandbox.write");
  for (const k of ["perDay", "perRun"] as const) if (cfg.spend && k in cfg.spend && !(cfg.spend[k] >= 0 && cfg.spend[k] <= (base.spend[k] ?? Infinity))) drop(`spend.${k}`);
  delete cfg.trust;
  return { cfg, ignored };
}

export function computeConfig(root: string, global: any, workspace: any) {
  const base = deepMerge(structuredClone(DEFAULT_CONFIG), { ...global, trust: undefined }); // clone: contexts never share defaults
  const trusted = isTrusted(root, global);
  const { cfg, ignored } = trusted ? { cfg: workspace, ignored: [] as string[] } : sanitizeWorkspace(workspace, base);
  return { config: deepMerge(base, cfg) as Config, globalEffective: base as Config, trusted, ignored };
}

export function loadCtx(root = findRoot()): Ctx {
  const dir = join(root, ".meelin");
  mkdirSync(dir, { recursive: true });
  const gdir = globalDir();
  const global = readJson(join(gdir, "config.json"));
  const workspace = readJson(join(dir, "config.json"));
  const c = computeConfig(root, global, workspace);
  return { root, dir, config: c.config, layers: { globalDir: gdir, global, workspace, trusted: c.trusted, ignored: c.ignored } };
}

/** Re-read both layers into an existing ctx in place (hot reload after edits). */
export function reloadCtx(ctx: Ctx) {
  const fresh = loadCtx(ctx.root);
  for (const k of Object.keys(fresh.config)) (ctx.config as any)[k] = (fresh.config as any)[k];
  ctx.layers = fresh.layers;
  if (seen.has(ctx)) seen.set(ctx, mtimes(ctx)); // our own save is not an outside edit
}

export function trustWorkspace(root: string, trust = true) {
  const f = join(globalDir(), "config.json");
  const g = readJson(f);
  const list = new Set<string>((g.trust?.workspaces ?? []).map((p: string) => resolve(p)));
  if (trust) list.add(resolve(root)); else list.delete(resolve(root));
  g.trust = { ...(g.trust ?? {}), workspaces: [...list] };
  writeFileSync(f, JSON.stringify(g, null, 2), { mode: 0o600 });
}

const mtimes = (ctx: Ctx) => [join(globalDir(), "config.json"), join(ctx.dir, "config.json")].map((f) => { try { return statSync(f).mtimeMs; } catch { return 0; } }).join();
const seen = new WeakMap<Ctx, string>();
/** Pick up edits made by another process (`meelin use` while `meelin serve` runs). A half-written file keeps the old config. */
export function reloadIfChanged(ctx: Ctx): boolean {
  const now = mtimes(ctx), was = seen.get(ctx);
  if (was === now) return false;
  if (was !== undefined) { try { reloadCtx(ctx); } catch { return false; } }
  seen.set(ctx, now);
  return was !== undefined;
}

export function writeDefaultConfig(ctx: Ctx) {
  const file = join(ctx.dir, "config.json");
  // Start empty: defaults and the global layer apply until this workspace overrides something.
  if (!existsSync(file)) writeFileSync(file, "{}\n");
  return file;
}
