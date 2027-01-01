/** Terminal output of a running agent: text as it is written, and one line below it that says what is going on. */
import { basename } from "node:path";
import type { AgUiEvent } from "./agent";
import { colorful, plainTerminal, width as widthOf } from "./term";

const THINKING = ["Thinking", "Reading the clues", "Connecting the dots", "Weighing the options", "Looking at it from another side", "Working out the next step", "Still on it"];
const short = (s: unknown, n = 48) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t.length > n ? t.slice(0, n - 1) + "…" : t; };
const file = (a: any) => (a?.path ? short(basename(String(a.path))) : "a file");

/** What a tool call means in plain words. */
export function doing(tool: string, a: any): string {
  switch (tool) {
    case "read_file": case "view_image": return `Reading ${file(a)}`;
    case "write_file": return `Writing ${file(a)}`;
    case "edit_file": case "multi_edit": return `Editing ${file(a)}`;
    case "apply_patch": return "Changing files";
    case "search": case "grep": return `Searching for "${short(a?.query ?? a?.pattern, 32)}"`;
    case "glob": case "list_files": return "Looking through the files";
    case "symbols": case "code_graph": return a?.symbol || a?.target ? `Tracing ${short(a.symbol ?? a.target, 32)} through the code` : "Mapping the code";
    case "bash": return `Running ${short(a?.command)}`;
    case "run_tests": return "Running the tests";
    case "git": case "git_diff": return "Checking the changes";
    case "worktrees": return a?.op === "diff" ? "Comparing the branches" : "Looking at the worktrees";
    case "worktree_change": return a?.op === "remove" ? "Removing a worktree" : "Making a worktree";
    case "recall": return "Checking what it remembers";
    case "remember": return "Making a note for next time";
    case "todo_write": return "Planning the steps";
    case "delegate": return a?.tasks?.length > 1 ? `${a.tasks.length} helpers at work` : "A helper at work";
    case "web_search": return `Searching the web for "${short(a?.query, 32)}"`;
    case "code_nav": return a?.op === "errors" ? `Checking the types in ${file(a)}` : `Looking up ${short(a?.name, 32)}`;
    case "pr_read": return "Reading the pull request";
    case "pr_create": return "Opening a pull request";
    case "web_fetch": { try { return `Reading ${new URL(a.url).host}`; } catch { return "Reading a web page"; } }
    case "forge_tool": return `Building the tool ${short(a?.name, 32)}`;
    case "forge_skill": return "Writing down how it did that";
    case "find_tools": case "use_skill": return "Picking the right tool";
    default: return `Using ${short(tool.replace(/^mcp__/, "").replaceAll("__", ": ").replaceAll("_", " "), 40)}`;
  }
}

export const seconds = (ms: number) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };

/**
 * Markdown as it arrives, in pieces of any size: bold, code, headings and list dots instead of their marks. Marks that are
 * not complete yet wait for the next piece. Everything ends with the line, so one stray mark cannot color a whole answer.
 */
