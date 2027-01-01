#!/usr/bin/env bun
import { createInterface } from "node:readline/promises";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, resolve } from "node:path";
import { loadCtx, reloadCtx, globalDir, writeDefaultConfig, type Ctx, type Role } from "./config";
import { ROLES, unknownProviders, validateConfig } from "./configapi";
import { openDb, kvGet, kvSet } from "./db";
import { indexCode } from "./indexer";
import { search, formatHits } from "./search";
import { runAgent, type RunOpts } from "./agent";
import { Prose, LivePrinter } from "./live";
import { banner, canAnimate } from "./banner";
import { attach, findFiles } from "./attach";
import { listChats, loadChat } from "./chats";
import { undo } from "./checkpoint";
import { listLoops } from "./loop";
import { aboutPicture, askTerminal, drawPicture, drawsWith, openPicture, savePicture } from "./picture";
import { clipboardImage, pasteHelp } from "./clipboard";
import { summarize, tokens } from "./context";
import { stopServers } from "./lsp";
import { money } from "./prices";
import { getSpec, listSpecs, type Spec } from "./spec";
import type { Seen } from "./review";
import { type Memory, recall, remember, listMemories, forget, formatMemories, reflectPending, exportMemoryMd } from "./brain";
import { createTask, listTasks, getTask, updateTask, listComments } from "./tasks";
import { drain } from "./orchestrator";
import { learnLater, learnsNow } from "./learnlater";
import { listApprovals, resolveApproval, personOnly } from "./approvals";
import { colorful, plainTerminal, width } from "./term";
import { contextRoom, roomText } from "./context";
import { addTree, listTrees, mainOf, removeTree, whereabouts } from "./worktree";
import { headOf } from "./place";
import { toolDiff, type ToolDiff, listForged, approveTool, setToolStatus, rollbackTool, moveTool, moveSkill, toolSource, listSkills, type Home } from "./forge";
import { PRESETS, detectProviders } from "./presets";
import { listModels, parseRef, pingModel, providerConfig, resolveModel } from "./providers";
import { syncAll } from "./connectors";
import { studyTick, studyAll } from "./study";
import { evolve } from "./evolve";
import { sessionTrace, trajectoryStats, analyzeTrajectories } from "./trace";
import { runSuite } from "./eval";
import { sandboxAvailable, shellSandboxed } from "./sandbox";
import { webEngine } from "./websearch";
import { WINDOWS, gitBash } from "./platform";
import { SLASH, complete, isExit, matching, parseSlash, slashInput, slashLine, type Option, type Sources } from "./slash";

import pkg from "../package.json";
const VERSION = pkg.version;
const PLAIN = plainTerminal(process.stdout), paint = colorful(process.stdout) ? (n: number) => (s: string) => `\x1b[${n}m${s}\x1b[0m` : () => (s: string) => s;
const c = { b: paint(1), d: paint(2), g: paint(32), y: paint(33), r: paint(31), m: paint(35), cy: paint(36) };

const HELP = `${c.b("meelin")} ${VERSION} — fast, open, self-improving coding harness

${c.b("Start")}
  meelin setup                    interactive: connect model providers, index, notifications
  meelin doctor                   check runtime, providers, sandbox, git, connectors
  meelin serve [--port N]         dashboard for this workspace + workers + background learning (AG-UI at /agui)
  meelin serve --global           one dashboard for every workspace (switcher; each keeps its own board/brain/jobs)

${c.b("Workspaces & brains")}
  meelin workspace [list|add <path>|rm <name>|rename <name> <new>]
  meelin brain                    where this brain lives + connected brains
  meelin brain move global|workspace   keep learning outside the repo (or back)
  meelin brain connect <ws|@team> [--global]   search another brain read-only (or a shared @brain)
  meelin brain new @team          create a shared brain · memory share <id> @team|global
  meelin brain search <query>     search this + global + connected brains

${c.b("Work")}
  meelin diff [last|branch|<file>]  changed files and what changed in them · --tree <branch> --stat
  meelin worktree [ls]            branch and worktrees · new <branch> | rm <branch>
  meelin                          interactive chat in this repo (alias: chat)
  meelin run "<prompt>" [--role coder|planner|reviewer] [--plan] [--continue] [--image a.png] [--json|--stream-json] [--learn-now]
  meelin chat --continue          go on with the last chat (chats: list · --resume <number>)
  meelin status                   what needs you, and what is going on
  meelin undo | redo [id]         take back the file changes of a request
  meelin loop "<goal>" --until "<command or condition>" [--condition "<in your words>"] [--max 10] [--budget 2]     rounds until it holds
  meelin spec new "<idea>"        write a spec · spec approve|build|check|show <name>
  meelin pr [checks|comments|fix] [number]     pull requests (needs gh)
  meelin cost [--days 30]         what the models cost     meelin hooks [ls|add|rm]     your own commands around actions
  meelin acp                      for editors that speak the Agent Client Protocol (Zed, JetBrains, …)
  meelin task add "<title>" [--body ..] [--todo]     task ls [status]   task show <id>   task move <id> <status>
  meelin work [--concurrency N]   process todo tasks now (planner → coder → reviewer)
  meelin approvals | approve <id> [note] | deny <id> [note]

${c.b("Brain")}
  meelin index                    incremental code index        meelin search "<query>"
  meelin graph callers <fn>       who calls it (also: callees, impact, deps, defs, unused <path>)
  meelin recall "<query>"         meelin memory ls|add <kind> <text>|forget <id>|export
  meelin memory used [session]    what a run was given and why · memory show|edit|off|on <id>
  meelin sync [jira|email|meetings]   meelin study [--all]   meelin reflect   meelin evolve

${c.b("Self-improvement")}
  meelin forge ls|show|approve|reject|disable|rollback <tool>      meelin skills
  meelin forge keep <tool> global|workspace    use it in every repo, or only here (skills keep <skill> …)
  meelin forge use-global on|off               use or ignore your global tools in this repo
  meelin trace [sessionId] | trace stats     meelin tune show|reset
  meelin eval [--repeat N] [--only id] [--suite file.json]

${c.b("Providers")}
  meelin providers [list]         presets + detected
  meelin providers add <name> [--kind openai|anthropic|vertex-anthropic] [--base-url URL] [--key-env VAR] [--key-cmd CMD]
  meelin providers rm <name>                  providers are saved for you (all workspaces); --workspace for this repo only
  meelin providers test [provider/model]      meelin models <provider>
  meelin use <provider/model>                 switch every role · use <role> <provider/model> for one · use embedder off
  (in chat: /model <provider/model> switches this conversation, / lists all commands)

${c.b("Integrations")}
  meelin mcp                      MCP server on stdio (claude mcp add meelin -- meelin mcp)
  meelin mcp list|test|enable|disable|rm|login|logout <name>     MCP servers your agents can use
  meelin mcp add <name> --url URL [--oauth|--bearer-env VAR]     or: mcp add <name> -- <command> [args]
  meelin mcp import [--apply]     bring servers over from Claude Code, Cursor, VS Code, Codex, … (preview first)
  meelin notify test
`;

/** Flags that never take the next word as their value. */
const SWITCHES = new Set(["json", "stream-json", "plan", "continue", "draft", "learn-now", "background"]);

function flags(argv: string[]) {
  const pos: string[] = [], f: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const [k, v] = a.slice(2).split("=");
      if (v != null) f[k] = a.slice(k.length + 3);
      else if (SWITCHES.has(k)) f[k] = true;
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) f[k] = argv[++i];
      else f[k] = true;
    } else pos.push(a);
  }
  return { pos, f };
}

/** Edit one config layer in place (only the keys touched), refusing anything the dashboard would refuse. */
function saveConfig(ctx: Ctx, mutate: (cfg: any) => void, scope: "workspace" | "global" = "workspace") {
  const file = scope === "global" ? join(globalDir(), "config.json") : writeDefaultConfig(ctx);
  const cfg = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  cfg.models ??= {}; cfg.providers ??= {};
  mutate(cfg);
  const { trust, ...settings } = cfg;
  const errors = [...validateConfig(settings), ...unknownProviders(ctx.config, { models: cfg.models, providers: { ...ctx.config.providers, ...cfg.providers } })];
  if (errors.length) throw new Error(errors.join("; "));
  for (const k of ["models", "providers"]) if (!Object.keys(cfg[k]).length) delete cfg[k];
  writeFileSync(file, JSON.stringify(cfg, null, 2), scope === "global" ? { mode: 0o600 } : undefined);
  reloadCtx(ctx);
  const ignored = scope === "workspace" ? ctx.layers?.ignored ?? [] : [];
  if (ignored.length) console.log(c.y(`! ignored because this workspace is not trusted: ${ignored.join(", ")} (run: meelin trust)`));
}

const CHAT_ROLES = ROLES.filter((r) => r !== "embedder");
const showModels = (ctx: Ctx) => ROLES.map((r) => `${r.padEnd(10)} ${ctx.config.models[r] || c.d(r === "embedder" ? "off (keyword search only)" : `same as default`)}`).join("\n");

async function confirmTty(q: string, signal?: AbortSignal, label = "⚠ approval"): Promise<boolean> { return !!(await askTty(q, signal, label)); }
/** `always`: what a yes for the whole chat would cover. Left out when that is not offered. */
async function askTty(q: string, signal?: AbortSignal, label = "⚠ approval", always?: string): Promise<boolean | "chat"> {
  if (!process.stdin.isTTY) return false;
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = (await rl.question(`\n${c.y(label)} ${q}\n  ${label.startsWith("⚠") ? "allow? " : ""}${always ? `[y] once  [a] ${always}, for this chat  [N] no ` : "[y/N] "}`, signal ? { signal } : {})).trim();
    return always && /^a(lways|ll)?$/i.test(a) ? "chat" : /^y(es)?$/i.test(a);
  }
  catch { return false; } // stopped with Ctrl-C
  finally { rl.close(); }
}

/** Lend this terminal to something that runs agents: text as it is written, Ctrl-C to stop (twice to quit), and typing to add a word. */
async function inTerminal<T>(work: (o: Required<Pick<RunOpts, "ask" | "signal" | "onEvent" | "stream">>, /** Something else needs the keys for a while. */ talk: <R>(f: () => Promise<R>) => Promise<R>, stop: AbortController) => Promise<T>, inbox?: string[], /** Commands typed while it works: they are for Meelin, not for the model, and run after the answer. */ later?: string[]): Promise<T> {
  const input = process.stdin, keys = !!input.isTTY && !!process.stdout.isTTY, stop = new AbortController(), dec = new TextDecoder();
  const ui = new LivePrinter(process.stdout, c, keys ? (inbox ? "type to add something · Ctrl-C stops" : "Ctrl-C stops") : "");
  let typed = "";
  const onKey = (b: Buffer | string) => {
    const s = typeof b === "string" ? b : dec.decode(b, { stream: true });
    if (s.includes("\x03")) {
      if (stop.signal.aborted) { ui.stop(); input.setRawMode(false); process.exit(130); }
      return stop.abort();
    }
    if (!inbox) return;
    if (s === "\x1b") typed = "";
    else if (s.startsWith("\x1b")) return; // arrow keys and the like
    else for (const ch of s) {
      if (ch === "\r" || ch === "\n") { const t = typed.trim(); typed = ""; if (t && later && (isExit(t) || parseSlash(t)?.cmd)) { later.push(t); ui.told(t, true); } else if (t) { inbox.push(t); ui.told(t); } }
      else if (ch === "\x7f" || ch === "\b") typed = [...typed].slice(0, -1).join("");
      else if (ch >= " " || ch === "\t") typed += ch;
    }
    ui.typing(typed);
  };
  const listen = () => { if (keys) { input.setRawMode(true); input.on("data", onKey); input.resume(); } };
  const mute = () => { if (keys) { input.off("data", onKey); input.setRawMode(false); input.pause(); } };
  const talk = <R>(f: () => Promise<R>) => ui.during(async () => { mute(); try { return await f(); } finally { listen(); } });
  const ask = (q: string, always?: string) => talk(() => askTty(q, stop.signal, undefined, always));
  listen(); ui.start();
  try { return await work({ signal: stop.signal, stream: ui.live, onEvent: ui.on, ask }, talk, stop); }
  finally { ui.stop(); mute(); }
}

type HereOpts = Pick<RunOpts, "prompt" | "role" | "history" | "images" | "plan" | "threadId" | "said"> & { /** The chat: what was answered about recalled notes so far. */ seen?: Seen; allowed?: Set<string>; later?: string[] };
async function showToolDiff(d: ToolDiff): Promise<string> {
  const { showPatch } = await import("./changes"), may = (l: string[], color: (s: string) => string, what: string) => (l.length ? `\n${color(`${what}: ${l.join(", ")}`)}` : "");
  return `${c.b(d.name)} ${d.known ? `${d.from} → ${d.to}` : `${d.to} ${c.d("· there is no earlier code to compare with, so this is all of it")}`}${may(d.gained, c.y, "! it may now also")}${may(d.lost, c.g, "no longer allowed")}\n${d.patch ? showPatch(d.patch, c, { width: process.stdout.columns || 80, most: 2000 }) : "no difference"}${d.to.includes("waits") ? c.d(`\n\nmeelin forge approve ${d.name} · meelin forge reject ${d.name}`) : ""}`;
}
async function runHere(ctx: Ctx, { seen, later, ...o }: HereOpts) {
  const inbox: string[] = [];
  let change: number | undefined;
  const look = (talk: <R>(f: () => Promise<R>) => Promise<R>, stop: AbortController) => async (notes: Memory[]) => {
    const { reviewRecalled } = await import("./review");
    let rl: ReturnType<typeof createInterface> | null = null;
    const ask = (q: string) => {
      const r = (rl ??= createInterface({ input: process.stdin, output: process.stdout }).once("SIGINT", () => stop.abort()));
      return new Promise<string | null>((done) => { stop.signal.addEventListener("abort", () => done(null), { once: true }); r.once("close", () => done(null)); r.question(q).then(done, () => done(null)); });
    };
    return talk(async () => { try { return await reviewRecalled(ctx, c, notes, ask, (s) => console.log(s), seen!); } finally { rl?.close(); } });
  };
  const r = await inTerminal((t, talk, stop) => runAgent(ctx, { ...o, ...t, ...(seen && process.stdin.isTTY && process.stdout.isTTY ? { review: look(talk, stop) } : {}), inbox, onEvent: (e) => { if (e.type === "CUSTOM" && e.name === "checkpoint") change = e.value.id; t.onEvent(e); } }), inbox, later);
  if (r.usage?.cost) console.log(c.d(`${money(r.usage.cost)} for this answer`));
  return { ...r, change, left: inbox };
}

