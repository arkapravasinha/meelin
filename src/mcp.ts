/**
 * MCP server (stdio, JSON-RPC 2.0). Lets Claude Code / Cursor / Codex / any MCP client use Meelin's
 * brain, hybrid search, board and approvals:  claude mcp add meelin -- meelin mcp
 */
import pkg from "../package.json";
import type { Ctx } from "./config";
import { search, formatHits } from "./search";
import { recall, remember, formatMemories, retiredNote, waitingNote, MEMORY_KINDS } from "./brain";
import { createTask, listTasks, addComment } from "./tasks";
import { findTools } from "./toolindex";
import { indexCode } from "./indexer";

const TOOLS = [
  { name: "meelin_search", description: "Hybrid (BM25+semantic+learned) search over this codebase and team knowledge (Jira, email, meetings).", inputSchema: { type: "object", properties: { query: { type: "string" }, kinds: { type: "array", items: { type: "string" } }, k: { type: "integer" } }, required: ["query"] } },
  { name: "meelin_recall", description: "Recall learned memories (facts, lessons, pitfalls, decisions, preferences) with graph expansion.", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
  { name: "meelin_remember", description: "Store a durable, specific memory about this codebase. Use [[Wiki Links]] to connect notes.", inputSchema: { type: "object", properties: { kind: { type: "string", enum: MEMORY_KINDS }, text: { type: "string" }, title: { type: "string" }, files: { type: "array", items: { type: "string" } } }, required: ["kind", "text"] } },
  { name: "meelin_task_create", description: "Create a card on the Meelin board (status todo = agents pick it up).", inputSchema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" }, status: { type: "string", enum: ["backlog", "todo"] }, priority: { type: "integer" } }, required: ["title"] } },
  { name: "meelin_task_list", description: "List board tasks.", inputSchema: { type: "object", properties: { status: { type: "string" } } } },
  { name: "meelin_task_comment", description: "Comment on a task thread.", inputSchema: { type: "object", properties: { task_id: { type: "integer" }, body: { type: "string" } }, required: ["task_id", "body"] } },
  { name: "meelin_find_tools", description: "Search Meelin's tool & skill index (including tools agents forged).", inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] } },
];

/** Check arguments against the tool's own schema, so a client gets a usable message instead of a stack-trace fragment. */
function badArgs(tool: (typeof TOOLS)[number], a: any): string | null {
  if (!a || typeof a !== "object" || Array.isArray(a)) return "arguments must be an object";
  const s = tool.inputSchema as any;
  for (const k of s.required ?? []) if (a[k] == null || a[k] === "") return `"${k}" is required`;
  for (const [k, v] of Object.entries<any>(a)) {
    const p = s.properties[k];
    if (!p || v == null) continue;
    const ok = p.type === "integer" ? Number.isInteger(v) : p.type === "array" ? Array.isArray(v) : typeof v === p.type;
    if (!ok) return `"${k}" must be ${p.type === "string" ? "a string" : `an ${p.type}`}`;
    if (p.enum && !p.enum.includes(v)) return `"${k}" must be one of: ${p.enum.join(", ")}`;
  }
  return null;
}

async function call(ctx: Ctx, name: string, a: any): Promise<string> {
  switch (name) {
    case "meelin_search": return formatHits(await search(ctx, a.query, { k: a.k ?? 8, kinds: a.kinds }));
    case "meelin_recall": return formatMemories(recall(ctx, a.query, 10)) || "No memories.";
    case "meelin_remember": { const r = remember(ctx, { kind: a.kind, text: a.text, title: a.title, files: a.files, tags: a.tags, origin: "mcp" }); if (r.waiting) return waitingNote(r); return r.retired ? retiredNote(r.id, r.retired) : r.created ? `Remembered #${r.id}` : `Reinforced #${r.id}`; }
    case "meelin_task_create": { const t = createTask(ctx, { ...a, source: "mcp" }); return `MY-${t.id} created [${t.status}]`; }
    case "meelin_task_list": return listTasks(ctx, a.status).map((t) => `MY-${t.id} [${t.status}] ${t.title}`).join("\n") || "Empty.";
    case "meelin_task_comment": addComment(ctx, a.task_id, "mcp", a.body); return "ok";
    case "meelin_find_tools": return (await findTools(ctx, a.query)).map((t) => `${t.kind} ${t.name}: ${t.description}`).join("\n") || "none";
  }
  throw new Error(`unknown tool ${name}`);
}

/** Protocol revisions this server speaks (newest first); anything else is answered with the newest. */
const VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** Answer one JSON-RPC message; null = nothing to send (notification). */
export async function handleRpc(ctx: Ctx, msg: any): Promise<any | null> {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "invalid request" } };
  if (msg.id == null || typeof msg.method !== "string") return null; // notification, or a reply we did not ask for
  const ok = (result: any) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code: number, message: string) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  switch (msg.method) {
    case "initialize": return ok({ protocolVersion: VERSIONS.includes(msg.params?.protocolVersion) ? msg.params.protocolVersion : VERSIONS[0], capabilities: { tools: {} }, serverInfo: { name: "meelin", version: pkg.version } });
    case "ping": return ok({});
    case "tools/list": return ok({ tools: TOOLS });
    case "tools/call": {
      const tool = TOOLS.find((t) => t.name === msg.params?.name);
      if (!tool) return fail(-32602, `unknown tool: ${msg.params?.name ?? "(none)"}`);
      const args = msg.params.arguments ?? {};
      const text = (t: string, isError = false) => ok({ content: [{ type: "text", text: t }], ...(isError ? { isError } : {}) });
      const bad = badArgs(tool, args);
      if (bad) return text(`Error: ${bad}`, true);
      try { return text(await call(ctx, tool.name, args)); } catch (e: any) { return text(`Error: ${e?.message ?? e}`, true); }
    }
  }
  return fail(-32601, "method not found");
}

export async function startMcp(ctx: Ctx) {
  console.log = console.info = console.error; // stdout carries the protocol and nothing else
  // Without this, a workspace that was never indexed answers every search with nothing.
  indexCode(ctx).catch((e) => console.error(`index: ${e?.message ?? e}`));
  const write = (m: any) => process.stdout.write(JSON.stringify(m) + "\n");
  const dec = new TextDecoder(); // one decoder: characters may be split across chunks
  let buf = "";
  for await (const chunk of Bun.stdin.stream()) {
    buf += dec.decode(chunk, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { write({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }); continue; }
      const reply = await handleRpc(ctx, msg);
      if (reply) write(reply);
    }
  }
}