export class Prose {
  private held = ""; private start = true; private bold = false; private code = false; private head = false; private fence = false; private before = "\n";
  add(s: string, end = false): { plain: string; shown: string } {
    let plain = "", shown = "", run = "";
    const flush = () => { if (!run) return; const st = [this.bold || this.head ? "1" : "", this.code ? "36" : ""].filter(Boolean).join(";"); plain += run; shown += st ? `\x1b[${st}m${run}\x1b[0m` : run; run = ""; };
    let t = this.held + s; this.held = "";
    while (t) {
      if (this.start) {
        if (!end && /^[ \t]*(#{0,6}|[-*]|`{0,3})$/.test(t)) { this.held = t; break; }
        this.start = false;
        const f = t.match(/^[ \t]*```[^\n]*/), h = t.match(/^#{1,6} +/), l = t.match(/^([ \t]*)[-*] +/);
        if (f) { if (!end && f[0].length === t.length) { this.held = t; this.start = true; break; } this.fence = !this.fence; plain += f[0]; shown += `\x1b[2m${f[0]}\x1b[0m`; t = t.slice(f[0].length); this.before = "`"; continue; }
        if (!this.fence && h) { this.head = true; t = t.slice(h[0].length); continue; }
        if (!this.fence && l) { run += `${l[1]}• `; this.before = " "; t = t.slice(l[0].length); continue; }
      }
      const ch = t[0];
      if (ch === "\n") { flush(); plain += ch; shown += ch; this.bold = this.code = this.head = false; this.start = true; }
      else if (ch === "`" && !this.fence) { flush(); this.code = !this.code; }
      else if (ch === "*" && !this.fence && !this.code) {
        if (!end && /^\*{1,2}$/.test(t)) { this.held = t; break; }
        const next = t[2] ?? "\n", mark = t[1] === "*" && (this.bold ? !/\s/.test(this.before) : !/\w/.test(this.before) && !/[\s*]/.test(next));
        if (mark) { flush(); this.bold = !this.bold; t = t.slice(2); continue; }
        run += ch;
      } else run += ch;
      this.before = ch; t = t.slice(1);
    }
    flush();
    return { plain, shown };
  }
}

export interface Term { write(s: string): unknown; columns?: number; isTTY?: boolean }
interface Colors { d(s: string): string; r(s: string): string; y(s: string): string; m(s: string): string; cy(s: string): string }

/**
 * Prints a run. On a terminal, text appears while it is written and a status line stays below it.
 * Elsewhere (a pipe, a file) only finished text is printed, without cursor movement.
 */
export class LivePrinter {
  private status = "";
  private since = 0;      // when the current activity began
  private began = Date.now();
  private tools = 0;
  private line = "";      // the unfinished last line on the screen, without colors
  private drawn = false;
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private draft = "";     // text of this step that is on the screen
  private held = "";      // blank text at the end of the draft, not on the screen yet
  private paused = false;
  private typed = "";     // what the user writes while the agent works
  private md = new Prose();
  readonly live: boolean;
  private readonly styled: boolean;

  constructor(private out: Term, private c: Colors, private hint = "") { this.live = !!out.isTTY && !plainTerminal(out); this.styled = this.live && colorful(out); }

  start() {
    this.began = Date.now();
    if (!this.live) { if (this.out.isTTY) this.out.write(`Working${this.hint ? ` (${this.hint})` : ""}\n`); return; } // nothing moves on a plain terminal
    this.set("");
    this.timer = setInterval(() => { this.frame++; this.draw(); }, 120);
    (this.timer as any).unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.erase();
  }

  /** Give the terminal to a question, then take it back. */
  async during<T>(ask: () => Promise<T>): Promise<T> {
    this.endLine(); this.erase(); this.paused = true;
    try { return await ask(); } finally { this.paused = false; this.line = ""; this.draw(); }
  }

  /** Show what is being typed in place of the status line. */
  typing(s: string) { this.typed = s; this.draw(); }
  /** The user sent something to the working agent. */
  told(s: string, later = false) { this.typed = ""; this.note(later ? `  ${short(s, 200)} runs after this answer` : `  + you: ${short(s, 200)}`, this.c.cy); }

  /** An empty status means the model is thinking. */
  private set(s: string) { if (s !== this.status || !this.since) { this.status = s; this.since = Date.now(); } this.draw(); }

  private erase() { if (this.drawn) { this.out.write("\x1b[J"); this.drawn = false; } }

  private draw() {
    if (!this.timer || this.paused) return;
    const cols = widthOf(this.out), width = Bun.stringWidth(this.line);
    this.erase();
    if (width && width % cols === 0) return; // the cursor waits behind the last column: moving it now would be a guess
    const now = Date.now(), said = this.status || THINKING[Math.floor((now - this.since) / 7000) % THINKING.length];
    const extra = [seconds(now - this.began), this.tools ? `${this.tools} step${this.tools > 1 ? "s" : ""}` : "", this.hint].filter(Boolean).join(" · ");
    if (this.typed) {
      const shown = this.typed.replace(/\s/g, " "), max = cols - 4;
      let end = shown; while (Bun.stringWidth(end) > max) end = end.slice(1);
      this.out.write(`\n${this.c.cy("+")} ${end}\x1b[1A\x1b[${(width % cols) + 1}G`);
      this.drawn = true;
      return;
    }
    const spin = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"[this.frame % 10];
    const room = cols - 3, tail = ` · ${extra}`, head = short(said, Math.max(8, room - tail.length));
    this.out.write(`\n${this.c.cy(spin)} ${head}${this.c.d(tail.slice(0, Math.max(0, room - Bun.stringWidth(head))))}\x1b[1A\x1b[${(width % cols) + 1}G`);
    this.drawn = true;
  }

  private write(s: string, color?: (s: string) => string) {
    if (!s) return;
    this.erase();
    this.out.write(color ? color(s) : s);
    this.line = (this.line + s).slice((this.line + s).lastIndexOf("\n") + 1).replaceAll("\t", "        ");
    this.draw();
  }

  /** What the model says. */
  private prose(s: string, end = false) {
    if (!this.styled) return this.write(s);
    const { plain, shown } = this.md.add(s, end);
    this.write(plain, () => shown);
    if (end) this.md = new Prose();
  }

  private endLine() { if (this.line) this.write("\n"); }
  private note(s: string, color: (s: string) => string) { this.endLine(); this.write(`${s}\n`, color); }

  on = (e: AgUiEvent) => {
    const { c } = this;
    if (e.type === "STEP_STARTED") { this.draft = this.held = ""; this.set(""); }
    else if (e.type === "TEXT_MESSAGE_CONTENT") this.accepted(String(e.delta));
    else if (e.type === "TOOL_CALL_START") { this.tools++; this.endLine(); this.write(`  ↳ ${e.toolCallName} `, c.d); this.tool = e.toolCallName; }
    else if (e.type === "TOOL_CALL_ARGS") {
      this.write(`${String(e.delta).slice(0, 110)}\n`, c.d);
      let a: any = {}; try { a = JSON.parse(e.delta); } catch {}
      this.set(doing(this.tool, a));
    } else if (e.type === "TOOL_CALL_RESULT") { if (String(e.content).startsWith("Error")) this.note(`    ${String(e.content).slice(0, 200)}`, c.r); this.set(""); }
    else if (e.type === "CUSTOM") this.custom(e.name, e.value);
    else if (e.type === "RUN_ERROR") { this.stop(); this.note(e.message === "aborted" ? "stopped" : `error: ${e.message}`, e.message === "aborted" ? c.y : c.r); }
    else if (e.type === "RUN_FINISHED") {
      this.stop(); this.endLine();
      if (this.live) this.out.write(c.d(`${seconds(Date.now() - this.began)}${this.tools ? ` · ${this.tools} step${this.tools > 1 ? "s" : ""}` : ""}\n`));
    }
  };
  private tool = "";

  private custom(name: string, v: any) {
    const { c } = this;
    if (name === "draft") {
      if (!this.live) return;
      if (v.kind === "thinking") return this.set("");
      if (v.kind === "restart") { this.note("(the connection dropped; starting this reply again)", c.y); this.md = new Prose(); this.draft = this.held = ""; return; }
      if (!this.draft) { this.endLine(); this.write("\n"); }
      const all = this.draft + this.held + v.text, solid = all.trimEnd(); // blank ends wait: the accepted text comes without them
      this.held = all.slice(Math.max(solid.length, this.draft.length));
      const add = all.slice(this.draft.length, all.length - this.held.length);
      this.draft += add;
      this.prose(add);
      this.set("Writing");
    } else if (name === "memories_used") this.note(`  ${v.length} note${v.length > 1 ? "s" : ""} from memory: ${v.slice(0, 4).map((m: any) => m.ref).join(" ")}${v.length > 4 ? " …" : ""}${v.some((m: any) => m.changed || m.gone) ? " (some about code that changed)" : ""} · /memory used`, c.d);
    else if (name === "memory_waiting") this.note(`  ? ${v.asks ? `a note to replace #${v.asks}` : "a new rule"} waits for your OK: ${short(String(v.text).replace(/\s+/g, " "))} · /memory review`, c.y);
    else if (name === "verifying") { this.endLine(); this.set(`Checking the work: ${short(v.cmd)}`); }
    else if (name === "verification") {
      if (!v.ok) this.note(this.draft ? `✗ ${v.cmd} fails, so the answer above does not count yet. Working on it.` : `✗ ${v.cmd} fails. Working on it.`, c.y);
      this.set("");
    } else if (name === "agents_md_stale") this.note("The project instructions need an update after this change. Working on it.", c.y);
    else if (name === "approval_requested") { this.note(`  ⏸ waiting for approval #${v.approvalId} (dashboard or: meelin approve ${v.approvalId})`, c.y); this.set(`Waiting for you: approval #${v.approvalId}`); }
    else if (name === "approval_resolved") this.set("");
    else if (name === "subagent" && !v.detail) this.note(`    ${({ running: "▸", done: "✓", failed: "✗" } as any)[v.state]} helper ${v.n}/${v.total} ${v.title}`, c.d);
    else if (name === "steered") this.set("");
    else if (name === "compacting") this.set("Summarizing the conversation so far");
    else if (name === "compacted") { this.note("  the conversation got long: its older part is a summary now", c.d); this.set(""); }
    else if (name === "backup_model") this.note(`  ${v.from} does not answer (${short(v.why, 90)}). Going on with ${v.to}.`, c.y);
    else if (name === "hook_blocked") this.note(`✗ ${v.hook} does not accept this yet. Working on it.`, c.y);
    else if (name === "loop_round") this.note(`\n● Round ${v.n} of at most ${v.max}`, c.cy);
    else if (name === "loop_checked") this.note(v.ok ? "✓ the check passes" : v.review ? `✗ not yet: ${v.review}` : "✗ the check does not pass yet", v.ok ? c.cy : c.y);
    else if (name === "spec_step") this.note(`\n● ${v.step === "plan" ? "Splitting the spec into tasks" : v.step === "task" ? `Task ${v.id} (${v.n} of ${v.of}): ${v.title}` : v.step === "check" ? "Checking every requirement" : `Repairing ${v.open.join(", ")} (try ${v.n} of ${v.of})`}`, c.cy);
    else if (name === "loop_guard") this.note(`  ⟲ ${v.nudge}`, c.m);
  }

  /** Text that counts. What is already on the screen as a draft is not printed twice. */
  private accepted(text: string) {
    if (this.draft && text.startsWith(this.draft)) { this.prose(text.slice(this.draft.length), true); this.endLine(); }
    else { this.endLine(); this.write("\n"); this.md = new Prose(); this.prose(`${text}\n`, true); }
    this.draft = this.held = "";
  }
}
