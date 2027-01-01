/** Slash commands of the interactive chat: the list shown while typing "/", and what each one runs. */
import { clearScreenDown, cursorTo, moveCursor } from "node:readline";
import { PassThrough } from "node:stream";

export interface Slash {
  name: string;
  desc: string;
  args?: string;
  /** The `meelin` command it runs. Without it, the chat handles the command itself. */
  cli?: string[];
  /** Arguments used when none are typed. */
  bare?: string[];
}

export const SLASH: Slash[] = [
  { name: "help", desc: "Show these commands" },
  { name: "model", args: "[provider/model]", desc: "Show or switch the model of this chat" },
  { name: "role", args: "<role>", desc: "Switch the role of this chat" },
  { name: "clear", desc: "Start a new conversation" },
  { name: "plan", args: "<task>", desc: "See a plan first, then decide" },
  { name: "undo", desc: "Take back the file changes of the last message" },
  { name: "redo", desc: "Bring them back" },
  { name: "chats", desc: "Saved conversations" },
  { name: "resume", args: "[number]", desc: "Go on with a saved conversation" },
  { name: "compact", desc: "Shorten this conversation to a summary" },
  { name: "paste", desc: "Add the picture on the clipboard (or press Ctrl-V)" },
  { name: "picture", desc: "Open the last picture of this chat in full size" },
  { name: "loop", args: "<goal> --until <command or condition>", desc: "Work in rounds until a command passes or your condition holds", cli: ["loop"], bare: ["ls"] },
  { name: "spec", args: "[new|approve|build|check]", desc: "Write a spec, approve it, build it", cli: ["spec"], bare: ["ls"] },
  { name: "pr", args: "[fix|checks|comments]", desc: "The pull request of this branch", cli: ["pr"], bare: ["view"] },
  { name: "diff", args: "[last|branch|<file>]", desc: "Changed files, and what changed in them", cli: ["diff"] },
  { name: "worktree", args: "[new|rm] [branch]", desc: "Branch and worktrees of this project", cli: ["worktree"], bare: ["ls"] },
  { name: "status", desc: "What needs you, and what is going on", cli: ["status"] },
  { name: "cost", desc: "What the models cost", cli: ["cost"] },
  { name: "hooks", desc: "Your own commands before and after actions", cli: ["hooks"], bare: ["ls"] },
  { name: "doctor", desc: "Check runtime, models, sandbox, git and connectors", cli: ["doctor"] },
  { name: "settings", args: "[get|set <key> <value>]", desc: "Show or change settings", cli: ["config"] },
  { name: "setup", desc: "Connect a model, step by step", cli: ["setup"] },
  { name: "models", args: "<provider>", desc: "List the models of a provider", cli: ["models"] },
  { name: "providers", desc: "List providers, or add and test one", cli: ["providers"] },
  { name: "use", args: "<provider/model>", desc: "Switch the model for good", cli: ["use"] },
  { name: "tasks", desc: "List the cards on the board", cli: ["task"], bare: ["ls"] },
  { name: "work", desc: "Let agents work through the cards in To do", cli: ["work"] },
  { name: "approvals", args: "[log]", desc: "Actions that wait for you, and what was decided", cli: ["approvals"] },
  { name: "approve", args: "<id> [note]", desc: "Allow a waiting action", cli: ["approve"] },
  { name: "deny", args: "<id> [note]", desc: "Refuse a waiting action", cli: ["deny"] },
  { name: "jobs", desc: "Recurring jobs", cli: ["jobs"] },
  { name: "search", args: "<words>", desc: "Search code and knowledge", cli: ["search"] },
  { name: "graph", args: "<callers|callees|impact|deps|defs|unused> <name>", desc: "Who uses this code", cli: ["graph"] },
  { name: "recall", args: "<words>", desc: "Search what Meelin remembers", cli: ["recall"] },
  { name: "memory", args: "[review|diff|used|show|edit|off|forget]", desc: "What Meelin remembers, and what it used", cli: ["memory"], bare: ["ls"] },
  { name: "learn", desc: "What Meelin has learned, and from where", cli: ["learn"] },
  { name: "reflect", desc: "Learn from the latest sessions now", cli: ["reflect"] },
  { name: "evolve", desc: "Improve prompts and tools from past sessions", cli: ["evolve"] },
  { name: "tune", args: "[show|reset]", desc: "What Meelin has tuned about itself", cli: ["tune"] },
  { name: "trace", args: "[session]", desc: "What an agent did, step by step", cli: ["trace"] },
  { name: "study", desc: "Study the next part of the project", cli: ["study"] },
  { name: "index", desc: "Index changed files", cli: ["index"] },
  { name: "tools", desc: "Self-made tools: list, show, approve, keep", cli: ["forge"], bare: ["ls"] },
  { name: "skills", desc: "Skills Meelin has written", cli: ["skills"] },
  { name: "agents", desc: "Is AGENTS.md up to date?", cli: ["agents"] },
  { name: "mcp", args: "[list|add|test|login]", desc: "MCP servers", cli: ["mcp"], bare: ["list"] },
  { name: "brain", desc: "Where the brain lives and what is connected", cli: ["brain"] },
  { name: "workspace", args: "[list|add|rm]", desc: "The projects Meelin knows", cli: ["workspace"] },
  { name: "sync", args: "[jira|email|meetings]", desc: "Fetch from connected services", cli: ["sync"] },
  { name: "trust", args: "[off]", desc: "Let this project's own settings and hooks apply", cli: ["trust"] },
  { name: "notify", desc: "Send a test notification", cli: ["notify", "test"] },
  { name: "dashboard", desc: "Open the dashboard in the browser (Ctrl-C closes it)", cli: ["serve"] },
  { name: "update", desc: "Get the newest version", cli: ["update"] },
  { name: "exit", desc: "Leave the chat" },
];

