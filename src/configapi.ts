/**
 * Config management for the dashboard: view, validate, diff, flag security-weakening changes, save (audited),
 * hot-reload into the running process, import/export a shareable file. Secrets are never part of config:
 * providers reference env var NAMES or token commands only, so exported configs are safe to share.
 */
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_CONFIG, computeConfig, reloadCtx, globalDir, trustWorkspace, type Config, type Ctx, type Role } from "./config";
import { openDb, emit, kvGet, kvSet } from "./db";
import { PRESETS } from "./presets";
import { HOOK_POINTS } from "./hooks";

export type Scope = "global" | "workspace";

/** Leaf-level patch: only keys whose value differs from `base` (arrays are leaves). */
export function patchOf(base: any, next: any): any {
  const out: any = {};
  for (const k of Object.keys(next ?? {})) {
    const b = base?.[k], n = next[k];
    if (n && typeof n === "object" && !Array.isArray(n)) { const sub = patchOf(b ?? {}, n); if (Object.keys(sub).length) out[k] = sub; }
    else if (JSON.stringify(b) !== JSON.stringify(n)) out[k] = n;
  }
  return out;
}
function leafPaths(o: any, pre = ""): string[] {
  return Object.entries(o ?? {}).filter(([, v]) => v !== undefined).flatMap(([k, v]) => (v && typeof v === "object" && !Array.isArray(v) ? leafPaths(v, `${pre}${k}.`) : [`${pre}${k}`]));
}
function layerFile(ctx: Ctx, scope: Scope) { return scope === "global" ? join(globalDir(), "config.json") : join(ctx.dir, "config.json"); }
export function scopeEffective(ctx: Ctx, scope: Scope): Config {
  const l = ctx.layers;
  return scope === "global" ? computeConfig(ctx.root, l?.global ?? {}, {}).globalEffective : ctx.config;
}

const EDITABLE: (keyof Config)[] = ["providers", "models", "approval", "permissions", "notifications", "workers", "agent", "brain", "agentsMd", "forge", "index", "connectors", "server", "ui", "study", "computer", "mcp", "sandbox", "spend", "hooks", "web"];
export const ROLES: Role[] = ["default", "planner", "coder", "reviewer", "reflector", "embedder"];
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

function deepEqual(a: any, b: any) { return JSON.stringify(a) === JSON.stringify(b); }