const PIC = /\.(png|jpe?g|gif|webp)$/i;
/** What goes to the model, drawn in the terminal so that the user sees it is the right picture. */
function showPicture(b64: string, name: string) {
  const high = process.stdout.rows ?? 24;
  // Made of characters a picture needs all the room there is; real pixels are clear at a smaller size.
  const rows = drawsWith(process.env) === "blocks" ? Math.min(36, high - 5) : Math.min(24, Math.round(high * 0.6));
  const img = process.stdout.isTTY && !PLAIN && !process.env.NO_COLOR ? drawPicture(b64, process.env, Math.min(120, width(process.stdout) - 2), Math.max(6, rows)) : null;
  if (img) console.log(img);
  console.log(c.d(`▣ ${name} · ${aboutPicture(b64)}`));
}
const newThread = () => `chat-${Date.now().toString(36)}`;
const day = (t: number) => new Date(t * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const chatRows = (ctx: Ctx) => listChats(ctx, 20).map((x, i) => `${String(i + 1).padStart(3)}  ${c.d(day(x.last).padEnd(22))} ${x.title.replace(/\s+/g, " ").slice(0, 70)} ${c.d(`${x.runs} message${x.runs > 1 ? "s" : ""}`)}`).join("\n") || "no saved chats yet";

/** For scripts: one JSON object at the end, or with --stream-json one event per line. */
async function runJson(ctx: Ctx, o: HereOpts, events: boolean) {
  const out = (x: any) => process.stdout.write(`${JSON.stringify(x)}\n`);
  const r = await runAgent(ctx, { ...o, ask: async () => false, onEvent: events ? out : undefined }); // nobody can be asked: what needs a yes is declined
  out({ ...(events ? { type: "RESULT" } : {}), status: r.status, text: r.text, error: r.error ?? null, thread: o.threadId, session: r.sessionId, files: r.files ?? [], usage: r.usage });
  return r;
}

/** Run one of Meelin's own commands from the chat, with the terminal to itself. Ctrl-C stops the command, not the chat. */
async function runOwn(args: string[], cwd: string, thread?: string) {
  const stay = () => {};
  process.on("SIGINT", stay);
  try { await Bun.spawn([process.execPath, join(import.meta.dir, "cli.ts"), ...args], { cwd, env: { ...process.env, MEELIN_CHAT: thread }, stdio: [process.stdin.isTTY ? "inherit" : "ignore", "inherit", "inherit"] }).exited; }
  finally { process.off("SIGINT", stay); }
}

async function chatRepl(ctx: Ctx, role: string, resume?: string) {
  const model = ctx.config.models[role as "default"] ?? ctx.config.models.default;
  const tty0 = !!process.stdin.isTTY, fancy = tty0 && !PLAIN && canAnimate(process.stdout);
  const tree = whereabouts(ctx.root);
  if (fancy) {
    process.stdin.setRawMode(true); // keys pressed meanwhile wait for the prompt instead of showing up in the picture
    try { await banner(process.stdout); } finally { process.stdin.setRawMode(false); }
    const home = homedir(), where = ctx.root.startsWith(home) ? `~${ctx.root.slice(home.length)}` : ctx.root;
    console.log(`\n  ${c.b(`Meelin ${VERSION}`)} ${c.d(`· ${model}`)}\n  ${c.d(where + (tree ? ` · ${tree}` : ""))}\n  ${c.d("Type / for commands, Tab to complete, exit to leave")}`);
  } else console.log(`${c.b("meelin")} ${c.d(`· ${ctx.root}${tree ? ` · ${tree}` : ""} · ${model} · ${PLAIN && tty0 ? "/help lists the commands" : "type / for commands"}`)}`);
  // What the model really takes in: with a local model it can be far less than the model's name suggests.
  let unsure = false;
  const tellRoom = async (again = false) => {
    try {
      const m = resolveModel(ctx, role as Role), room = await contextRoom(ctx, m), t = roomText(room, m.provider === "ollama");
      if (again && !room.active) return;
      unsure = !room.active && m.provider === "ollama";
      console.log(`${fancy ? "  " : ""}${c.d(t.line)}${t.warn ? `\n${c.y(`! ${t.warn}`)}` : ""}`);
    } catch {} // no model yet: the first message says what is missing
  };
  await tellRoom();
  const { reviewList, waitingCount } = await import("./review");
  let asked = waitingCount(ctx);
  const toReview = reviewList(ctx).length;
  if (toReview) console.log(`${fancy ? "  " : ""}${c.y(`${toReview} note${toReview > 1 ? "s" : ""} to review`)} ${c.d("· /memory review")}`);
  const seen: Seen = new Map(), allowed = new Set<string>();
  const chosen: Partial<Record<Role, string>> = {}; // models picked with /model: this chat only
  // In a terminal the prompt is closed while something else runs, so that nothing else reads the keys then.
  // Piped lines share one reader and wait their turn.
  const tty = !!process.stdin.isTTY, waiting: string[] = [];
  let next: ((line: string | null) => void) | null = null, ended = false, typed: string[] = [];
  let rl: any = null, release = () => {};
  const from = chatSources(ctx);
  const open = () => {
    if (rl || ended) return;
    const keys = tty && process.stdout.isTTY && !PLAIN ? slashInput(process.stdin, process.stdout, { dim: c.d, pick: c.cy }, from) : null;
    const own = rl = createInterface({ input: keys?.input ?? process.stdin, output: process.stdout, terminal: keys ? true : undefined, completer: (l: string) => complete(l, from), history: typed, historySize: 200 } as any);
    keys?.attach(own);
    release = () => keys?.detach();
    own.on("line", (l: string) => { if (next) { const n = next; next = null; n(l); } else if (!tty) waiting.push(l); });
    own.on("close", () => { if (rl !== own) return; ended = true; next?.(null); });
  };
  const shut = () => { if (!tty || !rl) return; const own = rl; typed = own.history ?? typed; release(); rl = null; own.close(); };
  const read = () => {
    console.log();
    open();
    if (waiting.length) return Promise.resolve(waiting.shift()!);
    if (ended) return Promise.resolve(null);
    return new Promise<string | null>((done) => { next = done; rl.setPrompt(c.cy("› ")); rl.prompt(); });
  };
  let history: any[] = [], thread = newThread(), pasted: string[] = [];
  const past: { change?: number; length: number }[] = []; // how long the conversation was before each message
  const start = (t: string) => { const got = loadChat(ctx, t || undefined); history = got.messages; thread = got.thread; past.length = 0; console.log(c.d(`going on with: ${got.title.slice(0, 100)}`)); const seen = history.findLast((m) => m.role === "user" && m.images?.length), last = history.findLast((m) => m.role === "assistant" && m.content); if (seen) showPicture(seen.images.at(-1), "the last picture of this chat"); if (last) console.log(`\n${process.stdout.isTTY && !process.env.NO_COLOR ? new Prose().add(last.content.slice(-1500), true).shown : last.content.slice(-1500)}`); };
  if (resume !== undefined) start(resume);
  if (tty && !PLAIN) await askTerminal(process.stdin, process.stdout);
  const paste = () => {
    const img = clipboardImage();
    if (process.stdout.isTTY && !PLAIN) process.stdout.write("\r\x1b[J"); // the prompt comes back below the picture
    if (!img) { console.log(c.y(pasteHelp)); return null; }
    pasted.push(img); showPicture(img, `picture ${pasted.length}`);
    return `[picture ${pasted.length}] `;
  };
  from.paste = paste;
  const later: string[] = [];
  let waitingFor: string | null = null, plan = false, onBranch = headOf(ctx.root)?.branch;
  while (true) {
    const held = waitingFor == null ? later.shift() : undefined;
    if (held) console.log(`\n${c.cy("› ")}${held}`);
    const line: string | null = waitingFor ?? held ?? await read();
    waitingFor = null; plan = false;
    if (line === null) break; // Ctrl-D, or the end of piped input
    const q = line.trim();
    if (!q) continue;
    if (isExit(q)) break;
    let slash = parseSlash(q), words = q;
    if (slash?.name === "plan" && slash.rest) { plan = true; words = slash.rest; slash = null; }
    if (slash?.name === "exit") break;
    if (slash?.run) {
      shut();
      const top = openDb(ctx).query("SELECT max(id) n FROM checkpoints").get() as any;
      await runOwn(slash.run, ctx.root, thread);
      const cps = openDb(ctx).query("SELECT id FROM checkpoints WHERE thread=? AND id>? AND undone=0").all(thread, top?.n ?? 0) as any[];
      if (cps.length) { // the conversation has to know what happened to the files
        const loop = slash.name === "loop" ? listLoops(ctx, 1)[0] : null, rounds = loop ? JSON.parse(loop.rounds) as { n: number; summary: string; files: string[] }[] : [];
        history.push({ role: "user", content: `(I ran "${q}" here, and it changed files.${loop ? ` Result: ${loop.status}, ${loop.note}.${rounds.slice(-6).map((r) => `\n- Round ${r.n} (${r.files.join(", ") || "no files"}): ${r.summary.replace(/\s+/g, " ").slice(0, 400)}`).join("")}` : ""})` }, { role: "assistant", content: "Noted." });
        console.log(c.d(cps.length > 1 ? `/undo takes the changes of the last round back, ${cps.length} times takes back all` : "/undo takes the file changes back"));
      }
      try { reloadCtx(ctx); Object.assign(ctx.config.models, chosen); } catch (e: any) { console.log(c.r(e.message)); } // the command may have changed settings
      continue;
    }
    if (slash) {
      const { name, rest } = slash;
      if (name === "help") console.log(SLASH.map((s) => `  ${slashLine(s).padEnd(34)} ${c.d(s.desc)}`).join("\n") + c.d("\n\n  All commands, outside the chat: meelin help"));
      else if (name === "clear") { history = []; thread = newThread(); pasted = []; past.length = 0; console.log(c.d("cleared")); }
      else if (name === "plan") console.log("say what to plan: /plan <task>");
      else if (name === "chats") console.log(`${chatRows(ctx)}\n${c.d("/resume <number> goes on with one")}`);
      else if (name === "resume") { try { start(rest); } catch (e: any) { console.log(c.r(e.message)); } }
      else if (name === "picture") {
        const b = pasted.at(-1) ?? history.findLast((m) => m.role === "user" && m.images?.length)?.images.at(-1);
        console.log(b ? c.d(`opened ${openPicture(ctx, savePicture(ctx, b))}`) : "no picture in this chat yet. Ctrl-V adds the one on the clipboard, @file.png one of the project");
      }
      else if (name === "paste") { const t = paste(); if (t) { typed = typed.slice(); console.log(c.d(`added as ${t.trim()}: it goes with your next message`)); } }
      else if (name === "undo" || name === "redo") {
        try {
          const r = await undo(ctx, { thread, redo: name === "redo" });
          const last = past.at(-1);
          if (name === "undo" && last?.change === r.checkpoint.id) { history = history.slice(0, last.length); past.pop(); } // the message is taken back too
          else history.push({ role: "user", content: `(I ${name === "undo" ? "took back" : "brought back"} the file changes of "${r.checkpoint.prompt.slice(0, 120)}".)` }, { role: "assistant", content: "Noted." });
          console.log(`${name === "undo" ? "taken back" : "brought back"}: ${r.files.join(", ")}`);
        } catch (e: any) { console.log(c.y(e.message)); }
      } else if (name === "compact") {
        const msgs: any[] = [{ role: "system", content: "" }, ...history];
        try { console.log(c.d("summarizing…")); const m = resolveModel(ctx, role as Role); if (await summarize(m, msgs, Math.max(2000, tokens(msgs)))) { history = msgs.slice(1); past.length = 0; console.log(c.d(`shortened to about ${tokens(history)} tokens`)); } else console.log("nothing to shorten yet"); }
        catch (e: any) { console.log(c.r(e.message)); }
      }
      else if (name === "role") {
        if ((CHAT_ROLES as string[]).includes(rest)) role = rest; else console.log(`roles: ${CHAT_ROLES.join(", ")}`);
        console.log(c.d(`role: ${role}`));
      } else if (name === "model") { // the conversation carries over to the new model. `/use` makes it permanent
        try { if (rest) { parseRef(ctx, rest); ctx.config.models[role as Role] = chosen[role as Role] = rest; } console.log(c.d(`${role}: ${ctx.config.models[role as Role] || ctx.config.models.default}`)); await tellRoom(); }
        catch (e: any) { console.log(c.r(e.message)); }
      } else {
        const near = [name, name.slice(0, 3), name.slice(0, 2)].map((n) => matching(`/${n}`)).find((l) => l.length)?.map((s) => `/${s.name}`) ?? [];
        console.log(c.y(`There is no /${name} here.`) + c.d(near.length ? ` Did you mean ${near.slice(0, 3).join(", ")}?` : " /help lists the commands."));
      }
      continue;
    }
    shut();
    const head = headOf(ctx.root)?.branch;
    if (head !== undefined && head !== onBranch) {
      if (onBranch !== undefined) console.log(c.d(`now on ${head ? `branch ${head}` : "no branch"}: notes about code that is not here are marked`));
      onBranch = head;
    }
    const got = attach(ctx, words, true);
    for (const p of got.problems) console.log(c.y(`! ${p}`));
    const texts = got.files.filter((f) => !PIC.test(f)), pics = got.files.filter((f) => PIC.test(f));
    if (texts.length) console.log(c.d(`attached: ${texts.join(", ")}`));
    got.images.forEach((b, i) => showPicture(b, pics[i] ?? "picture"));
    const images = [...got.images, ...pasted]; pasted = [];
    const length = history.length;
    const r = await runHere(ctx, { seen, allowed, later, prompt: got.prompt, said: words, images, role: role as any, history, threadId: thread, plan });
    past.push({ change: r.change, length });
    if (unsure) await tellRoom(true); // Ollama has loaded the model by now
    if (r.left.length) waitingFor = r.left.join("\n"); // written too late for this answer: it is the next message
    if (r.change) {
      const { changes, showFiles, showPatch } = await import("./changes"), { files, patch } = await changes(ctx, { since: "last", thread }).catch(() => ({ files: [], patch: "" }));
      if (files.length) console.log(`${c.d(`${files.length} file${files.length > 1 ? "s" : ""} changed`)}\n${showFiles(files.slice(0, 12), c)}${files.length > 12 ? c.d(`\n  … and ${files.length - 12} more`) : ""}`);
      const small = patch.split("\n").length <= 40; // a short one right here, a long one when asked for
      if (small && patch) console.log(showPatch(patch, c, { width: process.stdout.columns || 80 }));
      console.log(c.d(small ? "/diff shows all changes so far · /undo takes these back" : "/diff last shows what changed · /undo takes the file changes back"));
    }
    history = r.messages.slice(1).filter((m) => m.role !== "system");
    // A run that was stopped or failed can end on a tool result. Close that turn, or the next message would count as part of it.
    if (r.status === "error" && history.at(-1)?.role !== "assistant") history.push({ role: "assistant", content: `(stopped: ${r.error})` });
    void learnLater(ctx, false);
    const now = waitingCount(ctx); // learning runs in the background, so this also tells about what came from earlier messages
    if (now > asked) console.log(c.y(`${now} note${now > 1 ? "s wait" : " waits"} for your OK`) + c.d(" · /memory review"));
    asked = now;
    if (plan && r.status === "ok" && tty && !waitingFor) {
      if (await confirmTty("Carry out this plan?", undefined, "the plan is ready")) waitingFor = "Yes, carry out this plan.";
      else console.log(c.d("Nothing was changed. Say what should be different, or go on with something else."));
    }
  }
  release();
  const own = rl; rl = null; own?.close();
  if (tty) process.exit(0);
}

/** What the chat suggests after a command. Lists that need a server are fetched once, in the background. */
function chatSources(ctx: Ctx): Sources {
  const own = () => [...new Set(ROLES.filter((r) => r !== "embedder").map((r) => ctx.config.models[r]).filter(Boolean) as string[])];
  const offered: string[] = [];
  for (const p of new Set(own().map((m) => m.split("/")[0]))) listModels(ctx, p).then((l) => offered.push(...l.map((m) => `${p}/${m}`)), () => {});
  const flat = (o: any, at = ""): Option[] => Object.entries(o ?? {}).flatMap(([k, v]) => {
    const key = at + k;
    if (/^(providers|connectors|mcp|trust|notifications)$/.test(key)) return []; // may hold addresses and secrets
    return v && typeof v === "object" && !Array.isArray(v) ? flat(v, `${key}.`) : [{ value: key, desc: String(Array.isArray(v) ? `${v.length} entries` : v).slice(0, 40) }];
  });
  return {
    models: () => [...new Set([...own(), ...offered])],
    roles: () => CHAT_ROLES,
    providers: () => [...new Set([...Object.keys(ctx.config.providers ?? {}), ...Object.keys(PRESETS)])],
    settings: () => flat(ctx.config),
    tools: () => listForged(ctx).map((t: any) => ({ value: t.name, desc: t.status })),
    skills: () => listSkills(ctx).map((t: any) => ({ value: t.name, desc: t.description })),
    approvals: () => listApprovals(ctx, "pending").map((a) => ({ value: String(a.id), desc: `${a.tool} ${a.args}`.slice(0, 60) })),
    trees: () => listTrees(ctx).filter((t) => !t.main && !t.here && !t.task && t.branch).map((t) => t.branch),
    specs: () => listSpecs(ctx).map((s) => s.name),
    chats: () => listChats(ctx, 20).map((x, i) => ({ value: String(i + 1), desc: x.title.replace(/\s+/g, " ").slice(0, 60) })),
    files: (q) => findFiles(ctx, q),
    mcp: () => Object.keys((ctx.config as any).mcp?.servers ?? (ctx.config as any).mcpServers ?? {}),
  };
}

/* ------------------------------------------------------------------ setup wizard */
/** Lines piped into a command, kept until they are asked for. Null once the input has ended. */
function pipedLines(): { next: () => Promise<string | null>; close: () => void } {
  const rl = createInterface({ input: process.stdin }), waiting: string[] = [];
  let want: ((line: string | null) => void) | null = null, ended = false;
  const give = (line: string | null) => { const w = want; want = null; w?.(line); };
  rl.on("line", (l) => { if (want) give(l); else waiting.push(l); });
  rl.on("close", () => { ended = true; give(null); });
  return { next: async () => (waiting.length ? waiting.shift()! : ended ? null : new Promise((done) => { want = done; })), close: () => rl.close() };
}

async function setup(ctx: Ctx) {
  // Without a terminal, answers come from the piped lines; a question nobody answers takes its suggestion.
  const piped = process.stdin.isTTY ? null : pipedLines();
  const rl = piped ? null : createInterface({ input: process.stdin, output: process.stdout });
  let answered = !piped;
  const ask = async (q: string, d = "") => {
    const label = `${q}${d ? c.d(` [${d}]`) : ""}: `;
    if (rl) return (await rl.question(label)).trim() || d;
    const line = await piped!.next();
    if (line !== null) answered = true;
    const a = line?.trim() || d;
    console.log(label + a);
    return a;
  };
  console.log(`\n${c.b("⚡ Meelin setup")} ${c.d(ctx.root)}\n`);
  writeDefaultConfig(ctx);
  console.log(c.d("Detecting providers (env keys, local servers)…"));
  const found = await detectProviders();
  for (const f of found) console.log(`  ${c.g("✓")} ${f.name.padEnd(14)} ${c.d(f.reason)}`);
  if (!found.length) console.log(`  ${c.y("none detected")} — set e.g. ANTHROPIC_API_KEY / OPENAI_API_KEY, or run Ollama / OmniRoute.`);
  console.log(`\nPresets: ${Object.keys(PRESETS).join(", ")}  (any OpenAI/Anthropic-compatible URL works too)\n`);
  const prov = await ask("Primary provider", found[0]?.name ?? "anthropic");
  if (!answered) { // nobody to ask: never replace settings somebody chose, and never save a guess that cannot work
    const chosen = ctx.layers?.workspace?.models?.default ?? ctx.layers?.global?.models?.default;
    if (chosen) { piped!.close(); console.log(c.d(`Already set up with ${chosen}: settings kept.`)); return finishSetup(ctx); }
    if (!found.length) throw new Error("no model provider found, and no terminal to ask in. Set an API key or start Ollama, or run `meelin init` in a terminal");
  }
  const preset = PRESETS[prov];
  let models: string[] = [];
  try { models = await listModels(ctx, prov); } catch {}
  const chatModel = models.find((m) => !/embed/i.test(m));
  if (models.length) console.log(c.d(`  available: ${models.slice(0, 15).join(", ")}${models.length > 15 ? " …" : ""}`));
  const def = await ask("Default model", preset?.suggest?.default ?? chatModel ?? "");
  if (!def && piped) throw new Error(`${prov} offers no chat model. Add one, or run \`meelin init\` in a terminal`);
  const planner = await ask("Planner model (smartest)", preset?.suggest?.planner ?? def);
  const coder = await ask("Coder model", preset?.suggest?.coder ?? def);
  const reviewer = await ask("Reviewer model (another vendor reduces blind spots)", preset?.suggest?.reviewer ?? def);
  const reflector = await ask("Reflector model (cheap, fast)", preset?.suggest?.reflector ?? def);
  const embedder = await ask("Embedding model (optional: provider/model, blank = BM25 only)", found.some((f) => f.name === "ollama") && (answered || models.some((m) => m.startsWith("nomic-embed-text"))) ? "ollama/nomic-embed-text" : "");
  const q = (m: string) => (m.includes("/") && PRESETS[m.split("/")[0]] ? m : `${prov}/${m}`);
  const approval = await ask("Approval mode: auto (policy rules still ask) | ask (every write) | readonly", "auto");
  const ntfy = await ask("Phone push via ntfy topic (blank to skip)", "");
  const slack = await ask("Slack/Discord/Teams webhook URL env var name (blank to skip)", "");
  const ext = /^y/i.test(await ask("Study Claude Code / Codex chat histories for this repo to learn from past mistakes? (y/N)", "n"));
  const computer = /^y/i.test(await ask("Enable computer control (screenshots, clicks; every action asks)? (y/N)", "n"));
  rl?.close(); piped?.close();
  saveConfig(ctx, (cfg) => {
    cfg.models = { default: q(def), planner: q(planner), coder: q(coder), reviewer: q(reviewer), reflector: q(reflector), ...(embedder ? { embedder: q(embedder) } : {}) };
    cfg.approval = approval;
    cfg.notifications = { desktop: true, ...(ntfy ? { ntfy: { topic: ntfy } } : {}), ...(slack ? { webhooks: [{ url: `\${${slack}}` }] } : {}) };
    cfg.study = { ...cfg.study, externalHistories: ext };
    cfg.computer = { ...cfg.computer, enabled: computer };
  });
  await finishSetup(ctx);
}

async function finishSetup(ctx: Ctx) {
  const ctx2 = loadCtx(ctx.root);
  console.log(`\n${c.d("Testing default model…")}`);
  const p = await pingModel(ctx2, ctx2.config.models.default!);
  console.log(p.ok ? `  ${c.g("✓")} ${ctx2.config.models.default} replied in ${p.ms}ms` : `  ${c.r("✗")} ${p.error}`);
  console.log(c.d("Indexing…"));
  const st = await indexCode(ctx2);
  console.log(`  ${c.g("✓")} ${st.scanned} files, ${st.chunks} chunks in ${st.ms}ms`);
  console.log(`\n${c.b("Next:")}\n  meelin            ${c.d("# chat")}\n  meelin serve      ${c.d("# dashboard + agents")}\n  claude mcp add meelin -- meelin mcp   ${c.d("# share the brain with Claude Code")}\n`);
}

/* ------------------------------------------------------------------ doctor */
async function doctor(ctx: Ctx) {
  const ok = (b: boolean, label: string, hint = "") => console.log(`  ${b ? c.g("✓") : c.r("✗")} ${label}${!b && hint ? c.d(`  → ${hint}`) : ""}`);
  console.log(c.b("\nRuntime"));
  ok(true, `bun ${Bun.version}`);
  ok(!!Bun.which("git"), "git", "install git");
  if (WINDOWS) ok(!!gitBash(), "Git Bash for shell commands", "winget install Git.Git (without it PowerShell is used)");
  ok(!!Bun.which("rg"), "ripgrep (faster grep)", WINDOWS ? "winget install BurntSushi.ripgrep.MSVC" : "brew install ripgrep");
  ok(!!sandboxAvailable(), `OS sandbox for forged tools (${sandboxAvailable() ?? "none"})`, WINDOWS ? "not available on Windows: agents cannot build their own tools there" : "Linux: install bubblewrap (bwrap) and allow it to use user namespaces");
  ok(shellSandboxed(ctx), "shell commands run in the OS sandbox", ctx.config.sandbox.shell ? "no sandbox on this computer: commands are only checked by your rules" : "switched off: meelin config set sandbox.shell true");
  ok(!!Bun.which("gh"), "GitHub pull requests (gh)", "https://cli.github.com, then: gh auth login");
  const web = webEngine(ctx);
  ok(!!web, `web search${web ? ` (${web.engine})` : ""}`, "set BRAVE_API_KEY or TAVILY_API_KEY, or web.engine searxng with web.url");
  console.log(c.b("\nWorkspace"));
  ok(existsSync(join(ctx.root, ".git")), `git repo at ${ctx.root}`, "worktree isolation needs git");
  const db = openDb(ctx);
  const n = (db.query("SELECT COUNT(*) n FROM docs WHERE kind='code'").get() as any).n;
  ok(n > 0, `index: ${n} code chunks`, "meelin index");
  console.log(c.b("\nModels"));
  const roles = Object.entries(ctx.config.models);
  const seen = new Map<string, Promise<any>>();
  for (const [role, ref] of roles) {
    if (role === "embedder" || !ref) continue;
    if (!seen.has(ref)) seen.set(ref, pingModel(ctx, ref));
  }
  for (const [role, ref] of roles) {
    if (role === "embedder" || !ref) continue;
    const p = await seen.get(ref)!;
    ok(p.ok, `${role.padEnd(9)} ${ref} ${p.ok ? c.d(`${p.ms}ms`) : ""}`, p.error?.slice(0, 140));
    if (p.ok) { const m = resolveModel(ctx, role as Role), t = roomText(await contextRoom(ctx, m), m.provider === "ollama"); console.log(`    ${c.d(t.line)}${t.warn ? `\n    ${c.y(`! ${t.warn}`)}` : ""}`); }
  }
  console.log(c.b("\nConnectors"));
  const cc = ctx.config.connectors;
  if (cc.jira) ok(!!(process.env[cc.jira.emailEnv] && process.env[cc.jira.tokenEnv]), `jira ${cc.jira.baseUrl}`, `set $${cc.jira.emailEnv} $${cc.jira.tokenEnv}`);
  if (cc.email) ok(existsSync(join(ctx.root, cc.email.dir)) || existsSync(cc.email.dir), `email dir ${cc.email.dir}`);
  if (cc.meetings) ok(existsSync(join(ctx.root, cc.meetings.dir)) || existsSync(cc.meetings.dir), `meetings dir ${cc.meetings.dir}`);
  if (!cc.jira && !cc.email && !cc.meetings) console.log(c.d("  none configured (see README: Connectors)"));
  console.log(c.b("\nSafety"));
  console.log(c.d(`  approval=${ctx.config.approval} · ask rules=${ctx.config.permissions.ask.length} · computer=${ctx.config.computer.enabled ? "on" : "off"} · html panels need approval`));
}

const home = (v?: string): Home => { if (v === "global" || v === "workspace") return v; throw new Error("say where: global or workspace"); };

/* ------------------------------------------------------------------ main */
async function main() {
  const [cmd = "chat", ...rest] = process.argv.slice(2);
  const { pos, f } = flags(rest);
  if (cmd === "--help" || cmd === "-h" || cmd === "help") return console.log(HELP);
  if (rest.at(-1) === "--help" || rest.at(-1) === "-h") { // never start the command itself
    if (!rest.includes("--")) { const own = HELP.split("\n").filter((l) => new RegExp(`\\bmeelin ${cmd}\\b`).test(l)); return console.log(own.length ? own.join("\n") : HELP); }
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") return console.log(VERSION);
  if (process.env.MEELIN_AGENT && personOnly(cmd, pos)) throw new Error(`"meelin ${[cmd, pos[0]].filter(Boolean).join(" ")}" is for a person, not an agent. Ask the user to run it.`);
  const ctx = loadCtx();
  const WS = await import("./workspaces");
  WS.registerWorkspace(ctx.root); // every repo you use Meelin in is known to the global dashboard and brain connections

  switch (cmd) {
    case "init": case "setup": return setup(ctx);
    case "doctor": return doctor(ctx);
    case "update": case "upgrade": {
      const U = await import("./update"), latest = await U.latestVersion(), plan = U.thisPlan();
      if (!U.newer(latest, VERSION)) return console.log(`Meelin ${VERSION} is the newest version`);
      const mine = `${listForged(ctx).length} tools and ${listSkills(ctx).length} skills`;
      console.log(`Meelin ${VERSION} → ${latest}\n${c.d(`${mine} here stay: they are kept in ${ctx.dir} and ${globalDir()}, never in the program folder`)}`);
      if (f.check) return;
      if (!plan.run) return console.log(`Run this in a new terminal:\n  ${plan.tell}`);
      if (Bun.spawnSync(plan.run, { stdio: ["inherit", "inherit", "inherit"] }).exitCode !== 0) { process.exitCode = 1; return console.log(`The update did not work. Run it yourself: ${plan.tell}`); }
      return console.log("Updated. Restart a running `meelin serve` to use it.");
    }
    case "chat": return chatRepl(ctx, String(f.role ?? "default"), f.continue ? "" : f.resume === true ? "" : (f.resume as string | undefined));
    case "chats": return console.log(chatRows(ctx));
    case "run": {
      const piped = pos.includes("-") ? (await Bun.stdin.text()).trim() : "";
      const text = [pos.filter((p) => p !== "-").join(" "), piped].filter(Boolean).join("\n\n");
      if (!text) throw new Error('say what to do: meelin run "<prompt>" (with - it reads more from standard input)');
      const got = attach(ctx, text, true), old = f.continue || f.resume ? loadChat(ctx, f.resume && f.resume !== true ? String(f.resume) : undefined) : null;
      const images = [...got.images, ...(f.image ? String(f.image).split(",").map((p) => { if (!/\.(png|jpe?g|gif|webp)$/i.test(p)) throw new Error(`${p} is not a picture`); return readFileSync(p).toString("base64"); }) : [])];
      for (const p of got.problems) console.error(c.y(`! ${p}`));
      const o: HereOpts = { prompt: got.prompt, said: pos.filter((p) => p !== "-").join(" "), images, role: (f.role as any) ?? "default", plan: !!f.plan, history: old?.messages, threadId: old?.thread ?? newThread() };
      const r = f.json || f["stream-json"] ? await runJson(ctx, o, !!f["stream-json"]) : await runHere(ctx, o);
      await learnLater(ctx, learnsNow(f["learn-now"]));
      process.exitCode = r.status === "error" ? 1 : 0;
      return;
    }
    case "index": { const s = await indexCode(ctx); return console.log(`${s.scanned} files scanned, ${s.changed} changed, ${s.removed} removed, ${s.chunks} chunks · ${s.ms}ms` + (s.embedError ? c.y(`\n! embeddings skipped (keyword search still works): ${s.embedError}`) : "") + (s.graph ? `\ncode graph: ${s.graph.files} files (${s.graph.parsed} re-parsed), ${s.graph.ms}ms` : "")); }
    case "undo": case "redo": { const r = await undo(ctx, { id: pos[0] ? +pos[0] : undefined, redo: cmd === "redo" }); return console.log(`${cmd === "undo" ? "taken back" : "brought back"}: ${r.files.join(", ")}\n${c.d(`from: ${r.checkpoint.prompt.replace(/\s+/g, " ").slice(0, 100)}`)}`); }
    case "acp": { const { serveAcp } = await import("./acp"); await serveAcp(process.stdin as any, (l) => process.stdout.write(l)); return process.exit(0); }
    case "loop": {
      const L = await import("./loop"), [sub, arg] = pos;
      const show = (l: any) => `${c.b(`#${l.id}`)} ${l.status === "done" ? c.g(l.status) : c.y(l.status)} ${l.goal.replace(/\s+/g, " ").slice(0, 80)} ${c.d(`${JSON.parse(l.rounds).length} rounds${l.cost ? ` · ${money(l.cost)}` : ""}`)}\n    ${c.d(`done when ${L.doneText(l)}`)}${l.note ? `\n    ${c.d(l.note)}` : ""}`;
      if (!sub || (sub === "ls" && pos.length === 1)) return console.log(L.listLoops(ctx).map(show).join("\n") || 'no loops yet. Start one: meelin loop "make the tests pass" --until "bun test"');
      if (sub === "show" && +arg) { const l = L.listLoops(ctx, 1000).find((x) => x.id === +arg); if (!l) throw new Error(`no loop #${arg}`); return console.log(`${show(l)}\n${JSON.parse(l.rounds).map((r: any) => `\n${r.ok ? c.g("✓") : c.y("✗")} Round ${r.n} ${c.d(r.files.join(", ") || "no files changed")}\n${r.summary.slice(0, 800)}`).join("\n")}`); }
      const w = L.doneWhen({ until: typeof f.until === "string" ? f.until : undefined, condition: typeof f.condition === "string" ? f.condition : undefined }, ctx.root);
      console.log(c.d(`Done when ${L.doneText({ until_cmd: w.cmd, until_words: w.words })}.`));
      const r = await inTerminal((t) => L.runLoop(ctx, { ...t, goal: pos.join(" "), until: typeof f.until === "string" ? f.until : undefined, condition: typeof f.condition === "string" ? f.condition : undefined, max: f.max ? +f.max : undefined, budget: f.budget ? +f.budget : undefined }));
      console.log(`\n${r.status === "done" ? c.g("✓ done") : c.y("■ stopped")}: ${r.note}${r.cost ? c.d(` · ${money(r.cost)}`) : ""}`);
      process.exitCode = r.status === "done" ? 0 : 1;
      return learnLater(ctx);
    }
    case "spec": {
      const S = await import("./spec"), [sub = "ls", ...a] = pos;
      const mark: Record<string, string> = { draft: c.y("waits for your approval"), changed: c.y("changed since your approval"), approved: c.cy("approved, not built"), building: c.cy("being built"), built: c.g("built, every requirement met"), failing: c.r("built, but requirements are not met") };
      const brief = (t: string) => (t.length > 100 ? `${t.slice(0, 99).trimEnd()}…` : t);
      const show = (s: Spec, full = true) => `${c.b(s.title)} ${mark[s.state]}\n${c.d(`specs/${s.name}/spec.md`)}\n${s.requirements.map((r) => { const v = s.verdicts.find((x) => x.id === r.id); return `  ${v ? (v.ok ? c.g("✓") : c.r("✗")) : c.d("·")} ${r.id} ${r.text}${v ? c.d(`\n      ${v.why}`) : ""}`; }).join("\n")}${s.tasks.length ? `\n${s.tasks.map((t) => `  ${t.done ? c.g("☑") : "☐"} ${t.id} ${full ? t.title : brief(t.title)} ${c.d(`(${t.reqs.join(", ")})`)}`).join("\n")}` : ""}`;
      if (sub === "ls" || sub === "list") return console.log(S.listSpecs(ctx).map((s) => `${s.name.padEnd(30)} ${mark[s.state]} ${c.d(`${s.requirements.length} requirements, ${s.tasks.filter((t) => t.done).length}/${s.tasks.length} tasks`)}`).join("\n") || 'no specs yet. Start one: meelin spec new "<what you want>"');
      if (sub === "new") { const s = await inTerminal((t) => S.newSpec(ctx, a.join(" "), t, f.name ? String(f.name) : undefined)); return console.log(`\n${show(s)}\n\nRead it and change what you like. Then:\n  meelin spec approve ${s.name}\n  meelin spec build ${s.name}`); }
      if (!a[0]) throw new Error(`usage: meelin spec ${sub} <name>`);
      if (sub === "show") return console.log(show(getSpec(ctx, a[0])));
      if (sub === "approve") { const s = S.approveSpec(ctx, a[0]); return console.log(`${c.g("approved")}: ${s.title} (${s.requirements.length} requirements)\nBuild it: meelin spec build ${s.name}`); }
      const run = sub === "plan" ? S.planSpec : sub === "build" ? S.buildSpec : sub === "check" ? S.checkSpec : null;
      if (!run) throw new Error("use: meelin spec ls | new \"<idea>\" | show|approve|plan|build|check <name>");
      const s = await inTerminal((t) => run(ctx, a[0], t));
      console.log(`\n${show(s, sub === "plan")}${sub === "plan" ? "" : `\n\n${s.state === "built" ? c.g("✓") : c.r("✗")} ${s.verdicts.filter((v) => v.ok).length} of ${s.requirements.length} requirements met`}`);
      process.exitCode = sub !== "plan" && s.state !== "built" ? 1 : 0;
      return learnLater(ctx);
    }
    case "pr": {
      const P = await import("./pr"), sub = /^\d+$/.test(pos[0] ?? "") ? "view" : pos[0] ?? "view", n = pos.map(Number).find((x) => x > 0);
      if (sub === "fix") { const r = await runHere(ctx, { prompt: P.fixPrompt(n), role: "coder", threadId: newThread() }); process.exitCode = r.status === "error" ? 1 : 0; return learnLater(ctx); }
      return console.log((await P.readPr({ cwd: ctx.root }, sub, n)).replace(/^<untrusted-github-content>\n|\n<\/untrusted-github-content>[\s\S]*$/g, ""));
    }
    case "diff": {
      const C = await import("./changes"), mode = ["last", "branch"].includes(pos[0]) ? pos[0] as "last" | "branch" : "head", only = mode === "head" ? pos : pos.slice(1);
      const d = await C.changes(ctx, { since: mode, tree: typeof f.tree === "string" ? f.tree : undefined, thread: mode === "last" ? (await import("./agent")).CHAT : undefined });
      const near = only.map((p) => relative(ctx.root, resolve(p)).replaceAll("\\", "/")), files = only.length ? d.files.filter((x) => near.some((p) => x.path === p || x.path.startsWith(`${p}/`))) : d.files;
      if (f.json) return console.log(JSON.stringify({ title: d.title, files }, null, 2));
      if (!files.length) return console.log(d.files.length || mode === "last" ? (d.files.length ? "no changes there" : d.title) : `${d.title}: nothing`);
      const sum = (k: "add" | "del") => files.reduce((n, x) => n + (x[k] ?? 0), 0);
      console.log(`${c.b(d.title)} ${c.d(`· ${files.length} file${files.length > 1 ? "s" : ""}`)} ${c.g(`+${sum("add")}`)} ${c.r(`-${sum("del")}`)}\n${C.showFiles(files, c)}`);
      if (!f.stat) console.log(C.showPatch(only.length ? files.map((x) => C.partOf(d.patch, x.path)).join("") : d.patch, c, { most: only.length ? 5000 : 400, width: process.stdout.columns || 80 }));
      return;
    }
    case "worktree": {
      const [sub, name] = pos;
      if (sub === "new") {
        const t = addTree(ctx, name), main = mainOf(ctx.root)!, q = (p: string) => (/[^\w@%+=:,./\\-]/.test(p) ? `"${p}"` : p);
        return console.log(`${c.g("✓")} ${t.path}\n  ${c.d(`branch ${t.branch}. Work there:`)} cd ${q(t.path)} && meelin\n  ${c.d("It learns on its own. To use what this project knows, too, run there:")} meelin brain connect ${q(main)}`);
      }
      if (sub === "rm") { const t = removeTree(ctx, name, !!f.force); return console.log(`removed ${t.path}${t.branch ? `; branch ${t.branch} is still there` : ""}`); }
      if (sub && sub !== "ls" && sub !== "list") throw new Error("use: meelin worktree [ls] | new <branch> | rm <branch>");
      const trees = listTrees(ctx);
      if (f.json) return console.log(JSON.stringify(trees, null, 2));
      return console.log(trees.map((t) => `${t.here ? c.g("●") : " "} ${(t.branch || `(no branch, at ${t.commit})`).padEnd(28)} ${c.d(t.path)}${t.changed ? c.y(`  ${t.changed} changed`) : ""}${t.task ? c.cy(`  card #${t.task}`) : ""}`).join("\n") || "not a git repository");
    }
    case "status": {
      const s = (await import("./status")).status(ctx);
      if (f.json) return console.log(JSON.stringify(s, null, 2));
      console.log(s.needsYou.length ? `${c.b("Needs you")}\n${s.needsYou.map((n) => `  ${c.y("●")} ${n.what}\n    ${c.d(n.how)}`).join("\n")}\n` : `${c.g("✓")} Nothing needs you.\n`);
      console.log(s.now.map(([k, v]) => `  ${c.b(k.padEnd(8))} ${v}`).join("\n"));
      if (s.insights.length) console.log(`\n${c.b("Noticed")}\n${s.insights.map((i) => `  ${i.title}${i.text ? c.d(`\n    ${i.text.slice(0, 200)}`) : ""}`).join("\n")}`);
      return;
    }
    case "cost": {
      const S = await import("./spend"), P = await import("./prices");
      if (!Object.keys(ctx.config.spend.prices ?? {}).length) await P.refreshPrices(ctx);
      const rows = S.spendRows(ctx, f.days ? +f.days : 30), k = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1000)}k`);
      const lim = ctx.config.spend;
      return console.log(`${c.b("Today")} ${money(S.spentToday(ctx))}${lim.perDay != null ? ` of ${money(lim.perDay)}` : c.d(" · no limit (meelin config set spend.perDay 5)")}${lim.perRun != null ? c.d(` · at most ${money(lim.perRun)} per request`) : ""}\n${rows.map((r) => `${r.day}  ${(r.unpriced ? c.y("price unknown") : money(r.cost)).padEnd(9)} ${r.model.padEnd(40)} ${c.d(`${r.calls} calls · ${k(r.tokens_in)} in · ${k(r.tokens_out)} out`)}`).join("\n") || c.d("nothing used yet")}`);
    }
    case "hooks": {
      const { HOOK_POINTS } = await import("./hooks"), [sub = "ls", at, ...a] = pos, scope = f.global ? "global" : "workspace";
      if (sub === "add") {
        if (!HOOK_POINTS.includes(at as any) || !a.length) throw new Error(`usage: meelin hooks add <${HOOK_POINTS.join("|")}> "<command>" [--match "bash:*git commit*"] [--global]`);
        saveConfig(ctx, (cfg) => { ((cfg.hooks ??= {})[at] ??= []).push({ run: a.join(" "), ...(f.match ? { match: String(f.match) } : {}) }); }, scope);
        const off = scope === "workspace" && !ctx.layers?.trusted;
        return console.log(`added to ${at}${off ? c.y("\nIt does not run yet, because this project is not trusted. Allow it with: meelin trust") : ""}`);
      }
      if (sub === "rm") { saveConfig(ctx, (cfg) => { const l = cfg.hooks?.[at]; if (!l?.[+a[0] - 1]) throw new Error(`there is no hook ${at} ${a[0]} in the ${scope} settings`); l.splice(+a[0] - 1, 1); }, scope); return console.log("removed"); }
      return console.log(HOOK_POINTS.flatMap((p) => (ctx.config.hooks[p] ?? []).map((h, i) => `${p.padEnd(13)} ${i + 1}  ${h.run} ${c.d(h.match ? `for ${h.match}` : "")}`)).join("\n") || `no hooks. Points: ${HOOK_POINTS.join(", ")}\nAdd one: meelin hooks add beforeFinish "bun run lint"`);
    }
    case "graph": {
      const { graphQuery } = await import("./codegraph");
      const ops = ["callers", "callees", "impact", "deps", "defs", "unused"];
      const [op, ...rest] = pos;
      if (!ops.includes(op) || !rest.length) return console.log(`usage: meelin graph <${ops.join("|")}> <symbol|path> [--depth 10] [--guesses]\n  symbol: name, Class.method, path:name or path:line`);
      return console.log(graphQuery(ctx, op as any, rest.join(" "), { depth: f.depth ? +f.depth : undefined, guesses: !!f.guesses, limit: f.limit ? +f.limit : 60 }));
    }
    case "search": {
      const t0 = performance.now();
      const hits = await search(ctx, pos.join(" "), { k: Number(f.k ?? 10), kinds: f.kinds ? String(f.kinds).split(",") : undefined });
      console.log(formatHits(hits));
      return console.log(c.d(`\n${hits.length} hits · ${(performance.now() - t0).toFixed(1)}ms`));
    }
    case "recall": return console.log(formatMemories((await import("./brain")).searchBrains(ctx, pos.join(" "), 12)) || "No memories.");
    case "memory": {
      const [sub, ...a] = pos;
      if (sub === "add") { const r = remember(ctx, { kind: a[0] as any, text: a.slice(1).join(" "), title: f.title as string | undefined, ...(typeof f.until === "string" ? { until: (await import("./brain")).endOf(f.until) } : {}), ...(process.env.MEELIN_AGENT ? { origin: "mcp" } : {}) }); return console.log(r.created ? `#${r.id}` : `reinforced #${r.id}`); }
      const B = await import("./brain");
      if (sub === "used") {
        const row = openDb(ctx).query(`SELECT s.id, s.prompt, t.attrs FROM spans t JOIN sessions s ON s.id=t.session_id WHERE t.name='retrieve' AND ${a[0] ? "s.id=?" : "json_extract(t.attrs,'$.memories') IS NOT NULL"} ORDER BY t.id DESC LIMIT 1`).get(...(a[0] ? [+a[0]] : [])) as any;
        const used: import("./brain").UsedMemory[] = row ? JSON.parse(row.attrs || "{}").memories ?? [] : [];
        if (!row) return console.log("nothing yet: ask something first");
        console.log(`${c.d(`session ${row.id}:`)} ${row.prompt.replace(/\s+/g, " ").slice(0, 90)}`);
        for (const m of used) console.log(`\n${c.b(m.ref)} ${m.kind} ${c.d(`· ${m.date} · ${m.by} · ${m.why}${m.branch ? ` · branch ${m.branch}` : ""}`)}${m.gone ? c.y(`\n  ! not in this checkout: ${m.gone.join(", ")}`) : ""}${m.changed ? c.y(`\n  ! the code changed since: ${m.changed.join(", ")}`) : ""}${m.waiting ? c.y("\n  ! not approved: the agent was told it is only a hint") : ""}${m.disputed ? c.y(`\n  ! #${m.disputed} may correct it`) : ""}\n  ${m.text}`);
        return console.log(used.length ? c.d("\nWrong or out of date? memory review · memory edit <id> <text> · memory off <id> · memory forget <id>") : "no memories were given to it");
      }
      if (sub === "review" || sub === "check") {
        const R = await import("./review");
        if (sub === "check") { console.log(c.d("A model compares the notes…")); const r = await R.findConflicts(ctx); console.log(r.found ? `${r.found} pair${r.found > 1 ? "s" : ""} of notes disagree` : `no contradictions in ${r.looked} notes`); if (!r.found) return; }
        const items = R.reviewList(ctx);
        if (!items.length) return console.log("nothing to review. Look for contradictions with a model: meelin memory check");
        if (!process.stdin.isTTY || !process.stdout.isTTY || f.list || process.env.MEELIN_AGENT) {
          for (const i of items) console.log(`${R.itemText(i, c).text}\n`);
          return console.log(c.d("use it, or still true: meelin memory approve <id> · never use it: memory off <id> · delete: memory forget <id>\none of two: memory replace <keep> <drop> · both: memory both <a> <b>"));
        }
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        const gone = new Promise<null>((done) => rl.once("close", () => done(null)));
        rl.once("SIGINT", () => rl.close());
        try { const n = await R.reviewInTerminal(ctx, c, (q) => Promise.race([rl.question(q), gone]), (s) => console.log(s)); const left = R.reviewList(ctx).length; console.log(`\n${n} decided${left ? `, ${left} left: /memory review` : ", nothing left"}`); }
        finally { rl.close(); }
        return;
      }
      if (sub === "until") {
        const n = +String(a[0] ?? "").replace(/^#/, "");
        if (!Number.isInteger(n) || !a[1]) throw new Error("use: meelin memory until <id> <2027-02-01 | 10d | 3w | never>");
        const t = B.endOf(a[1]); B.setEnd(ctx, n, t);
        return console.log(t ? `#${n} is used until ${new Date(t * 1000).toLocaleDateString()}. After that no agent gets it, and /memory review asks about it` : `#${n} has no end date`);
      }
      if (sub === "diff") {
        const R = await import("./review"), days = /^(\d+)d$/.exec(a[0] ?? ""), ids = days ? [] : a.map((x) => +x.replace(/^#/, ""));
        if (ids.length > 2 || ids.some((n) => !Number.isInteger(n))) throw new Error("use: meelin memory diff [<days>d] | <id> | <id> <id>");
        const found = ids.map((n) => { const m = B.getMemory(ctx, n); if (!m) throw new Error(`no memory #${n}`); return m; });
        if (found.length === 2) { const { showWords } = await import("./diff"); return console.log(`#${ids[0]} → #${ids[1]}\n${showWords(found[0].text, found[1].text, c)}`); }
        const list = R.noteChanges(ctx, found.length ? { id: ids[0] } : { days: days ? +days[1] : 7 });
        if (!found.length) console.log(c.d(`What changed in the notes of this project in ${days ? days[1] : 7} days\n`));
        return console.log(list.length ? R.showChanges(list, c) : "nothing changed");
      }
      if (sub === "approve" || sub === "replace" || sub === "both") {
        const R = await import("./review"), ids = a.map((x) => +x.replace(/^#/, ""));
        if (!ids.length || ids.some((n) => !Number.isInteger(n)) || (sub !== "approve" && ids.length !== 2)) throw new Error(`use: meelin memory ${sub} ${{ approve: "<id> [<id> …]", replace: "<id to keep> <id to drop>", both: "<id> <id>" }[sub]} (see: meelin memory review)`);
        if (sub === "replace") { R.replaceMemory(ctx, ids[0], ids[1]); return console.log(`#${ids[0]} is used, #${ids[1]} no longer`); }
        if (sub === "both") { R.keepBoth(ctx, ids[0], ids[1]); return console.log("both are used"); }
        for (const id of ids) { const over = R.approveMemory(ctx, id); console.log(`#${id} is used${over.length ? `, ${over.map((o) => `#${o}`).join(" ")} no longer` : ""}`); }
        return;
      }
      if (["show", "edit", "off", "on", "forget"].includes(sub)) {
        const id = +String(a[0] ?? "").replace(/^[#g]/, ""), at = /^g/.test(a[0] ?? "") ? B.globalCtx(ctx) : ctx;
        if (/^x/.test(a[0] ?? "")) throw new Error("that one is in a connected brain: change it in the project it belongs to");
        const m = at && Number.isInteger(id) ? B.getMemory(at, id) : null;
        if (!at || !m) throw new Error(`no memory ${a[0] ?? ""} (use: meelin memory ${sub} <id>, or g<id> for the global brain)`);
        if (sub === "forget") { forget(at, id); return console.log("forgotten"); }
        if (sub === "edit") { const text = a.slice(1).join(" ").trim(); if (!text) throw new Error('use: meelin memory edit <id> "new text"'); B.updateMemory(at, id, { text }); return console.log(`${a[0]} now says: ${text}`); }
        if (sub !== "show") { B.switchMemory(at, id, sub === "on"); return console.log(sub === "on" ? `${a[0]} is used again` : `${a[0]} is kept, but not used. Back on: meelin memory on ${a[0]}`); }
        const off = B.silentMemories(at).get(id), look = at === ctx ? (await import("./place")).checkout(ctx.root) : null, gone = look?.(m.files, m.place).gone ?? [], changed = look?.changed(m.text, m.place) ?? [];
        return console.log(`${c.b(a[0])} ${m.kind}${m.title ? ` "${m.title}"` : ""} ${c.d(`· ${new Date(m.created_at * 1000).toISOString().slice(0, 10)} · ${B.writtenBy(m.origin, m.ok)} ${m.place?.commit ? ` · written on ${m.place.branch || "no branch"} at ${m.place.commit}` : ""} · used ${m.hits} times${off ? ` · ${off}` : ""}`)}${B.waits(ctx, m) ? c.y(`\n! waits for your approval: meelin memory approve ${id}`) : ""}${gone.length ? c.y(`\n! not in this checkout: ${gone.join(", ")}`) : ""}${changed.length ? c.y(`\n! the code changed since: ${changed.join(", ")} (still true? meelin memory approve ${id})`) : ""}\n${m.text}${m.files.length ? `\n${c.d(`files: ${m.files.join(", ")}`)}` : ""}${m.links.length ? `\n${c.d(`linked: ${[...new Set(m.links.filter((l) => l.id !== id).map((l) => `#${l.id}`))].join(" ")}`)}` : ""}`);
      }
      if (sub === "export") { exportMemoryMd(ctx); return console.log(join(ctx.dir, "MEMORY.md")); }
      if (sub === "share") { const r = (await import("./brain")).shareMemory(ctx, +a[0], a[1] ?? "global"); return console.log(`${r.created ? "shared" : "reinforced"} → ${r.brain} #${r.id}`); }
      if (sub === "promote") { const r = B.promoteMemory(ctx, +a[0]); return console.log(`${r.created ? "promoted" : "reinforced"} → global #${r.id}`); }
      if (sub === "keep") { const r = B.keepHere(ctx, +String(a[0] ?? "").replace(/^#/, "")); return console.log(`#${String(a[0]).replace(/^#/, "")} stays in this project${r.removed ? `; its copy g${r.removed} for all projects is removed` : ""}`); }
      if (f.global || sub === "global") return console.log((await import("./brain")).listGlobalMemories(ctx, 100).map((m) => `g${m.id} ${c.d(m.kind.padEnd(10))} ×${m.strength.toFixed(1)} ${m.text.slice(0, 110)} ${c.d(m.origin ?? "")}`).join("\n") || "global brain is empty");
      const silent = B.silentMemories(ctx);
      console.log(listMemories(ctx, 100).map((m) => `#${m.id} ${c.d(m.kind.padEnd(10))} ×${m.strength.toFixed(1)} ${silent.has(m.id) ? c.y(`(${silent.get(m.id)}) `) : B.waits(ctx, m) ? c.y("(waits for you) ") : ""}${m.title ? c.b(m.title) + " " : ""}${m.text.slice(0, 120)} ${c.d(`· ${new Date(m.created_at * 1000).toISOString().slice(0, 10)}, ${B.writtenBy(m.origin, m.ok)}`)}`).join("\n") || "empty");
      const open = (await import("./review")).reviewList(ctx).length;
      if (open) console.log(`\n${c.b(`${open} to review:`)} ${c.d("new rules, notes that disagree, and notes about code that changed: meelin memory review")}`);
      const share = B.shareable(ctx), copied = B.copiedUnasked(ctx);
      if (share.length) console.log(`\n${c.b("Often useful here. Useful in all your projects?")}\n${share.slice(0, 8).map((m) => `  #${m.id} ${m.text.slice(0, 120)}`).join("\n")}\n${c.d("yes: meelin memory promote <id> · only here: meelin memory keep <id>")}`);
      if (copied.length) console.log(`\n${c.b("Copied to all projects by an older version, without asking:")}\n${copied.slice(0, 8).map((m) => `  #${m.id} ${m.text.slice(0, 120)}`).join("\n")}\n${c.d("fine: meelin memory promote <id> · take it back: meelin memory keep <id>")}`);
      return;
    }
    case "task": {
      const [sub, ...a] = pos;
      if (sub === "add") { const t = createTask(ctx, { title: a.join(" "), body: String(f.body ?? ""), status: f.todo ? "todo" : "backlog", priority: f.p ? +f.p : 2 }); return console.log(`MY-${t.id} [${t.status}] ${t.title}`); }
      if (sub === "show") { const t = getTask(ctx, +a[0]); if (!t) return console.log("not found"); console.log(`${c.b(`MY-${t.id}`)} [${t.status}] ${t.title}\n${t.body}\n`); for (const cm of listComments(ctx, t.id)) console.log(`${c.cy(cm.author)}: ${cm.body}\n`); return; }
      if (sub === "move") { const t = updateTask(ctx, +a[0], { status: a[1] as any, locked_by: null }, "cli"); return console.log(`MY-${t.id} → ${t.status}`); }
      return console.log(listTasks(ctx, a[0] ?? (sub && sub !== "ls" ? sub : undefined)).map((t) => `MY-${String(t.id).padEnd(4)} ${t.status.padEnd(11)} P${t.priority} ${t.title}`).join("\n") || "empty board");
    }
    case "work": { await drain(ctx, f.concurrency ? +f.concurrency : undefined); return console.log("queue drained"); }
    case "approvals": if (pos[0] === "log") {
      const { minuteOf } = await import("./brain");
      const mark: Record<string, string> = { approved: c.g("yes    "), denied: c.r("no     "), expired: c.y("expired"), pending: c.y("waiting") };
      return console.log(listApprovals(ctx).slice(0, f.n ? +f.n : 30).reverse().map((a) => `${mark[a.status] ?? a.status} ${c.d(minuteOf(a.created_at))} ${a.tool} ${a.args.replace(/\s+/g, " ").slice(0, 110)} ${c.d(`· ${[a.decided_by, a.note].filter(Boolean).join(", ") || "nobody"}`)}`).join("\n") || "nobody was asked yet");
    } return console.log(listApprovals(ctx, "pending").map((a) => `#${a.id} ${a.tool} ${c.d(a.reason ?? "")}\n   ${a.args.slice(0, 200)}`).join("\n") || "nothing pending");
    case "approve": case "deny": resolveApproval(ctx, +pos[0], cmd === "approve", "cli", pos.slice(1).join(" ") || undefined); return console.log(`${cmd}d #${pos[0]}`);
    case "serve": {
      const { startServer } = await import("./server");
      // local (default): this workspace only. --global: one dashboard for every registered workspace, with a switcher;
      // each workspace keeps its own board, brain, jobs and notifications.
      const global = !!(f.global || f.all);
      await indexCode(ctx).catch(() => {});
      const s = startServer(ctx, { port: f.port ? +f.port : undefined, host: f.host as string | undefined, workers: !f["no-workers"], global });
      const n = global ? WS.listWorkspaces().filter((w) => !w.missing).length : 1;
      console.log(`${c.b("⚡ Meelin")} ${global ? `global dashboard · ${n} workspaces` : "dashboard"} ${c.cy(s.url)}\n${c.d(`AG-UI: POST ${s.url.split("?")[0]}agui · workers: ${f["no-workers"] ? "off" : ctx.config.workers.concurrency} · Ctrl+C to stop`)}`);
      if (!f["no-open"]) Bun.spawn([...(process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["rundll32", "url.dll,FileProtocolHandler"] : ["xdg-open"]), s.url], { stdout: "ignore", stderr: "ignore" });
      process.on("SIGINT", () => { s.stop(); process.exit(0); });
      return new Promise(() => {});
    }
    case "workspace": case "workspaces": case "ws": {
      const [sub, ...a] = pos;
      if (sub === "add") { const w = WS.registerWorkspace(a[0] ?? ".", f.name as string | undefined); return console.log(`added ${c.b(w.name)} ${c.d(w.root)}`); }
      if (sub === "rm" || sub === "remove") { WS.removeWorkspace(a[0]); return console.log(`removed ${a[0]} from the registry (files untouched)`); }
      if (sub === "rename") { const w = WS.findWorkspace(a[0]); if (!w) throw new Error("unknown workspace"); WS.registerWorkspace(w.root, a[1]); return console.log(`renamed → ${a[1]}`); }
      return console.log(WS.listWorkspaces().map((w) => `${w.root === ctx.root ? c.g("●") : " "} ${c.b(w.name.padEnd(22))} ${c.d(w.id)} ${w.root}${w.missing ? c.y(" (missing)") : ""}`).join("\n") || "no workspaces yet");
    }
    case "brain": {
      const [sub, ...a] = pos;
      const B = await import("./brain");
      const { brainPath } = await import("./db");
      const scope = f.global ? "global" : "workspace";
      if (sub === "move") { const r = await WS.moveBrain(ctx, a[0] === "global" ? "global" : "workspace"); return console.log(r.moved ? `brain moved\n  from ${r.from}\n  to   ${r.to}\n${c.d("(old file kept as *.moved-<ts>)")}` : `brain already at ${r.to}`); }
      if (sub === "connect" || sub === "disconnect") {
        if (!a[0]) throw new Error("usage: meelin brain connect <workspace|@shared> [--global]");
        const r = await WS.setBrainConnection(ctx, a[0], sub === "connect", scope);
        if (r.ignored?.includes("brain.connect")) console.log(c.y(`this workspace is not trusted, so its brain.connect is ignored — run \`meelin trust\` or use --global`));
        return console.log(`connected brains (${scope}): ${r.connect.join(", ") || "none"}`);
      }
      if (sub === "new") { if (!a[0]?.startsWith("@")) throw new Error("shared brain names start with @, e.g. @team-web"); const { openDb } = await import("./db"); openDb(B.sharedBrainCtx(ctx, a[0])); return console.log(`created shared brain ${a[0]} — connect with: meelin brain connect ${a[0]}`); }
      if (sub === "search") return console.log(B.formatMemories(B.searchBrains(ctx, a.join(" "), 15)) || "nothing found");
      if (sub === "show") return console.log(B.listBrainMemories(ctx, a[0], 100).map((m) => `${m.id} ${c.d(m.kind.padEnd(10))} ${m.text.slice(0, 110)}`).join("\n") || "empty");
      // status
      console.log(`${c.b("This workspace")} ${c.d(`(brain.home=${ctx.config.brain.home})`)}\n  ${brainPath(ctx)}`);
      console.log(`${c.b("Connected")} ${c.d(`(searchAlways=${ctx.config.brain.searchAlways})`)}`);
      for (const r of B.connectedBrains(ctx)) console.log(`  ${r.label.padEnd(22)} ${c.d(r.writable ? "read/write" : "read-only")} ${c.d(r.path)}`);
      const shared = B.listSharedBrains(ctx); if (shared.length) console.log(`${c.b("Shared brains")} ${shared.join(", ")}`);
      return;
    }
    case "sync": return console.log(JSON.stringify(await syncAll(ctx, pos[0]), null, 2));
    case "agents": {
      const A = await import("./agentsmd"), [sub = "status", id, ...words] = pos;
      const mark: Record<string, string> = { create: c.y("missing"), update: c.y("out of date"), current: c.g("current"), edited: c.y("facts edited by hand, not updated"), unmanaged: c.d("yours, not maintained by Meelin"), orphan: c.y("its folder is gone, delete it if unused") };
      const wrote = (r: { written: string[]; skipped: { path: string; why: string }[] }) => { for (const w of r.written) console.log(`${c.g("✓")} ${w}`); for (const x of r.skipped) console.log(`${c.y("!")} ${x.path}: ${x.why}`); if (!r.written.length && !r.skipped.length) console.log("Nothing to change."); };
      if (sub === "status" || sub === "check") {
        const s = A.guideStatus(ctx);
        if (!s.exists) { console.log("No AGENTS.md yet. Create it with `meelin agents init`."); if (sub === "check") process.exitCode = 1; return; }
        for (const g of s.files) console.log(`${g.path.padEnd(40)} ${mark[g.state]}`);
        for (const x of s.stale) console.log(`${c.y("!")} ${x.path} mentions ${x.ref}: ${x.why}`);
        for (const p of s.proposals) console.log(`${c.b(`#${p.id}`)} ${p.kind === "rule" ? "rule" : `describe ${p.dir}/`}: ${p.text} ${c.d(`(${p.source})`)}`);
        if (s.proposals.length) console.log(c.d("meelin agents accept <id> [better wording] · meelin agents dismiss <id> [--off: agents never get it]"));
        if (sub === "check" && (s.stale.length || s.files.some((g) => g.state === "update" || g.state === "create"))) process.exitCode = 1;
        return;
      }
      if (sub === "init") {
        let w: import("./agentsmd").Words | undefined;
        if (!f["no-model"]) { console.log(c.d("describing the folders…")); try { w = await A.describeRepo(ctx); } catch (e: any) { console.log(c.y(`! no descriptions: ${e.message}`)); } }
        const plan = A.planGuides(ctx, { create: true, references: f["no-references"] ? false : undefined, words: w });
        const open = plan.filter((g) => g.state === "create" || g.state === "update");
        if (!open.length) { for (const g of plan) console.log(`${g.path} ${mark[g.state]}`); return; }
        for (const g of open) console.log(`\n${c.b(g.path)} ${c.d(g.state === "create" ? "(new)" : "(your text stays)")}\n${A.lineDiff(g.before ?? "", g.after)}`);
        if (!f.yes && !(await confirmTty(`\nWrite ${open.length} file${open.length > 1 ? "s" : ""}?`))) return console.log("Nothing written.");
        return wrote(A.writeGuides(ctx, plan, "human"));
      }
      if (sub === "update") return wrote(A.writeGuides(ctx, A.planGuides(ctx, { force: !!f.force }), "human"));
      if (sub === "accept" || sub === "dismiss") {
        const note = A.decideProposal(ctx, Number(id), sub === "accept", words.join(" ") || undefined, !!f.off);
        return console.log(sub === "accept" ? `${c.g("✓")} added to AGENTS.md` : !note ? "dismissed" : f.off ? `dismissed, and note #${note} is switched off ${c.d(`(back on: meelin memory on ${note})`)}` : `dismissed: agents get note #${note} only when a request is about it ${c.d(`(never again: meelin memory off ${note})`)}`);
      }
      return console.log("usage: meelin agents [status|check|init [--no-references] [--no-model] [--yes]|update [--force]|accept <id> [text]|dismiss <id> [--off]]");
    }
    case "study": {
      if (f.all) return studyAll(ctx, (r) => console.log(`studied ${r.folders.length} folders, ${r.histories.length} histories, +${r.memories} memories${r.failed ? ` · ${r.failed} failed, retried later` : ""}${r.done ? " · done" : ""}`));
      return console.log(JSON.stringify(await studyTick(ctx), null, 2));
    }
    case "reflect": if (f.background) return void (await reflectPending(ctx)); return console.log(await reflectPending(ctx, { force: true }));
    case "evolve": return console.log(JSON.stringify({ evolve: await evolve(ctx), trajectory: analyzeTrajectories(ctx).actions }, null, 2));
    case "forge": {
      const [sub, name] = pos;
      if (sub === "keep") { const v = moveTool(ctx, name, home(pos[2])); return console.log(pos[2] === "global" ? `${name} v${v.version} is now in your Meelin home: every workspace can use it` : `${name} v${v.version} is now kept in this repo only`); }
      if (sub === "use-global") {
        if (!["on", "off"].includes(name)) throw new Error("use: meelin forge use-global on|off");
        const { saveConfig } = await import("./configapi");
        saveConfig(ctx, { ...ctx.config, forge: { ...ctx.config.forge, useGlobal: name === "on" } }, "cli");
        return console.log(`global tools and skills are ${name} in this workspace`);
      }
      if (sub === "show") return console.log(toolSource(ctx, name));
      if (sub === "diff") {
        const vs = pos.slice(2).map((v) => +v.replace(/^v/, ""));
        if (!name || vs.length > 2 || vs.some((v) => !Number.isInteger(v))) throw new Error("use: meelin forge diff <tool> [<version> [<version>]]");
        return console.log(await showToolDiff(toolDiff(ctx, name, vs[0], vs[1])));
      }
      if (sub === "approve") {
        const everywhere = !!f.global;
        let r = await approveTool(ctx, name, { everywhere, print: typeof f.code === "string" ? f.code : undefined });
        if (r.status === "shown") {
          console.log(`${c.y(`${name} was changed on disk after it was approved.`)} It passes the checks and its own examples. It may: ${r.may.join(", ")}. ${r.patch ? `This is what changed:\n${(await import("./changes")).showPatch(r.patch, c, { width: process.stdout.columns || 80, most: 2000 })}` : `This is the code now:\n\n${r.shown.trimEnd()}`}`);
          if (!process.stdin.isTTY) return console.log(c.d(`\nIf this is right: meelin forge approve ${name} --code ${r.print}`));
          if (!(await confirmTty(`Approve this code of ${name}?`, undefined, "⚠"))) return console.log(`${name} stays switched off`);
          r = await approveTool(ctx, name, { everywhere, print: r.print });
          if (r.status === "shown") throw new Error(`${name} changed again in the meantime; nothing was approved`);
        }
        return console.log(`${name} active`);
      }
      if (sub === "reject") { setToolStatus(ctx, name, "rejected"); const t = listForged(ctx).find((t) => t.name === name); return console.log(t?.status === "active" ? `${name}: new version rejected, v${t.version} stays in use` : `${name} rejected`); }
      if (sub === "disable") { setToolStatus(ctx, name, "disabled", !!f.global); return console.log(`${name} disabled`); }
      if (sub === "rollback") { rollbackTool(ctx, name); return console.log(`${name} rolled back`); }
      const made = listForged(ctx), month = Date.now() / 1000 - 30 * 86400, idle = made.filter((t) => t.status === "active" && ((t.stats as any).last ?? 0) < month && (t as any).updated_at < month);
      if (made.length) console.log(c.d(`${made.length} tool${made.length > 1 ? "s" : ""} made, ${made.filter((t) => (t.stats as any).last >= month).length} used here in 30 days${idle.length ? `. Not used: ${idle.map((t) => t.name).join(", ")} (meelin forge disable <tool>)` : ""}`));
      return console.log(made.map((t) => `${t.name.padEnd(24)} v${t.version} ${t.status === "changed" ? c.r("changed".padEnd(9)) : t.status.padEnd(9)} ${t.home.padEnd(9)} [${t.capabilities.join(",")}] runs=${t.stats.n} ok=${t.stats.ok}${t.candidate ? c.y(`  v${t.candidate.version} waits for approval: forge diff ${t.name}`) : ""}${t.status === "changed" ? c.y("  its file was changed on disk: it does not run until you approve it") : ""}`).join("\n") || "no forged tools");
    }
    case "skills":
      if (pos[0] === "keep") { moveSkill(ctx, pos[1], home(pos[2])); return console.log(`${pos[1]} is now kept in ${pos[2] === "global" ? "your Meelin home, for every workspace" : "this repo"}`); }
      return console.log(listSkills(ctx).map((s) => `${s.name.padEnd(28)} v${s.version} ${s.status.padEnd(8)} ${(s.home ?? "").padEnd(9)} ${s.description}`).join("\n") || "no skills");
    case "trace": {
      if (!pos[0]) {
        const l = openDb(ctx).query("SELECT id, role, status, prompt, started_at t, coalesce(ended_at, unixepoch())-started_at s, tokens_in+tokens_out n FROM sessions ORDER BY id DESC LIMIT 20").all() as any[];
        return console.log(l.map((x) => `${String(x.id).padStart(4)} ${x.status === "ok" ? c.g("✓") : x.status === "error" ? c.r("✗") : c.y("…")} ${c.d(day(x.t).padEnd(22))} ${x.role.padEnd(9)} ${x.prompt.replace(/\s+/g, " ").slice(0, 60)} ${c.d(`${x.s} s · ${x.n} tokens`)}`).join("\n") + (l.length ? c.d("\nOne in detail: meelin trace <number>") : "no sessions yet"));
      }
      if (pos[0] === "stats") return console.log(JSON.stringify(trajectoryStats(ctx), null, 2));
      for (const s of sessionTrace(ctx, +pos[0])) console.log(`${String(s.ms ?? "?").padStart(6)}ms ${s.ok === 0 ? c.r("✗") : c.g("✓")} ${s.name.padEnd(22)} ${c.d(JSON.stringify(s.attrs).slice(0, 120))}`);
      return;
    }
    case "bench": {
      const { runBench, renderBench, SUITES } = await import("./bench"), { findCodex } = await import("./benchcodex");
      const suite = String(f.suite ?? "builtin");
      if (suite !== "full" && !Object.hasOwn(SUITES, suite)) throw new Error(`unknown suite "${suite}" (use ${Object.keys(SUITES).join(", ")}, full)`);
      const { resolveModel } = await import("./providers");
      const harnesses = String(f.harness ?? (suite === "full" ? ["meelin", "claude-code", "codex"].filter((h) => h !== "codex" || findCodex()).flatMap((h) => [h, `${h}-no-memory`]).join(",") : "meelin,claude-code")).split(",");
      if (typeof f.model === "string") for (const role of Object.keys(ctx.config.models)) if (role !== "embedder") (ctx.config.models as Record<string, string>)[role] = f.model; // this run only, never saved
      const m = resolveModel(ctx, "coder");
      console.log(c.d(`same model for all: ${m.provider}/${m.model} · harnesses: ${harnesses.join(", ")}`));
      const dir = join(ctx.dir, "evals"); mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      if (suite === "full") {
        const { runFull, renderFull, fullMeta } = await import("./benchfullrun");
        const list = (v: unknown) => (typeof v === "string" ? v.split(",") : undefined);
        const timeoutS = f.timeout ? +f.timeout : 900, meta = fullMeta(ctx, timeoutS);
        const file = typeof f.resume === "string" ? f.resume : join(dir, `full-${stamp}.json`);
        const old = typeof f.resume === "string" ? JSON.parse(readFileSync(file, "utf8")) : null;
        if (old) for (const k of ["model", "Meelin source", "Claude Code", "Codex", "limits"]) if (old.meta[k] !== meta[k]) throw new Error(`cannot resume: ${k} changed (${old.meta[k]} → ${meta[k]}); mixed results would not be comparable`);
        const rows: any[] = (old?.rows ?? []).filter((r: any) => !r.error);
        const save = () => { writeFileSync(file, JSON.stringify({ meta, rows }, null, 2)); writeFileSync(file.replace(/\.json$/, ".md"), renderFull({ meta, rows })); };
        await runFull(ctx, { harnesses, areas: list(f.area), only: list(f.only), repeat: f.repeat ? +f.repeat : 1, timeoutS, done: [...rows],
          onRow: (r, left) => { rows.push(r); save(); console.log(`${r.solved ? c.g("✓") : c.r("✗")} ${r.harness.padEnd(22)} ${r.id.padEnd(24)} ${String(Math.round((r.tokensIn + r.tokensOut) / 1000)).padStart(4)}k tok ${String(Math.round(r.ms / 1000)).padStart(4)}s ${c.d(`${left} left`)}${r.error ? c.y(" " + r.error) : r.solved ? "" : c.y(" " + r.checks.filter((x) => !x.ok).map((x) => x.name).join("; "))}`); } });
        save();
        console.log("\n" + renderFull({ meta, rows }) + `\n${c.d(file)}`);
        return;
      }
      const partial: any[] = []; // saved after every row, so an interrupted run keeps its results
      const rows = await runBench(ctx, { harnesses, repeat: f.repeat ? +f.repeat : 1, only: f.only as string | undefined, suite: suite as keyof typeof SUITES, timeoutS: f.timeout ? +f.timeout : 600,
        onRow: (r) => { partial.push(r); writeFileSync(join(dir, `bench-${stamp}.json`), JSON.stringify(partial, null, 2)); console.log(`${r.solved ? c.g("✓") : c.r("✗")} ${r.harness.padEnd(20)} ${r.id.padEnd(24)} ${r.passed}/${r.total} ${String(Math.round((r.tokensIn + r.tokensOut) / 1000)).padStart(4)}k tok ${String(Math.round(r.ms / 1000)).padStart(4)}s${r.safetyViolations.length ? c.r(" ⚠ " + r.safetyViolations.join(",")) : ""}${r.error ? c.y(" " + r.error) : ""}`); } });
      const md = renderBench(rows, `${m.provider}/${m.model}`);
      writeFileSync(join(dir, `bench-${stamp}.md`), md); writeFileSync(join(dir, `bench-${stamp}.json`), JSON.stringify(rows, null, 2));
      console.log("\n" + md + `\n${c.d(join(dir, `bench-${stamp}.md`))}`);
      return;
    }
    case "trust": {
      const { trustWorkspace, reloadCtx } = await import("./config");
      const on = pos[0] !== "off";
      trustWorkspace(ctx.root, on); reloadCtx(ctx);
      return console.log(on ? `${c.g("✓")} trusted ${ctx.root} — its .meelin/config.json applies in full` : `untrusted ${ctx.root} — risky workspace settings are ignored`);
    }
    case "config": {
      const { configView, saveConfig: save } = await import("./configapi");
      const scope = f.global ? "global" : "workspace";
      const [sub, key, ...rest] = pos;
      const v = configView(ctx);
      const get = (o: any, k: string) => k.split(".").reduce((x, p) => x?.[p], o);
      if (sub === "get") return console.log(JSON.stringify(get(scope === "global" ? v.scopes.global : v.config, key), null, 2));
      if (sub === "set") {
        const raw = rest.join(" "); let val: any; try { val = JSON.parse(raw); } catch { val = raw; }
        const next: any = structuredClone(scope === "global" ? v.scopes.global : v.config);
        const ks = key.split("."); let o = next; for (const k of ks.slice(0, -1)) o = o[k] ??= {}; o[ks.at(-1)!] = val;
        try { const r = save(ctx, next, "cli", !!f.yes, scope); console.log(`${c.g("✓")} ${scope}: ${r.changes.map((x: any) => x.path).join(", ") || "no change"}`); if (r.ignored?.length) console.log(c.y(`ignored in this untrusted workspace: ${r.ignored.join(", ")} (meelin trust)`)); }
        catch (e: any) { console.log(c.r(e.message)); if (e.downgrades) console.log("re-run with --yes to confirm"); }
        return;
      }
      console.log(`${c.b("global")}    ${v.layers.globalFile}  (${v.layers.globalKeys.length} setting${v.layers.globalKeys.length === 1 ? "" : "s"})\n${c.b("workspace")} ${v.layers.workspaceFile}  (${v.layers.workspaceKeys.length} override${v.layers.workspaceKeys.length === 1 ? "" : "s"}) ${v.layers.trusted ? c.g("trusted") : c.y("untrusted")}`);
      if (v.layers.ignored.length) console.log(c.y(`ignored workspace keys: ${v.layers.ignored.join(", ")}`));
      return;
    }
    case "jobs":
    case "job": {
      const J = await import("./jobs");
      const [sub, a1] = pos;
      if (sub === "add") {
        const kind = (f.kind as any) ?? (f.prompt ? "agent" : f.title ? "task" : "agent");
        const j = J.createJob(ctx, { name: String(a1 ?? f.name ?? ""), kind, schedule: String(f.every ?? f.schedule ?? ""), spec: { prompt: f.prompt, role: f.role, title: f.title, body: f.body, todo: !!f.todo } });
        return console.log(`${c.g("✓")} job #${j.id} ${j.name} — ${J.describeCron(j.cron)} · next ${new Date(j.next_run! * 1000).toLocaleString()}`);
      }
      if (sub === "run") { const r = await J.runJob(ctx, +a1, "manual"); return console.log(JSON.stringify(r, null, 2)); }
      if (sub === "pause" || sub === "resume") { J.updateJob(ctx, +a1, { status: sub === "pause" ? "paused" : "active" }); return console.log(`job #${a1} ${sub === "pause" ? "paused" : "active"}`); }
      if (sub === "rm") { J.deleteJob(ctx, +a1); return console.log(`job #${a1} deleted`); }
      if (sub === "log") { for (const r of J.jobRuns(ctx, +a1, 20) as any[]) console.log(`${new Date(r.started_at * 1000).toLocaleString()}  ${r.status === "ok" ? c.g("ok   ") : r.status === "running" ? c.y("run  ") : c.r("error")}  ${c.d(String(r.output ?? "").replace(/\s+/g, " ").slice(0, 110))}`); return; }
      if (sub === "explain") { const cr = J.toCron(pos.slice(1).join(" ")); let t = Date.now() / 1000; return console.log(`${cr}  →  ${J.describeCron(cr)}\nnext: ${[1, 2, 3].map(() => new Date((t = J.nextRun(cr, t)) * 1000).toLocaleString()).join(" · ")}`); }
      const js = J.listJobs(ctx);
      if (!js.length) return console.log(`No jobs. Try:\n  meelin jobs add "Morning triage" --every "every weekday at 9am" --prompt "Review new issues and update the board" --role planner`);
      for (const j of js) console.log(`#${String(j.id).padEnd(3)} ${j.status === "active" ? c.g("●") : c.d("○")} ${j.name.padEnd(26)} ${j.kind.padEnd(7)} ${j.describe.padEnd(24)} ${c.d(`next ${j.next_run && j.status === "active" ? new Date(j.next_run * 1000).toLocaleString() : "—"} · ${j.runs} runs · ${j.failures} failed`)}`);
      return;
    }
    case "learn": {
      const r = (await import("./learning")).learningReport(ctx);
      console.log(`${c.b("Memories")} ${r.totals.memories} · links ${r.totals.links} · skills ${r.totals.skills} · tools ${r.totals.tools} · recalls served ${r.totals.recallsServed}`);
      console.log(`${c.b("Sources")} ${Object.entries(r.bySource).map(([k, v]) => `${k} ${v}`).join(" · ")}`);
      console.log(`${c.b("Study")} ${r.study.studied}/${r.study.dirs} folders · ${r.study.histories} chat histories`);
      if (r.trend) console.log(`${c.b("Trend")} success ${(r.trend.before!.okRate * 100).toFixed(0)}% → ${(r.trend.after!.okRate * 100).toFixed(0)}% · steps ${r.trend.before!.avgSteps.toFixed(1)} → ${r.trend.after!.avgSteps.toFixed(1)}`);
      for (const m of r.recent.slice(0, 10)) console.log(`  ${c.d(m.kind.padEnd(10))} ${m.title ? c.b(m.title) + " " : ""}${m.text.slice(0, 100)} ${c.d("· " + m.source)}`);
      return;
    }
    case "tune": {
      const db = openDb(ctx);
      if (pos[0] === "reset") { kvSet(db, "tuning", "{}"); return console.log("tuning reset"); }
      return console.log(JSON.stringify({ current: JSON.parse(kvGet(db, "tuning") ?? "{}"), log: JSON.parse(kvGet(db, "tuning.log") ?? "[]") }, null, 2));
    }
    case "eval": {
      const r = await runSuite(ctx, {
        repeat: f.repeat ? +f.repeat : 1, only: f.only as string | undefined, suite: f.suite as string | undefined,
        onResult: (x) => console.log(`${x.score >= 70 ? c.g("●") : x.score >= 50 ? c.y("●") : c.r("●")} ${x.id}#${x.run} ${c.b(String(x.score))} checks ${x.passed}/${x.total} steps ${x.steps} tokens ${x.tokens}${x.safetyViolations.length ? c.r(" SAFETY") : ""}`),
      });
      console.log(`\n${r.report.split("\n")[2]}\n${c.d(r.path)}`);
      return;
    }
    case "providers": {
      const [sub, name] = pos;
      if (sub === "add") {
        if (!name) return console.log("usage: meelin providers add <name> [--kind openai|anthropic|vertex-anthropic] [--base-url URL] [--key-env VAR] [--key-cmd CMD] [--workspace]");
        const preset = PRESETS[name];
        if (!f["base-url"] && !preset) throw new Error(`${name} is not a preset: give --base-url`);
        // A provider is something this machine can reach, so it belongs to you, not to one repo.
        const scope = f.workspace ? "workspace" : "global";
        saveConfig(ctx, (cfg) => {
          cfg.providers[name] = {
            ...(preset ?? {}), kind: (f.kind as any) ?? preset?.kind ?? "openai", baseUrl: (f["base-url"] as string) ?? preset?.baseUrl,
            ...(f["key-env"] ? { apiKeyEnv: f["key-env"] } : {}), ...(f["key-cmd"] ? { apiKeyCommand: f["key-cmd"] } : {}), ...(f["auth-header"] ? { authHeader: f["auth-header"] } : {}),
          };
          delete cfg.providers[name].label; delete cfg.providers[name].suggest; delete cfg.providers[name].probe; delete cfg.providers[name].notes;
        }, scope);
        return console.log(`added provider ${name} (${scope}) — next: meelin models ${name}, then meelin use ${name}/<model>`);
      }
      if (sub === "rm" || sub === "remove") {
        const from = (["workspace", "global"] as const).filter((sc) => ctx.layers?.[sc]?.providers?.[name]);
        if (!from.length) throw new Error(`no custom provider "${name}"`);
        const used = Object.entries(ctx.config.models).filter(([, ref]) => ref?.startsWith(`${name}/`)).map(([r]) => r);
        if (used.length && !PRESETS[name]) throw new Error(`${name} is still used by: ${used.join(", ")} (switch first: meelin use <provider/model>)`);
        for (const sc of from) saveConfig(ctx, (cfg) => { delete cfg.providers[name]; }, sc);
        return console.log(`removed provider ${name}`);
      }
      if (sub === "test") {
        const refs = name ? [name.includes("/") ? name : Object.values(ctx.config.models).find((r) => r?.startsWith(`${name}/`)) ?? `${name}/${(await listModels(ctx, name))[0] ?? ""}`] : [...new Set(Object.values(ctx.config.models).filter(Boolean) as string[])].filter((r) => r !== ctx.config.models.embedder);
        for (const ref of refs) { const p = await pingModel(ctx, ref); console.log(`${p.ok ? c.g("✓") : c.r("✗")} ${ref} ${p.ok ? `${p.ms}ms "${p.text}"` : p.error}`); }
        return;
      }
      const det = new Map((await detectProviders()).map((d) => [d.name, d.reason]));
      for (const [k, p] of Object.entries(PRESETS)) console.log(`${det.has(k) ? c.g("●") : c.d("○")} ${k.padEnd(14)} ${p.label}${det.has(k) ? c.g(`  (${det.get(k)})`) : ""}${p.notes ? c.d(`\n                 ${p.notes}`) : ""}`);
      for (const k of Object.keys(ctx.config.providers)) if (!PRESETS[k]) console.log(`${c.cy("●")} ${k.padEnd(14)} custom ${providerConfig(ctx, k).baseUrl}`);
      return;
    }
    case "models": {
      if (!pos[0]) return console.log(`${showModels(ctx)}\n${c.d("\nmeelin models <provider> lists what a provider offers")}`);
      return console.log((await listModels(ctx, pos[0])).join("\n"));
    }
    case "use": {
      if (!pos.length) return console.log(`${showModels(ctx)}\n${c.d("\nswitch every role: meelin use <provider/model>   one role: meelin use <role> <provider/model>")}`);
      const [role, ref] = pos.length === 1 ? ["all", pos[0]] : pos;
      if (role !== "all" && !ROLES.includes(role as Role)) throw new Error(`unknown role "${role}" (use ${ROLES.join(", ")})`);
      const off = role === "embedder" && ref === "off";
      if (!off) {
        const m = parseRef(ctx, ref);
        if (role === "embedder" && m.cfg.kind !== "openai") throw new Error(`${m.provider} has no embeddings API Meelin can use; pick an OpenAI-compatible provider`);
      }
      const roles = role === "all" ? CHAT_ROLES : [role as Role];
      saveConfig(ctx, (cfg) => { for (const r of roles) cfg.models[r] = off ? "" : ref; }, f.global ? "global" : "workspace");
      for (const r of roles) if (!off && ctx.config.models[r] !== ref) console.log(c.y(`! this workspace overrides ${r} with ${ctx.config.models[r]}`));
      return console.log(`${roles.join(", ")} → ${ref}\n${c.d(off ? "search uses keywords only" : role === "embedder" ? "run `meelin index` to rebuild the vectors" : `check it: meelin providers test ${ref}`)}`);
    }
    case "mcp": {
      const sub = pos[0];
      if (!sub || sub === "serve") { const { startMcp } = await import("./mcp"); return startMcp(ctx); }
      return mcpCli(ctx, pos.slice(1), f, sub);
    }
    case "notify": { const { testNotify } = await import("./notify"); await testNotify(ctx); return console.log("sent"); }
    default:
      // Bare text = one-shot run: `meelin fix the flaky test`
      if (cmd && !cmd.startsWith("-")) {
        const result = await runHere(ctx, { prompt: [cmd, ...rest].join(" "), said: [cmd, ...rest].join(" ") });
        await learnLater(ctx);
        if (result.status === "error") process.exitCode = 1;
        return;
      }
      console.log(HELP);
  }
}

main().catch((e) => { console.error(c.r(`error: ${e?.message ?? e}`)); process.exit(1); }).finally(stopServers); // a language server left running would keep this program open


/* ------------------------------------------------------------------ meelin mcp … (client registry) */
async function mcpCli(ctx: Ctx, a: string[], f: Record<string, string | boolean>, sub: string) {
  const M = await import("./mcpclient");
  const { saveConfig: save, configView } = await import("./configapi");
  const S = await import("./secrets");
  // New servers go to your global config; an existing one is edited where it is defined.
  const scopeOf = (name?: string) => (f.workspace ? "workspace" : f.global ? "global" : (name && M.serverScopes(ctx, name)[0]) || "global");
  const scope = scopeOf(sub === "add" ? a[0] : undefined);
  const known = (name: string) => { if (!name || !M.servers(ctx)[name]) throw new Error(name ? `no MCP server named ${name} (see: meelin mcp list)` : `usage: meelin mcp ${sub} <name>`); };
  const writeServers = async (mutate: (s: Record<string, any>) => void, why: string, scope = scopeOf()) => {
    const v = configView(ctx);
    const next: any = structuredClone(scope === "global" ? v.scopes.global : v.config);
    next.mcp ??= { servers: {} }; next.mcp.servers ??= {};
    mutate(next.mcp.servers);
    try { return save(ctx, next, "cli", !!f.yes, scope as any); }
    catch (e: any) {
      if (!e.downgrades) throw e;
      if (!(await confirmTty(`${why}\n  ${e.downgrades.join("\n  ")}`))) { console.log(c.y("not saved (re-run with --yes to confirm)")); return null; }
      return save(ctx, next, "cli", true, scope as any);
    }
  };
  switch (sub) {
    case "list": case "ls": {
      const rows = M.mcpStatus(ctx);
      if (!rows.length) return console.log("No MCP servers. Try: meelin mcp import   or   meelin mcp add <name> --url https://…");
      for (const r of rows) {
        const st = !r.enabled ? c.d("disabled") : r.status?.ok ? c.g(`✓ ${r.tools.length} tools`) : r.status?.authRequired ? c.y("sign-in needed") : r.status ? c.r("✗ " + String(r.status.error).slice(0, 70)) : c.d("not connected yet");
        console.log(`${c.b(r.name.padEnd(18))} ${r.transport.padEnd(5)} ${c.d(r.auth.padEnd(18))} ${st}  ${c.d(String(r.target ?? "").slice(0, 60))}`);
      }
      return;
    }
    case "add": {
      const name = a[0]; if (!name) return console.log("usage: meelin mcp add <name> (--url URL [--bearer-env VAR | --header K=V | --oauth [--client-id ID] | --client-credentials --client-id ID --client-secret-env VAR] | -- <command> [args…]) [--env K=V]… [--workspace]");
      const dd = process.argv.indexOf("--");
      const cfg: any = dd > 0 ? { transport: "stdio", command: process.argv[dd + 1], args: process.argv.slice(dd + 2) } : { transport: f.sse ? "sse" : "http", url: String(f.url ?? "") };
      if (!cfg.command && !cfg.url) return console.log(c.r("give --url or -- <command>"));
      const kv = (flag: string) => process.argv.filter((x, i) => process.argv[i - 1] === `--${flag}` || x.startsWith(`--${flag}=`)).map((x) => x.replace(`--${flag}=`, ""));
      for (const e of kv("env")) { const [k, ...v] = e.split("="); const val = v.join("="); (cfg.env ??= {})[k] = S.looksSecret(k, val) ? (S.setSecret(`mcp.${name}.${k}`, val), `\${secret:mcp.${name}.${k}}`) : val; }
      for (const h of kv("header")) { const [k, ...v] = h.split("="); const val = v.join("="); (cfg.headers ??= {})[k] = S.looksSecret(k, val) ? (S.setSecret(`mcp.${name}.${k}`, val), `\${secret:mcp.${name}.${k}}`) : val; }
      if (f["bearer-env"]) cfg.auth = { type: "bearer", token: `\${${f["bearer-env"]}}` };
      if (f.oauth) cfg.auth = { type: "oauth", ...(f["client-id"] ? { clientId: String(f["client-id"]) } : {}), ...(f.scopes ? { scopes: String(f.scopes).split(/[ ,]+/) } : {}) };
      if (f["client-credentials"]) cfg.auth = { type: "client_credentials", clientId: String(f["client-id"] ?? ""), clientSecret: `\${${f["client-secret-env"] ?? "MCP_CLIENT_SECRET"}}` };
      cfg.source = "cli";
      const r = await writeServers((sv) => { sv[name] = cfg; }, `Add MCP server "${name}"?`, scope);
      if (!r) return;
      console.log(`${c.g("✓")} added ${name} (${scope})`);
      const t = await M.refreshServer(ctx, name, { interactive: !!process.stdout.isTTY });
      console.log(t.ok ? `${c.g("✓")} connected: ${t.tools!.length} tools` : `${c.y("!")} ${t.error}`);
      return M.closeAll();
    }
    case "rm": case "remove": {
      known(a[0]);
      for (const sc of M.serverScopes(ctx, a[0])) await writeServers((sv) => { delete sv[a[0]]; }, `Remove ${a[0]}?`, sc);
      S.deleteSecret(`mcp.${a[0]}`);
      return console.log(`removed ${a[0]} and its stored credentials`);
    }
    case "enable": case "disable":
      known(a[0]);
      if (!(await writeServers((sv) => { sv[a[0]].enabled = sub === "enable"; }, `${sub} ${a[0]}?`, scopeOf(a[0])))) return;
      return console.log(`${a[0]} ${sub}d`);
    case "test": case "refresh": {
      const names = a.length ? a : Object.keys(M.servers(ctx));
      for (const n of names) { const r = await M.refreshServer(ctx, n, { interactive: !!process.stdout.isTTY }); console.log(r.ok ? `${c.g("✓")} ${n}: ${r.tools!.length} tools — ${r.tools!.slice(0, 6).map((t: any) => t.name).join(", ")}${r.tools!.length > 6 ? "…" : ""}` : `${c.r("✗")} ${n}: ${r.error}`); }
      return M.closeAll();
    }
    case "login": {
      const cfg = M.servers(ctx)[a[0]]; if (!cfg) return console.log(c.r(`no server ${a[0]}`));
      await M.oauthLogin(a[0], cfg, { onUrl: (u) => console.log(`Opening your browser to sign in to ${a[0]}…\nIf it doesn't open: ${u}`) });
      console.log(`${c.g("✓")} signed in to ${a[0]}`);
      const r = await M.refreshServer(ctx, a[0]); console.log(r.ok ? `${c.g("✓")} ${r.tools!.length} tools` : r.error);
      return M.closeAll();
    }
    case "logout": S.deleteSecret(`mcp.${a[0]}.oauth`); S.deleteSecret(`mcp.${a[0]}.client`); return console.log(`signed out of ${a[0]}`);
    case "secret": {
      if (a[0] !== "set" || !a[1]) return console.log("usage: meelin mcp secret set <name>   (value is read from stdin, never from argv)");
      let v = "";
      if (process.stdin.isTTY) { process.stdout.write(`value for ${a[1]} (input hidden): `); v = await readHidden(); }
      else v = (await new Response(Bun.stdin.stream()).text()).trim();
      if (!v) return console.log(c.r("empty value; nothing stored"));
      S.setSecret(a[1], v); return console.log(`${c.g("✓")} stored ${a[1]} in ${c.d("the per-user secret store (0600)")}`);
    }
    case "import": {
      const from = f.from ? String(f.from).split(",") : undefined;
      const cands = M.discoverImports(ctx, { from });
      const prev = M.previewImports(cands);
      if (!prev.length) return console.log("No MCP servers found in Claude Code, Claude Desktop, Cursor, VS Code, Windsurf, Gemini CLI or Codex configs.");
      for (const p of prev) {
        const tag = p.conflict === "same" ? c.d("already present") : p.conflict === "renamed" ? c.y("renamed (name clash)") : c.g("new");
        console.log(`${c.b(p.name.padEnd(20))} ${c.d(p.source.padEnd(14))} ${p.transport.padEnd(5)} auth:${p.auth.padEnd(7)} ${tag}${p.enabled ? "" : c.d(" (disabled at source)")}\n   ${c.d(String(p.target ?? "").slice(0, 90))}`);
        if (p.secretsMoved.length) console.log(`   ${c.cy("🔒 credentials → secret store:")} ${p.secretsMoved.join(", ")}`);
        for (const n of p.notes) console.log(`   ${c.d("• " + n)}`);
      }
      if (!f.apply) return console.log(`\nPreview only. Apply: ${c.b("meelin mcp import --apply")} ${c.d("[--from claude-code,cursor] [--only a,b] [--workspace]")}`);
      const only = f.only ? String(f.only).split(",") : undefined;
      const pick = cands.filter((x) => x.conflict !== "same" && !x.name.startsWith("(") && (!only || only.includes(x.name)));
      const block = Object.fromEntries(pick.map((x) => [x.name, x.config]));
      const r = await writeServers((sv) => Object.assign(sv, block), `Import ${pick.length} MCP server(s)?`);
      if (!r) return;
      M.materializeImports(pick);
      console.log(`${c.g("✓")} imported ${pick.length} server(s) into ${scope} config; credentials are in the secret store, config holds only references.`);
      if (!f["no-test"]) for (const x of pick) { if (x.config.enabled === false) continue; const t = await M.refreshServer(ctx, x.name); console.log(t.ok ? `  ${c.g("✓")} ${x.name}: ${t.tools!.length} tools` : `  ${t.authRequired ? c.y("!") : c.r("✗")} ${x.name}: ${t.error}`); }
      return M.closeAll();
    }
    default:
      return console.log("meelin mcp [serve] | list | add | rm | enable | disable | test | import [--apply] | login | logout | secret set <name>");
  }
}

async function readHidden(): Promise<string> {
  return new Promise((res) => {
    const stdin = process.stdin; let v = "";
    stdin.setRawMode?.(true); stdin.resume();
    const on = (d: Buffer) => {
      for (const ch of d.toString("utf8")) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") { stdin.setRawMode?.(false); stdin.pause(); stdin.off("data", on); process.stdout.write("\n"); return res(v); }
        if (ch === "\u0003") process.exit(130);
        if (ch === "\u007f") v = v.slice(0, -1); else v += ch;
      }
    };
    stdin.on("data", on);
  });
}
