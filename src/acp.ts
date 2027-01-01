/**
 * Agent Client Protocol (https://agentclientprotocol.com): editors such as Zed start `meelin acp` and talk JSON-RPC over
 * standard input and output, one message per line. Approvals are asked in the editor.
 */
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json";
import { runAgent, type AgUiEvent } from "./agent";
import { attach } from "./attach";
import { listChats, loadChat, repair } from "./chats";
import { findRoot, loadCtx, type Ctx } from "./config";
import { doing } from "./live";
import type { Msg } from "./providers";

interface Session { id: string; ctx: Ctx; history: Msg[]; mode: "code" | "plan"; stop: AbortController | null }
const MODES = [{ id: "code", name: "Code", description: "Works on the task; asks before risky steps" }, { id: "plan", name: "Plan", description: "Looks and answers with a plan, changes nothing" }];
const KIND: Record<string, string> = { read_file: "read", view_image: "read", symbols: "read", edit_file: "edit", multi_edit: "edit", write_file: "edit", apply_patch: "edit", search: "search", grep: "search", glob: "search", list_files: "search", code_graph: "search", code_nav: "search", recall: "search", bash: "execute", run_tests: "execute", process_start: "execute", web_fetch: "fetch", web_search: "fetch", pr_read: "fetch", todo_write: "think" };
class RpcError extends Error { constructor(public code: number, message: string) { super(message); } }