export function validateConfig(c: any): string[] {
  const e: string[] = [];
  if (!c || typeof c !== "object") return ["config must be an object"];
  for (const k of Object.keys(c)) if (!EDITABLE.includes(k as any)) e.push(`unknown key: ${k}`);
  for (const [name, p] of Object.entries<any>(c.providers ?? {})) {
    if (!p || typeof p !== "object") { e.push(`providers.${name} must be an object`); continue; }
    const partial = !p.kind && !!PRESETS[name]; // adjusts the preset of the same name
    if (!partial && !["openai", "anthropic", "vertex-anthropic"].includes(p.kind)) e.push(`providers.${name}.kind invalid`);
    if (!(partial && p.baseUrl == null) && (typeof p.baseUrl !== "string" || !/^https?:\/\/|^\$\{/.test(p.baseUrl))) e.push(`providers.${name}.baseUrl must be an http(s) URL`);
    if (p.apiKeyEnv && !ENV_NAME.test(p.apiKeyEnv)) e.push(`providers.${name}.apiKeyEnv must be an env var NAME, not a key`);
    for (const k of Object.keys(p)) if (/^(apiKey|key|token|secret|password)$/i.test(k)) e.push(`providers.${name}.${k}: secrets are not allowed in config — use apiKeyEnv`);
  }
  for (const [role, ref] of Object.entries<any>(c.models ?? {})) if (ref && (typeof ref !== "string" || !ref.includes("/"))) e.push(`models.${role} must look like provider/model`);
  for (const role of Object.keys(c.models ?? {})) if (!ROLES.includes(role as Role)) e.push(`models.${role}: unknown role (use ${ROLES.join(", ")})`);
  for (const [n, sv] of Object.entries<any>(c.mcp?.servers ?? {})) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(n)) e.push(`mcp.servers.${n}: names use letters, digits, - and _`);
    if (["import", "import-preview", "secret"].includes(n)) e.push(`mcp.servers.${n}: reserved name`);
    if (!sv || !["stdio", "http", "sse"].includes(sv.transport)) { e.push(`mcp.servers.${n}.transport must be stdio | http | sse`); continue; }
    if (sv.transport === "stdio" ? !sv.command : !/^(https?:\/\/|\$\{)/.test(sv.url ?? "")) e.push(`mcp.servers.${n} needs ${sv.transport === "stdio" ? "a command" : "an http(s) url"}`);
  }
  if (c.approval && !["auto", "ask", "readonly"].includes(c.approval)) e.push("approval must be auto | ask | readonly");
  for (const k of ["allow", "ask", "deny"]) if (c.permissions?.[k] && !Array.isArray(c.permissions[k])) e.push(`permissions.${k} must be a list`);
  const num = (v: any, lo: number, hi: number, path: string) => { if (v != null && (typeof v !== "number" || v < lo || v > hi)) e.push(`${path} must be ${lo}–${hi}`); };
  num(c.workers?.concurrency, 0, 16, "workers.concurrency");
  num(c.workers?.maxReviewRounds, 1, 10, "workers.maxReviewRounds");
  num(c.agent?.maxSteps, 1, 200, "agent.maxSteps");
  num(c.agent?.parallel, 1, 8, "agent.parallel");
  num(c.agentsMd?.minFiles, 1, 1000, "agentsMd.minFiles");
  if (c.agentsMd?.mode != null && !["auto", "review", "off"].includes(c.agentsMd.mode)) e.push("agentsMd.mode must be auto | review | off");
  if (c.brain?.approve != null && !["rules", "all", "off"].includes(c.brain.approve)) e.push("brain.approve must be rules | all | off");
  if (c.brain?.ask != null && !["doubtful", "all", "off"].includes(c.brain.ask)) e.push("brain.ask must be doubtful | all | off");
  num(c.server?.port, 1, 65535, "server.port");
  num(c.agent?.contextTokens, 2000, 10_000_000, "agent.contextTokens");
  if (c.agent?.backup && (!Array.isArray(c.agent.backup) || c.agent.backup.some((m: any) => typeof m !== "string" || !m.includes("/")))) e.push("agent.backup must be a list of provider/model");
  for (const k of ["perDay", "perRun"]) num(c.spend?.[k], 0, 1e6, `spend.${k}`);
  if (c.spend?.priceList && !["models.dev", "off"].includes(c.spend.priceList)) e.push("spend.priceList must be models.dev | off");
  for (const [ref, p] of Object.entries<any>(c.spend?.prices ?? {})) if (!Number.isFinite(p?.in) || !Number.isFinite(p?.out)) e.push(`spend.prices["${ref}"] needs in and out: dollars per million tokens`);
  for (const [at, list] of Object.entries<any>(c.hooks ?? {})) {
    if (!HOOK_POINTS.includes(at as any)) e.push(`hooks.${at}: unknown point (use ${HOOK_POINTS.join(", ")})`);
    else if (!Array.isArray(list) || list.some((h: any) => typeof h?.run !== "string" || !h.run.trim())) e.push(`hooks.${at} must be a list of { run, match? }`);
  }
  if (c.web?.engine && !["brave", "tavily", "searxng"].includes(c.web.engine)) e.push("web.engine must be brave | tavily | searxng");
  if (c.web?.keyEnv && !ENV_NAME.test(c.web.keyEnv)) e.push("web.keyEnv must be an env var NAME, not a key");
  if (c.web?.url && !/^https?:\/\//.test(c.web.url)) e.push("web.url must be an http(s) URL");
  if (c.sandbox?.write && !Array.isArray(c.sandbox.write)) e.push("sandbox.write must be a list of folders");
  if (c.connectors?.jira) for (const k of ["emailEnv", "tokenEnv"]) if (c.connectors.jira[k] && !ENV_NAME.test(c.connectors.jira[k])) e.push(`connectors.jira.${k} must be an env var NAME`);
  const json = JSON.stringify(c);
  if (/(sk-[A-Za-z0-9]{20,}|sk-ant-|AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{20,}|xox[bp]-)/.test(json)) e.push("config appears to contain a credential — remove it and use env vars");
  return e;
}

/** Human-readable list of changes that reduce safety; the UI requires an explicit typed confirmation for these. */
export function securityDowngrades(oldC: Config, newC: Config): string[] {
  const out: string[] = [];
  const rank = { readonly: 0, ask: 1, auto: 2 } as const;
  if (rank[newC.approval] > rank[oldC.approval]) out.push(`approval mode ${oldC.approval} → ${newC.approval}`);
  for (const r of oldC.permissions.ask) if (!newC.permissions.ask.includes(r)) out.push(`removed ask rule "${r}"`);
  for (const r of oldC.permissions.deny) if (!newC.permissions.deny.includes(r)) out.push(`removed deny rule "${r}"`);
  for (const r of newC.permissions.allow) if (!oldC.permissions.allow.includes(r)) out.push(`added allow rule "${r}"`);
  if (!oldC.computer.enabled && newC.computer.enabled) out.push("enabled computer control");
  for (const [n, sv] of Object.entries((newC as any).mcp?.servers ?? {}) as [string, any][]) {
    const was = (oldC as any).mcp?.servers?.[n];
    const target = sv.transport === "stdio" ? [sv.command, ...(sv.args ?? [])].join(" ") : sv.url;
    const wasTarget = was ? (was.transport === "stdio" ? [was.command, ...(was.args ?? [])].join(" ") : was.url) : null;
    if (sv.enabled !== false && (!was || wasTarget !== target || was.enabled === false)) out.push(`MCP server "${n}" can be used by agents (${sv.transport}: ${String(target).slice(0, 80)})`);
  }
  if (oldC.sandbox.shell && !newC.sandbox.shell) out.push("shell commands run without the OS sandbox");
  if (!oldC.sandbox.network && newC.sandbox.network) out.push("shell commands may use the network");
  for (const d of newC.sandbox.write ?? []) if (!oldC.sandbox.write?.includes(d)) out.push(`shell commands may write to ${d}`);
  for (const k of ["perDay", "perRun"] as const) if (oldC.spend[k] != null && (newC.spend[k] ?? Infinity) > oldC.spend[k]!) out.push(`spending limit ${k} ${oldC.spend[k]} → ${newC.spend[k] ?? "none"}`);
  for (const at of HOOK_POINTS) for (const h of newC.hooks[at] ?? []) if (!oldC.hooks[at]?.some((o) => o.run === h.run)) out.push(`hook ${at} runs: ${h.run.slice(0, 80)}`);
  if (oldC.forge.sandbox && !newC.forge.sandbox) out.push("disabled the forge OS sandbox");
  if (oldC.forge.keepIn !== "global" && newC.forge.keepIn === "global") out.push("tools you approve become available in every workspace");
  if (!oldC.forge.autoApproveReadonly && newC.forge.autoApproveReadonly) out.push("auto-approve read-only forged tools");
  if (!oldC.forge.autoApproveSkills && newC.forge.autoApproveSkills) out.push("auto-approve agent-written skills");
  if (!oldC.ui.allowHtmlPanels && newC.ui.allowHtmlPanels) out.push("allowed HTML panels");
  if (!oldC.study.externalHistories && newC.study.externalHistories) out.push("study reads Claude Code / Codex histories");
  if (oldC.server.port !== newC.server.port) out.push(`server port ${oldC.server.port} → ${newC.server.port} (restart needed)`);
  return out;
}

export function diffConfig(a: any, b: any, path = ""): { path: string; from: any; to: any }[] {
  const out: { path: string; from: any; to: any }[] = [];
  const keys = new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})]);
  for (const k of keys) {
    const p = path ? `${path}.${k}` : k;
    const x = a?.[k], y = b?.[k];
    if (x && y && typeof x === "object" && typeof y === "object" && !Array.isArray(x) && !Array.isArray(y)) out.push(...diffConfig(x, y, p));
    else if (!deepEqual(x, y)) out.push({ path: p, from: x, to: y });
  }
  return out;
}