const ALIAS: Record<string, string> = { config: "settings", quit: "exit", forge: "tools", task: "tasks", commands: "help", overview: "status", sessions: "trace", serve: "dashboard", "?": "help", new: "clear", branch: "worktree", worktrees: "worktree", changes: "diff" };

/** Split a command line on spaces, keeping "quoted parts" together. */
export const words = (s: string) => [...s.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);

/** "exit" and "quit" alone leave the chat, as in a shell. */
export const isExit = (line: string) => /^(exit|quit|:q)$/i.test(line.trim());

/** null: not a slash command, so it is a message for the agent. A path such as /etc/hosts is a message too. */
export function parseSlash(line: string): { cmd?: Slash; name: string; rest: string; run?: string[] } | null {
  const m = line.match(/^\/([\w?-]*)(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  const typed = (m[1] || "help").toLowerCase(), name = ALIAS[typed] ?? typed, rest = (m[2] ?? "").trim();
  const cmd = SLASH.find((s) => s.name === name);
  if (!cmd?.cli) return { cmd, name, rest };
  const args = words(rest);
  if (cmd.name === "mcp" && args[0] === "serve") return { cmd, name, rest }; // speaks a protocol on stdin, no use in a chat
  return { cmd, name, rest, run: [...cmd.cli, ...(args.length ? args : cmd.bare ?? [])] };
}

/** Commands for what has been typed so far: an exact name first, then names that start with it, then names that contain it. */
export function matching(line: string): Slash[] {
  const m = line.match(/^\/([\w?-]*)$/);
  if (!m) return [];
  const q = m[1].toLowerCase(), exact = ALIAS[q] ?? q;
  const starts = SLASH.filter((s) => s.name.startsWith(q) || Object.entries(ALIAS).some(([a, n]) => q && n === s.name && a.startsWith(q)))
    .sort((a, b) => +(b.name === exact) - +(a.name === exact));
  return [...starts, ...SLASH.filter((s) => q.length > 1 && !starts.includes(s) && s.name.includes(q))];
}

export const slashLine = (s: Slash) => `/${s.name}${s.args ? ` ${s.args}` : ""}`;

export interface Option { value: string; desc?: string }
/** What can follow a command. Asked anew on every key, so it must be quick. */
export interface Sources { models(): string[]; roles(): string[]; providers(): string[]; settings(): Option[]; tools(): Option[]; skills(): Option[]; approvals(): Option[]; mcp(): string[]; specs?(): string[]; trees?(): string[]; chats?(): Option[]; files?(q: string): string[]; /** Ctrl-V: text to put in for the picture on the clipboard. */ paste?(): string | null }

const list = (...v: string[]): Option[] => v.map((value) => ({ value }));
/** Options for the next word of `/name before…`. */
export function options(name: string, before: string[], from: Sources): Option[] {
  const [sub] = before, n = before.length;
  switch (name) {
    case "role": return n ? [] : list(...from.roles());
    case "model": return n ? [] : list(...from.models());
    case "use": return n === 0 ? [...list(...from.models()), ...from.roles().map((r) => ({ value: r, desc: "only this role" }))] : n === 1 && from.roles().includes(sub) ? list(...from.models()) : [];
    case "models": return n ? [] : list(...from.providers());
    case "providers": return n === 0 ? list("add", "test") : n === 1 ? list(...(sub === "add" ? from.providers() : sub === "test" ? from.models() : [])) : [];
    case "settings": return n === 0 ? [{ value: "get", desc: "show one setting" }, { value: "set", desc: "change one" }] : n === 1 && /^[gs]et$/.test(sub) ? from.settings() : [];
    case "approvals": return n ? [] : [{ value: "log", desc: "what was asked and decided" }];
    case "approve": case "deny": return n ? [] : from.approvals();
    case "tools":
      if (!n) return list("ls", "show", "diff", "approve", "reject", "keep", "disable", "rollback", "use-global");
      if (n === 1) return sub === "use-global" ? list("on", "off") : sub === "ls" ? [] : from.tools();
      return n === 2 && sub === "keep" ? list("global", "workspace") : [];
    case "skills": return n === 0 ? list("keep") : sub !== "keep" ? [] : n === 1 ? from.skills() : n === 2 ? list("global", "workspace") : [];
    case "memory": return n ? [] : [{ value: "review", desc: "approve, correct or remove notes, one by one" }, { value: "diff", desc: "what changed in the notes, or in one" }, { value: "used", desc: "what the last answer was given, and why" }, { value: "show", desc: "one in full" }, { value: "edit", desc: "change its text" }, { value: "off", desc: "keep it, but do not use it" }, { value: "on" }, ...list("ls", "add", "forget", "export", "global", "promote", "keep", "approve", "replace", "both"), { value: "until", desc: "give a note a last day" }, { value: "check", desc: "let a model look for contradictions" }];
    case "jobs": return n ? [] : list("add", "run", "pause", "resume", "rm", "log", "explain");
    case "tasks": return n ? [] : list("ls", "add", "show", "move");
    case "resume": return n ? [] : from.chats?.() ?? [];
    case "spec": return n === 0 ? list("ls", "new", "show", "approve", "plan", "build", "check") : n === 1 && /^(show|approve|plan|build|check)$/.test(sub) ? list(...from.specs?.() ?? []) : [];
    case "pr": return n ? [] : list("view", "checks", "comments", "fix");
    case "hooks": return n ? [] : list("ls", "add", "rm");
    case "diff": return n ? [] : [{ value: "last", desc: "only what the last message changed" }, { value: "branch", desc: "everything since this branch started" }, ...(from.trees?.() ?? []).map((t) => ({ value: `--tree ${t}`, desc: "in that worktree" }))];
    case "worktree": return n === 0 ? [{ value: "ls" }, { value: "new", desc: "a second checkout on its own branch" }, { value: "rm", desc: "remove one, the branch stays" }] : n === 1 && sub === "rm" ? list(...from.trees?.() ?? []) : [];
    case "loop": return n ? [] : list("ls", "show");
    case "agents": return n ? [] : list("init", "check", "update", "accept", "dismiss");
    case "brain": return n ? [] : list("connect", "search", "move", "new");
    case "mcp": return n === 0 ? list("list", "add", "import", "test", "login", "logout") : n === 1 && /^(test|login|logout)$/.test(sub) ? list(...from.mcp()) : [];
    default: return [];
  }
}

export interface Choice { /** The whole line after choosing it. */ line: string; label: string; desc: string; /** Enter runs it at once: nothing more has to be typed. */ ready: boolean }
export interface Choices { kind: "command" | "argument"; items: Choice[] }

/** What the list under the prompt offers for a line. */
export function choices(line: string, from?: Sources): Choices {
  if (/^\/[\w?-]*$/.test(line)) return { kind: "command", items: matching(line).map((s) => ({ line: `/${s.name}${s.args ? " " : ""}`, label: slashLine(s), desc: s.desc, ready: !s.args?.startsWith("<") })) };
  const at = line.match(/(^|\s)@([^\s"]*)$/);
  if (at && from?.files) { // a file of the project, anywhere in a message
    let found: string[] = []; try { found = from.files(at[2]); } catch {}
    const head = line.slice(0, line.length - at[2].length - 1);
    return { kind: "argument", items: found.filter((f) => f !== at[2]).map((f) => ({ line: `${head}@${/\s/.test(f) ? `"${f}"` : f} `, label: f, desc: "", ready: true })) };
  }
  const m = line.match(/^\/([\w?-]+)\s+((?:\S+\s+)*)(\S*)$/);
  if (!m || !from) return { kind: "argument", items: [] };
  const name = ALIAS[m[1].toLowerCase()] ?? m[1].toLowerCase(), q = m[3].toLowerCase(), head = line.slice(0, line.length - m[3].length);
  let all: Option[] = [];
  try { all = options(name, m[2].trim() ? m[2].trim().split(/\s+/) : [], from); } catch {} // a suggestion is never worth an error
  const fits = [...all.filter((o) => o.value.toLowerCase().startsWith(q)), ...all.filter((o) => q && !o.value.toLowerCase().startsWith(q) && o.value.toLowerCase().includes(q))];
  if (fits.length === 1 && fits[0].value === m[3]) return { kind: "argument", items: [] }; // typed in full
  return { kind: "argument", items: fits.map((o) => ({ line: head + o.value, label: o.value, desc: o.desc ?? "", ready: true })) };
}

/** Tab completion for node:readline, for keys that arrive together (a paste, a slow connection). */
export function complete(line: string, from?: Sources): [string[], string] {
  return [choices(line, from).items.map((c) => c.line), line];
}

/**
 * Keys for a readline prompt, with a list to choose from under it: ↑ ↓ choose, Tab fills in, Enter runs, Esc closes.
 * Give `input` to readline, then call `attach` with the interface.
 */
export function slashInput(stdin: NodeJS.ReadStream, out: NodeJS.WriteStream, look: { dim(s: string): string; pick(s: string): string }, from?: Sources) {
  const input: any = new PassThrough();
  input.isTTY = true;
  input.setRawMode = (on: boolean) => { stdin.setRawMode(on); return input; };
  let rl: any, items: Choice[] = [], kind: Choices["kind"] = "command", at = 0, moved = false, shown = false, quiet = false, drawnFor = "";

  const erase = () => { if (shown) { clearScreenDown(out); shown = false; } };
  const draw = () => {
    erase();
    const line: string = rl.line ?? "";
    if (line !== drawnFor) { at = 0; moved = false; drawnFor = line; }
    items = [];
    if (quiet || rl.cursor !== line.length || !/^\/|(^|\s)@[^\s"]*$/.test(line)) return;
    ({ items, kind } = choices(line, from));
    if (!items.length) return;
    at = Math.min(at, items.length - 1);
    const max = Math.max(3, Math.min(10, (out.rows || 24) - 5)), width = (out.columns || 80) - 1;
    const first = Math.max(0, Math.min(at - Math.floor(max / 2), items.length - max));
    const wide = Math.min(44, Math.max(...items.map((i) => i.label.length)) + 2);
    const marked = kind === "command" || moved;
    const rows = items.slice(first, first + max).map((c, i) => {
      const on = marked && first + i === at, text = `${on ? "›" : " "} ${c.label.padEnd(wide)} ${c.desc}`.trimEnd().slice(0, width);
      return on ? look.pick(text) : look.dim(text);
    });
    rows.push(look.dim(`  ${items.length > max ? `${at + 1} of ${items.length} · ` : ""}↑↓ choose · Tab fill in · Enter ${kind === "command" ? "run" : moved ? "take" : "send"} · Esc close`.slice(0, width)));
    const col = rl.getCursorPos().cols;
    out.write(rows.map((r) => `\n${r}`).join(""));
    moveCursor(out, 0, -rows.length);
    cursorTo(out, col);
    shown = true;
  };
  const fill = (line: string) => { rl.write(null, { ctrl: true, name: "e" }); rl.write(null, { ctrl: true, name: "u" }); rl.write(line); };

  const onData = (b: Buffer) => {
    const key = b.toString("latin1"), up = key === "\x1b[A" || key === "\x1bOA", down = key === "\x1b[B" || key === "\x1bOB";
    if (shown && items.length) {
      if (up || down) { at = (at + (up ? items.length - 1 : 1)) % items.length; moved = true; return draw(); }
      if (key === "\x1b") { quiet = true; return draw(); }
      if (key === "\t") { quiet = false; fill(items[at].line); return draw(); }
      if (key === "\r" && (kind === "command" || moved)) {
        const c = items[at];
        fill(c.line);
        if (kind === "argument" || !c.ready) return draw(); // more may follow
      }
    }
    if (key === "\x16" && from?.paste) { erase(); const t = from.paste(); rl.prompt(true); if (t) rl.write(t); return draw(); }
    // Lines from the history are looked through, not completed.
    quiet = up || down || (quiet && key === "\r");
    if (key.includes("\r") || key.includes("\n") || key === "\x03" || key === "\x04") { erase(); items = []; quiet = false; input.write(b); return; }
    input.write(b);
  };
  const onKey = (_: string, key?: { name?: string }) => { if (key?.name !== "return" && key?.name !== "enter") draw(); };
  const onEnd = () => input.end();
  return {
    input,
    attach(own: any) { rl = own; input.on("keypress", onKey); stdin.on("data", onData); stdin.on("end", onEnd); stdin.resume(); },
    /** Hand the keyboard back. */
    detach() { erase(); input.off("keypress", onKey); stdin.off("data", onData); stdin.off("end", onEnd); stdin.pause(); },
  };
}