export async function serveAcp(input: AsyncIterable<Uint8Array | string>, write: (line: string) => void): Promise<void> {
  const sessions = new Map<string, Session>(), waiting = new Map<number, { done(v: any): void; fail(e: Error): void }>();
  let next = 1, running: Promise<any>[] = [];
  const send = (m: any) => write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  const ask = (method: string, params: any) => new Promise<any>((done, fail) => { const id = next++; waiting.set(id, { done, fail }); send({ id, method, params }); });
  const update = (s: Session, u: any) => send({ method: "session/update", params: { sessionId: s.id, update: u } });
  const text = (t: string) => ({ type: "text", text: t });
  const find = (id: string) => { const s = sessions.get(id); if (!s) throw new RpcError(-32602, `unknown session ${id}`); return s; };
  const open = (cwd: string, id: string, history: Msg[] = []) => {
    if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new RpcError(-32602, "cwd must be an absolute path");
    const s: Session = { id, ctx: loadCtx(findRoot(resolve(cwd))), history, mode: "code", stop: null };
    sessions.set(id, s);
    return s;
  };
  const modes = (s: Session) => ({ currentModeId: s.mode, availableModes: MODES });

  const prompt = async (p: any) => {
    const s = find(p.sessionId);
    if (s.stop) throw new RpcError(-32600, "this session is still working on the last message");
    const words: string[] = [], images: string[] = [];
    const typed: string[] = [];
    for (const b of p.prompt ?? []) {
      if (b.type === "text") { words.push(b.text); typed.push(b.text); }
      else if (b.type === "image" && b.data) images.push(b.data);
      else if (b.type === "resource" && b.resource?.text != null) words.push(`### ${b.resource.uri}\n\`\`\`\n${b.resource.text}\n\`\`\``);
      else if (b.type === "resource_link") { let f = b.uri; try { f = fileURLToPath(b.uri); } catch {} words.push(`(The user points to ${f}${b.name ? `, "${b.name}"` : ""})`); }
    }
    const got = attach(s.ctx, words.join("\n\n")), stop = (s.stop = new AbortController());
    let call = "", current = "", sent = "";
    const chunk = (t: string) => { if (t) update(s, { sessionUpdate: "agent_message_chunk", content: text(t) }); };
    const on = (e: AgUiEvent) => {
      if (e.type === "STEP_STARTED") sent = "";
      else if (e.type === "CUSTOM" && e.name === "draft") { if (e.value.kind === "text") { sent += e.value.text; chunk(e.value.text); } else if (e.value.kind === "restart" && sent) { sent = ""; chunk("\n\n(started again)\n\n"); } }
      else if (e.type === "TEXT_MESSAGE_CONTENT") { const t = String(e.delta); chunk(sent && t.startsWith(sent.trim()) ? t.slice(sent.trim().length) : sent ? `\n\n${t}` : t); sent = ""; }
      else if (e.type === "TOOL_CALL_START") { call = e.toolCallName; current = e.toolCallId; }
      else if (e.type === "TOOL_CALL_ARGS") {
        let a: any = {}; try { a = JSON.parse(e.delta); } catch {}
        const path = typeof a.path === "string" ? join(s.ctx.root, a.path) : null;
        update(s, { sessionUpdate: "tool_call", toolCallId: e.toolCallId, title: doing(call, a), name: call, kind: KIND[call] ?? "other", status: "in_progress", rawInput: a,
          ...(path ? { locations: [{ path, ...(a.start ? { line: a.start } : {}) }] } : {}),
          ...(call === "edit_file" && path ? { content: [{ type: "diff", path, oldText: String(a.old ?? ""), newText: String(a.new ?? "") }] } : {}) });
        if (call === "todo_write") update(s, { sessionUpdate: "plan", entries: (a.items ?? []).map((i: any) => ({ content: String(i.content), priority: "medium", status: i.status })) });
      } else if (e.type === "TOOL_CALL_RESULT") {
        const out = String(e.content);
        update(s, { sessionUpdate: "tool_call_update", toolCallId: e.toolCallId, status: /^(Error|Denied|The human declined)/.test(out) ? "failed" : "completed", ...(call === "edit_file" && !out.startsWith("Error") ? {} : { content: [{ type: "content", content: text(out) }] }) });
      }
    };
    const allow = async (q: string) => {
      const r = await ask("session/request_permission", { sessionId: s.id, toolCall: { toolCallId: current, title: q.slice(0, 500) }, options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] }).catch(() => null);
      return r?.outcome?.outcome === "selected" && r.outcome.optionId === "allow";
    };
    try {
      const r = await runAgent(s.ctx, { said: typed.join("\n"), prompt: got.prompt, images: [...images, ...got.images], history: s.history, threadId: s.id, plan: s.mode === "plan", signal: stop.signal, stream: true, onEvent: on, ask: allow });
      s.history = repair(r.messages.slice(1).filter((m) => m.role !== "system"));
      if (stop.signal.aborted) return { stopReason: "cancelled" };
      if (r.status === "error") { if (/step limit/i.test(r.error ?? "")) return { stopReason: "max_turn_requests" }; throw new RpcError(-32603, r.error ?? "failed"); }
      return { stopReason: "end_turn" };
    } finally { s.stop = null; }
  };

  const handle = async (method: string, p: any): Promise<any> => {
    switch (method) {
      case "initialize": return { protocolVersion: 1, agentCapabilities: { loadSession: true, promptCapabilities: { image: true, embeddedContext: true, audio: false } }, agentInfo: { name: "meelin", title: "Meelin", version: pkg.version }, authMethods: [] };
      case "authenticate": return {};
      case "session/new": { const s = open(p.cwd, `acp-${crypto.randomUUID()}`); return { sessionId: s.id, modes: modes(s) }; }
      case "session/load": {
        const s = open(p.cwd, String(p.sessionId));
        if (listChats(s.ctx, 1000).some((c) => c.thread === s.id)) s.history = loadChat(s.ctx, s.id).messages;
        for (const m of s.history) if ((m.role === "user" && !m.content.startsWith("[")) || (m.role === "assistant" && m.content)) update(s, { sessionUpdate: m.role === "user" ? "user_message_chunk" : "agent_message_chunk", content: text(m.content) });
        return { modes: modes(s) };
      }
      case "session/set_mode": { const s = find(p.sessionId); if (!MODES.some((m) => m.id === p.modeId)) throw new RpcError(-32602, `unknown mode ${p.modeId}`); s.mode = p.modeId; return {}; }
      case "session/prompt": return prompt(p);
      case "session/cancel": sessions.get(p.sessionId)?.stop?.abort(); return {};
      default: throw new RpcError(-32601, `unknown method ${method}`);
    }
  };
  const line = (raw: string) => {
    let m: any;
    try { m = JSON.parse(raw); } catch { return send({ id: null, error: { code: -32700, message: "not JSON" } }); }
    if (!m.method) { const w = waiting.get(m.id); waiting.delete(m.id); if (m.error) w?.fail(new Error(m.error.message)); else w?.done(m.result); return; }
    // Prompts run for a long time: go on reading, or a cancel or an approval could never arrive.
    running.push(handle(m.method, m.params ?? {}).then((result) => { if (m.id != null) send({ id: m.id, result }); }, (e) => { if (m.id != null) send({ id: m.id, error: { code: e.code ?? -32603, message: String(e.message ?? e) } }); }));
  };
  const dec = new TextDecoder();
  let buf = "";
  for await (const part of input) {
    buf += typeof part === "string" ? part : dec.decode(part, { stream: true });
    for (let at = buf.indexOf("\n"); at >= 0; at = buf.indexOf("\n")) { const l = buf.slice(0, at).trim(); buf = buf.slice(at + 1); if (l) line(l); }
  }
  for (const s of sessions.values()) s.stop?.abort(); // the editor is gone
  for (const w of waiting.values()) w.fail(new Error("closed"));
  await Promise.allSettled(running);
}