export function configView(ctx: Ctx) {
  const db = openDb(ctx);
  const providers = { ...Object.fromEntries(Object.entries(PRESETS).map(([k, v]) => [k, { ...v, preset: true }])), ...Object.fromEntries(Object.entries(ctx.config.providers).map(([k, v]) => [k, { ...(v.kind ? {} : PRESETS[k]), ...v, label: PRESETS[k]?.label, custom: !PRESETS[k] }])) };
  const env: Record<string, boolean> = {};
  for (const p of Object.values<any>(providers)) if (p.apiKeyEnv) env[p.apiKeyEnv] = !!process.env[p.apiKeyEnv];
  const jira = ctx.config.connectors.jira;
  if (jira) { env[jira.emailEnv] = !!process.env[jira.emailEnv]; env[jira.tokenEnv] = !!process.env[jira.tokenEnv]; }
  return {
    config: ctx.config,
    defaults: DEFAULT_CONFIG,
    providers,
    envPresent: env, // booleans only — values never leave the process
    file: join(ctx.dir, "config.json"),
    history: JSON.parse(kvGet(db, "config.log") ?? "[]"),
    scopes: { global: scopeEffective(ctx, "global"), workspace: ctx.config },
    layers: {
      globalFile: layerFile(ctx, "global"), workspaceFile: layerFile(ctx, "workspace"),
      trusted: !!ctx.layers?.trusted, ignored: ctx.layers?.ignored ?? [],
      globalKeys: leafPaths({ ...(ctx.layers?.global ?? {}), trust: undefined }), workspaceKeys: leafPaths(ctx.layers?.workspace ?? {}),
    },
  };
}

/** Model choices that changed and point at a provider nobody defined (an old broken choice never blocks other edits). */
export function unknownProviders(prev: any, next: any): string[] {
  return Object.entries<any>(next.models ?? {})
    .filter(([r, ref]) => ref && ref !== prev.models?.[r])
    .flatMap(([r, ref]) => { const p = String(ref).split("/")[0]; return next.providers?.[p] || PRESETS[p] ? [] : [`models.${r}: unknown provider "${p}" (add it first: meelin providers add ${p} --base-url <url>)`]; });
}

export function saveConfig(ctx: Ctx, next: Config, actor: string, confirmDowngrade = false, scope: Scope = "workspace") {
  const errors = validateConfig(next);
  if (errors.length) throw new Error(errors.join("; "));
  const prev = structuredClone(scopeEffective(ctx, scope));
  const merged: Config = { ...prev, ...next };
  const unknown = unknownProviders(prev, merged);
  if (unknown.length) throw new Error(unknown.join("; "));
  const downgrades = securityDowngrades(prev, merged);
  if (downgrades.length && !confirmDowngrade) {
    const err: any = new Error(`Security-relevant changes need confirmation: ${downgrades.join("; ")}`);
    err.downgrades = downgrades;
    throw err;
  }
  const changes = diffConfig(prev, merged);
  if (!changes.length) return { changes: [], downgrades: [], scope };
  // Write only what differs from the layer below, so global changes still flow into workspaces that don't override them.
  const below = scope === "global" ? structuredClone(DEFAULT_CONFIG) : scopeEffective(ctx, "global");
  const patch = patchOf(below, merged);
  if (scope === "workspace") {
    // Settings ignored because the workspace is untrusted are not in `merged`: keep them in the file, still ignored.
    for (const path of ctx.layers?.ignored ?? []) {
      const ks = path.split("."), raw = ks.reduce((x: any, k) => x?.[k], ctx.layers?.workspace);
      if (raw === undefined || ks.reduce((x: any, k) => x?.[k], patch) !== undefined) continue;
      ks.slice(0, -1).reduce((x: any, k) => (x[k] ??= {}), patch)[ks.at(-1)!] = raw;
    }
  }
  const file = layerFile(ctx, scope);
  if (scope === "global") { const g = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {}; if (g.trust) patch.trust = g.trust; }
  writeFileSync(file, JSON.stringify(patch, null, 2), scope === "global" ? { mode: 0o600 } : undefined);
  reloadCtx(ctx);
  const db = openDb(ctx);
  const log = JSON.parse(kvGet(db, "config.log") ?? "[]");
  log.unshift({ at: Date.now(), actor, scope, changes: changes.slice(0, 50), downgrades });
  kvSet(db, "config.log", JSON.stringify(log.slice(0, 100)));
  emit(db, "config.changed", { actor, scope, count: changes.length, downgrades });
  return { changes, downgrades, scope, ignored: ctx.layers?.ignored ?? [] };
}

export function setTrust(ctx: Ctx, trusted: boolean, actor: string) {
  trustWorkspace(ctx.root, trusted);
  reloadCtx(ctx);
  emit(openDb(ctx), "config.changed", { actor, scope: "trust", count: 1, downgrades: trusted ? ["trusted this workspace's config"] : [] });
  return { trusted: !!ctx.layers?.trusted, ignored: ctx.layers?.ignored ?? [] };
}

/** Shareable export: config only (no secrets exist in it), with metadata. */
export function exportConfig(ctx: Ctx) {
  return { $schema: "meelin.config/v1", exportedAt: new Date().toISOString(), config: ctx.config };
}

export function importPreview(ctx: Ctx, file: any, scope: Scope = "workspace") {
  const cfg = file?.config ?? file;
  const errors = validateConfig(cfg);
  const cur = scopeEffective(ctx, scope);
  const merged = { ...cur, ...cfg };
  return { errors, scope, changes: errors.length ? [] : diffConfig(cur, merged), downgrades: errors.length ? [] : securityDowngrades(cur, merged), config: merged };
}

export { existsSync, readFileSync };
