/**
 * One Bun process: REST API + SSE live events + AG-UI endpoint + dashboard + background loops
 * (workers, connector sync, study loop, reflection, nightly evolve, trajectory analysis).
 *
 * Security: binds 127.0.0.1 by default; every request needs the per-install token (cookie set by
 * `meelin serve` opening the browser with ?token=, or `Authorization: Bearer`). CSRF-safe: JSON only + Origin check.
 */
import { join } from "node:path";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { globalDir, reloadIfChanged } from "./config";
import type { Ctx } from "./config";
import { openDb, onEvent, kvGet, kvSet, emit, brainPath } from "./db";
import { WorkspaceSet, listWorkspaces, workspaceId } from "./workspaces";
import * as tasks from "./tasks";
import { search } from "./search";
import { wordDiff } from "./diff";
import { decide, findConflicts, noteChanges, reviewList } from "./review";
import { listMemories, memoryGraph, getMemory, updateMemory, remember, forget, recall } from "./brain";
import { listApprovals, resolveApproval } from "./approvals";
import { toolDiff, listForged, approveTool, setToolStatus, rollbackTool, moveTool, moveSkill, listSkills, setSkillStatus } from "./forge";
import { listPanels, upsertPanel, removePanel, getTheme, seedPanels, PANEL_KIT_CSS } from "./ui";
import { runAgent } from "./agent";
import { startWorkers, mergeTask, taskDiff } from "./orchestrator";
import { syncAll } from "./connectors";
import { studyTick } from "./study";
import { evolve } from "./evolve";
import { reflectPending } from "./brain";
import { startNotifier } from "./notify";
import { sessionTrace, trajectoryStats, analyzeTrajectories, toOtlp } from "./trace";
import { indexCode } from "./indexer";
import { listModels, pingModel, type Msg, type ToolSpec } from "./providers";
import { configView, saveConfig, exportConfig, importPreview, setTrust } from "./configapi";
import { COMMANDS } from "./commands";
import { listJobs, createJob, getJob, updateJob, deleteJob, runJob, jobRuns, tickJobs, releaseStuckJobs, toCron, describeCron, nextRun, JOB_TEMPLATES } from "./jobs";
import { learningReport } from "./learning";
import { attach, findFiles } from "./attach";
import { listChats, loadChat } from "./chats";
import { readPicture } from "./picture";
import { undo } from "./checkpoint";
import * as runs from "./live-runs";
import { listLoops } from "./loop";
import { approveSpec, getSpec, listSpecs, saveSpec, specProblems } from "./spec";
import { spendRows, spentToday } from "./spend";

const WEB = join(import.meta.dir, "..", "web", "index.html");

/**
 * Dashboard token lives OUTSIDE the workspace (~/.config/meelin/<repo-hash>.token, mode 0600) so agents,
 * whose tools are confined to the repo, cannot read it and approve their own requests through the API.
 */
export function serverToken(ctx: Ctx, global = false): string {
  const dir = globalDir();
  const file = join(dir, global ? "global-server.token" : `${Bun.hash(ctx.root).toString(36)}.token`);
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const t = crypto.randomUUID().replace(/-/g, "") + crypto.randomUUID().replace(/-/g, "");
  writeFileSync(file, t, { mode: 0o600 });
  openDb(ctx).query("DELETE FROM kv WHERE k='server.token'").run(); // legacy location
  return t;
}

const json = (d: any, status = 200) => new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json" } });

/**
 * local (default): serves one workspace. global: serves every registered workspace (meelin workspace list); the
 * dashboard picks one with ?ws=<id> / x-meelin-ws. Only registered workspaces are addressable — never an arbitrary path.
 * Each workspace keeps its own board, brain, jobs, workers and notifier; events are routed by the brain they came from.
 */
export function startServer(ctx: Ctx, opts: { port?: number; host?: string; workers?: boolean; background?: boolean; global?: boolean } = {}) {
  const token = serverToken(ctx, !!opts.global);
  const port = opts.port ?? ctx.config.server.port;
  const host = opts.host ?? "127.0.0.1";
  const set = opts.global ? new WorkspaceSet(ctx) : null;
  const running = new Map<string, () => void>();
  const startWs = (c: Ctx, label?: string) => {
    const key = brainPath(c);
    if (running.has(key)) return;
    seedPanels(c);
    const stopNotify = startNotifier(c, label);
    // Follow edits made elsewhere (`meelin use`, an editor) without a restart.
    reloadIfChanged(c);
    const watch = setInterval(() => { if (reloadIfChanged(c)) emit(openDb(c), "config.changed", { actor: "file", scope: "file", count: 1, downgrades: [] }); }, 2000);
    const workers = opts.workers !== false ? startWorkers(c) : null;
    const timers: Timer[] = opts.background !== false ? startBackground(c) : [];
    running.set(key, () => { clearInterval(watch); workers?.stop(); timers.forEach(clearInterval); runs.stopAll(c); stopNotify(); });
  };
  const scan = () => {
    if (!set) return startWs(ctx);
    for (const w of listWorkspaces()) if (!w.missing) { try { startWs(set.get(w.id), w.name); } catch (e) { console.error(`workspace ${w.name}: ${e}`); } }
  };
  scan();
  const rescan = set ? setInterval(scan, 60_000) : null; // workspaces registered later (meelin workspace add) come online
  const ctxFor = (req: Request, url: URL): Ctx => set ? set.get(url.searchParams.get("ws") || req.headers.get("x-meelin-ws")) : ctx;

  const authed = (req: Request, url: URL) => {
    const h = req.headers.get("authorization");
    if (h === `Bearer ${token}`) return true;
    const c = req.headers.get("cookie") ?? "";
    if (c.includes(`meelin_token=${token}`)) return true;
    return url.searchParams.get("token") === token;
  };
  const sameOrigin = (req: Request) => {
    const o = req.headers.get("origin");
    return !o || o === `http://${host}:${port}` || o === `http://localhost:${port}` || o === `http://127.0.0.1:${port}`;
  };

  const server = Bun.serve({
    port, hostname: host, idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const p = url.pathname;
      if (p === "/" || p === "/index.html") {
        if (!authed(req, url)) return new Response("Open the link printed by `meelin serve` (it includes your token).", { status: 401 });
        const html = readFileSync(WEB, "utf8");
        return new Response(html, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store", // upgrades must never show a stale UI
            "set-cookie": `meelin_token=${token}; HttpOnly; SameSite=Strict; Path=/`,
            "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-src 'self' blob: data:; connect-src 'self'",
          },
        });
      }
      if (p === "/health") return json({ ok: true });
      if (!authed(req, url)) return json({ error: "unauthorized" }, 401);
      if (req.method !== "GET" && !sameOrigin(req)) return json({ error: "bad origin" }, 403);
      try {
        if (p === "/api/workspaces" && req.method === "GET") {
          const cur = ctxFor(req, url);
          const list = set ? listWorkspaces().map((w) => ({ id: w.id, name: w.name, root: w.root, missing: w.missing })) : [{ id: workspaceId(ctx.root), name: ctx.root.split(/[\\/]/).pop(), root: ctx.root, missing: false }];
          return json({ mode: set ? "global" : "local", current: workspaceId(cur.root), workspaces: list });
        }
        return await route(ctxFor(req, url), req, url, p);
      } catch (e: any) {
        return json({ error: String(e?.message ?? e) }, 400);
      }
    },
  });
  return {
    url: `http://${host === "0.0.0.0" ? "localhost" : host}:${server.port}/?token=${token}`,
    stop() { server.stop(true); if (rescan) clearInterval(rescan); for (const stop of running.values()) stop(); running.clear(); },
  };
}

function startBackground(ctx: Ctx): Timer[] {
  const t: Timer[] = [];
  const safe = (name: string, fn: () => Promise<any>) => () => fn().catch((e) => emit(openDb(ctx), "background.error", { name, error: String(e) }));
  releaseStuckJobs(ctx);
  t.push(setInterval(safe("jobs", () => tickJobs(ctx)), 20_000));
  t.push(setInterval(safe("reindex", () => indexCode(ctx)), 60_000));
  t.push(setInterval(safe("reflect", () => reflectPending(ctx)), 120_000));
  if (ctx.config.connectors.syncEveryMin) t.push(setInterval(safe("sync", () => syncAll(ctx)), ctx.config.connectors.syncEveryMin * 60_000));
  if (ctx.config.study.enabled) t.push(setInterval(safe("study", () => studyTick(ctx)), ctx.config.study.everyMin * 60_000));
  t.push(setInterval(safe("evolve", async () => {
    const db = openDb(ctx);
    const last = +(kvGet(db, "evolve.last") ?? 0);
    if (Date.now() - last > 20 * 3600_000) {
      await evolve(ctx);
      analyzeTrajectories(ctx);
      if (ctx.config.ui.proactive) await (await import("./uiadvisor")).adviseUi(ctx);
    }
  }), 15 * 60_000));
  return t;
}

function sse(ctx: Ctx, filter?: (type: string, data: any) => boolean) {
  let off: (() => void) | null = null;
  let ping: Timer;
  const stream = new ReadableStream({
    start(c) {
      const enc = new TextEncoder();
      c.enqueue(enc.encode(`retry: 2000\n\n`));
      const mine = brainPath(ctx);
      off = onEvent((e) => {
        if (e.src && e.src !== mine) return; // another workspace's (or brain's) event
        if (filter && !filter(e.type, e.data)) return;
        try { c.enqueue(enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e.data)}\n\n`)); } catch {}
      });
      ping = setInterval(() => { try { c.enqueue(enc.encode(`: ping\n\n`)); } catch {} }, 15_000);
    },
    cancel() { off?.(); clearInterval(ping); },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
}

/** An AG-UI user message is a string, or parts of text and pictures. */
function userContent(c: any): { text: string; images: string[] } {
  if (typeof c === "string") return { text: c, images: [] };
  if (!Array.isArray(c)) return { text: JSON.stringify(c ?? ""), images: [] };
  const images = c.map((p) => (p?.type === "binary" && /^image\//.test(p.mimeType ?? "") ? p.data : p?.type === "image" && p.source?.type === "data" ? p.source.value : null)).filter((d): d is string => typeof d === "string");
  if (images.length > 6) throw new Error("at most 6 pictures per message");
  if (images.some((d) => d.length > 6_700_000)) throw new Error("a picture may have at most 5 MB");
  if (images.some((d) => !/^(\/9j\/|R0lG|UklG|iVBORw0KGgo)/.test(d))) throw new Error("pictures must be PNG, JPEG, GIF or WebP");
  return { text: c.filter((p) => p?.type === "text").map((p) => String(p.text ?? "")).join("\n"), images };
}

/** AG-UI: POST RunAgentInput → SSE stream of AG-UI events. */
async function agui(ctx: Ctx, req: Request) {
  const input: any = await req.json();
  const msgs: Msg[] = (input.messages ?? []).flatMap((m: any): Msg[] => {
    if (m.role === "user") return [{ role: "user", content: userContent(m.content).text }];
    if (m.role === "assistant")
      return [{ role: "assistant", content: m.content ?? "", tool_calls: (m.toolCalls ?? []).map((c: any) => ({ id: c.id, name: c.function?.name, args: safe(c.function?.arguments) })) }];
    if (m.role === "tool") return [{ role: "tool", tool_call_id: m.toolCallId, content: String(m.content ?? "") }];
    return [];
  });
  const lastUser = [...msgs].reverse().find((m) => m.role === "user");
  const opts = input.forwardedProps ?? {}, last = [...(input.messages ?? [])].reverse().find((m: any) => m.role === "user");
  // Our own dashboard lets Meelin keep the conversation, tool results included. Other clients send all of it each time.
  const saved = opts.saved === true && !!input.threadId;
  const got = attach(ctx, lastUser?.content ?? ""), images = [...userContent(last?.content ?? "").images, ...got.images];
  const kept = saved ? listChats(ctx, 1000).some((c) => c.thread === input.threadId) ? loadChat(ctx, input.threadId).messages : [] : msgs.at(-1) === lastUser ? msgs.slice(0, -1) : msgs;
  const me = input.threadId ? runs.begin(ctx, String(input.threadId), "chat") : null;
  const clientTools: ToolSpec[] = (input.tools ?? []).map((t: any) => ({ name: t.name, description: t.description ?? "", parameters: t.parameters ?? { type: "object", properties: {} } }));
  const ctxText = (input.context ?? []).map((c: any) => `${c.description}: ${typeof c.value === "string" ? c.value : JSON.stringify(c.value)}`).join("\n");
  const enc = new TextEncoder();
  let controller!: ReadableStreamDefaultController;
  const stream = new ReadableStream({ start(c) { controller = c; } });
  const abort = me?.stop ?? new AbortController();
  req.signal.addEventListener("abort", () => abort.abort());
  const out = (e: any) => { try { controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`)); } catch {} };
  (async () => {
    // Initial state snapshot: board + approvals, so AG-UI clients have shared state.
    controller.enqueue(enc.encode(`data: ${JSON.stringify({ type: "STATE_SNAPSHOT", snapshot: { approvalsPending: listApprovals(ctx, "pending").length, tasks: tasks.listTasks(ctx).length } })}\n\n`));
    await runAgent(ctx, {
      role: input.forwardedProps?.role ?? "default",
      prompt: got.prompt,
      said: saved ? lastUser?.content : undefined, // from our own dashboard; what other clients send may come from anywhere
      images,
      history: kept,
      plan: opts.plan === true,
      inbox: me?.inbox,
      clientTools,
      threadId: input.threadId,
      runId: input.runId,
      taskId: input.forwardedProps?.taskId,
      extraSystem: ctxText ? `## Context from the client\n${ctxText}` : undefined,
      onEvent: (e) => { try { controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`)); } catch {} },
      signal: abort.signal,
      stream: input.forwardedProps?.stream === true, // drafts are our own event, so only clients that know them get them
    });
  })()
    // Failures before the run starts (e.g. an unknown provider) must still end the stream, or the client waits forever.
    .catch((e) => out({ type: "RUN_ERROR", message: String(e?.message ?? e), timestamp: Date.now() }))
    .finally(() => { if (me) runs.end(ctx, String(input.threadId), me); try { controller.close(); } catch {} });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache" } });
}

function safe(s: string) { try { return JSON.parse(s); } catch { return {}; } }

async function route(ctx: Ctx, req: Request, url: URL, p: string): Promise<Response> {
  const m = req.method;
  const body = async () => (m === "GET" ? {} : await req.json().catch(() => ({})));
  const id = (re: RegExp) => +(p.match(re)?.[1] ?? NaN);

  if (p === "/events") return sse(ctx);
  if (p === "/agui" && m === "POST") return agui(ctx, req);

  // Board
  if (p === "/api/tasks" && m === "GET") return json(tasks.listTasks(ctx, url.searchParams.get("status") ?? undefined));
  if (p === "/api/tasks" && m === "POST") return json(tasks.createTask(ctx, { ...(await body()), source: "manual" }));
  if (/^\/api\/tasks\/\d+$/.test(p)) {
    const tid = id(/(\d+)$/);
    if (m === "GET" && !tasks.getTask(ctx, tid)) return json({ error: `no task MY-${tid}` }, 404);
    if (m === "GET") return json({ ...tasks.getTask(ctx, tid), comments: tasks.listComments(ctx, tid), children: tasks.children(ctx, tid), sessions: openDb(ctx).query("SELECT id, role, model, status, tokens_in, tokens_out, started_at, ended_at FROM sessions WHERE task_id=? ORDER BY id").all(tid) });
    if (m === "PATCH") return json(tasks.updateTask(ctx, tid, await body(), "human"));
    if (m === "DELETE") { tasks.deleteTask(ctx, tid); return json({ ok: true }); }
  }
  if (/^\/api\/tasks\/\d+\/comments$/.test(p) && m === "POST") { const b: any = await body(); return json({ id: tasks.addComment(ctx, id(/tasks\/(\d+)/), b.author ?? "human", b.body) }); }
  if (/^\/api\/tasks\/\d+\/diff$/.test(p)) return json({ diff: await taskDiff(ctx, id(/tasks\/(\d+)/)) });
  if (/^\/api\/tasks\/\d+\/merge$/.test(p) && m === "POST") return json({ out: await mergeTask(ctx, id(/tasks\/(\d+)/)) });

  // Chats: stop, speak to a working agent, go on with an old one, take changes back
  if (p === "/api/chat/stop" && m === "POST") return json({ ok: runs.stop(ctx, String(((await body()) as any).threadId)) });
  if (p === "/api/chat/steer" && m === "POST") { const b: any = await body(); return json({ ok: runs.steer(ctx, String(b.threadId), String(b.text ?? "")) }); }
  if (p === "/api/chats") return json(listChats(ctx, 60));
  if (p.startsWith("/api/chats/")) {
    const c = loadChat(ctx, decodeURIComponent(p.slice(11)));
    return json({ ...c, busy: !!runs.running(ctx, c.thread), messages: c.messages.filter((x) => (x.role === "user" || x.role === "assistant") && (x.content || (x as any).tool_calls?.length)).map((x: any) => ({ role: x.role, content: x.content, pictures: x.pictures, tools: (x.tool_calls ?? []).map((t: any) => ({ name: t.name, args: JSON.stringify(t.args) })) })) });
  }
  if (/^\/api\/checkpoints\/\d+\/(undo|redo)$/.test(p) && m === "POST") { const r = await undo(ctx, { id: id(/checkpoints\/(\d+)/), redo: p.endsWith("redo") }); return json({ files: r.files }); }
  if (p.startsWith("/api/pictures/")) {
    const name = p.slice(14), b = readPicture(ctx, name);
    return b ? new Response(new Uint8Array(b), { headers: { "content-type": `image/${name.split(".")[1]}`, "x-content-type-options": "nosniff", "cache-control": "private, max-age=86400" } }) : json({ error: "not found" }, 404);
  }
  if (p === "/api/files") return json(findFiles(ctx, url.searchParams.get("q") ?? ""));
  if (p === "/api/spend") return json({ today: spentToday(ctx), limits: { perDay: ctx.config.spend.perDay ?? null, perRun: ctx.config.spend.perRun ?? null }, rows: spendRows(ctx, 30) });

  // Loops
  if (p === "/api/loops" && m === "GET") return json(listLoops(ctx).map((l) => ({ ...l, rounds: JSON.parse(l.rounds), mine: !!runs.running(ctx, `loop:${l.id}`) })));
  if (p === "/api/loops" && m === "POST") return json({ id: runs.startLoop(ctx, (await body()) as any) });
  if (/^\/api\/loops\/\d+\/stop$/.test(p) && m === "POST") return json({ ok: runs.stop(ctx, `loop:${id(/loops\/(\d+)/)}`) });

  // Specs. Only a person has the token, so an approval through here is a person's approval.
  const specOut = (s: ReturnType<typeof getSpec>) => ({ ...s, problems: specProblems(s.text), busy: runs.running(ctx, `spec:${s.name}`)?.what ?? null, step: runs.running(ctx, `spec:${s.name}`)?.step ?? null });
  if (p === "/api/specs" && m === "GET") return json(listSpecs(ctx).map(specOut));
  if (p === "/api/specs" && m === "POST") { const b: any = await body(); if (!String(b.idea ?? "").trim()) throw new Error("say what you want to build"); return json({ name: runs.startSpec(ctx, "new", b.name ?? "", String(b.idea)) }); }
  const spec = p.match(/^\/api\/specs\/([a-z0-9-]+)(?:\/(approve|plan|build|check|stop))?$/);
  if (spec) {
    const [, name, op] = spec;
    if (m === "GET" && !op) return json(specOut(getSpec(ctx, name)));
    if (m === "PUT" && !op) { if (runs.running(ctx, `spec:${name}`)) throw new Error("it is being worked on; stop that first"); return json(specOut(saveSpec(ctx, name, ((await body()) as any).text))); }
    if (m === "POST" && op === "approve") return json(specOut(approveSpec(ctx, name)));
    if (m === "POST" && op === "stop") return json({ ok: runs.stop(ctx, `spec:${name}`) });
    if (m === "POST" && op) { const s = getSpec(ctx, name); if (op === "build" && !s.approved) throw new Error("approve the spec first"); return json({ name: runs.startSpec(ctx, op as any, name) }); }
  }

  // Sessions & traces
  if (p === "/api/sessions") return json(openDb(ctx).query("SELECT id, task_id, role, model, status, prompt, tokens_in, tokens_out, started_at, ended_at FROM sessions ORDER BY id DESC LIMIT 200").all());
  if (/^\/api\/sessions\/\d+$/.test(p)) {
    const sid = id(/(\d+)$/);
    return json({ messages: openDb(ctx).query("SELECT role, content, created_at FROM messages WHERE session_id=? AND role!='compact' ORDER BY id").all(sid), trace: sessionTrace(ctx, sid) });
  }
  if (/^\/api\/sessions\/\d+\/otlp$/.test(p)) return json(toOtlp(ctx, id(/sessions\/(\d+)/)));
  if (p === "/api/trajectory") return json(trajectoryStats(ctx));
  if (p === "/api/chat" && m === "POST") {
    const b: any = await body();
    const r = await runAgent(ctx, { prompt: b.prompt, role: b.role ?? "default", history: b.history });
    return json({ sessionId: r.sessionId, text: r.text, status: r.status, error: r.error });
  }

  // Search & brain
  if (p === "/api/search") return json(await search(ctx, url.searchParams.get("q") ?? "", { k: 20, kinds: url.searchParams.get("kinds")?.split(",").filter(Boolean) }));
  if (p === "/api/memories" && m === "GET") {
    const q = url.searchParams.get("q");
    return json(q ? recall(ctx, q, 40) : listMemories(ctx, 500));
  }
  if (p === "/api/memories" && m === "POST") return json(remember(ctx, { ...(await body()), origin: "user" } as any));
  if (p === "/api/memories/review" && m === "GET") return json(reviewList(ctx).map((i) => ({ ...i, ...(i.type === "pair" ? { words: wordDiff(i.older.text, i.newer.text) } : i.type === "waiting" ? { words: i.over.map((o) => wordDiff(o.text, i.note.text)) } : {}) })));
  if (p === "/api/memories/diff" && m === "GET") { const one = url.searchParams.get("id"); return json(noteChanges(ctx, one ? { id: +one } : { days: Math.min(3650, Math.max(1, +(url.searchParams.get("days") ?? 7) || 7)) }).map((x) => ({ ...x, ...(x.old != null && x.now != null ? { words: wordDiff(x.old, x.now) } : {}) }))); }
  if (p === "/api/memories/check" && m === "POST") return json(await findConflicts(ctx));
  if (p === "/api/memories/review" && m === "POST") {
    // Decided on what the person saw: if it is settled by now, or was reworded, they have to look again.
    const b: any = await body(), same = (x: any, y: any) => x?.id === y?.id && x?.text === y?.text;
    const item = reviewList(ctx).find((i) => i.type === b.type && (i.type === "pair" ? same(i.newer, b.newer) && same(i.older, b.older) : same(i.note, b.note)));
    if (!item) return json({ error: "this changed in the meantime: look again" }, 409);
    const said = decide(ctx, item, String(b.key), typeof b.text === "string" ? b.text : undefined);
    return said ? json({ said }) : json({ error: "unknown answer" }, 400);
  }
  if (p === "/api/memories/graph") return json(memoryGraph(ctx));
  if (/^\/api\/memories\/\d+$/.test(p)) {
    const mid = id(/(\d+)$/);
    if (m === "GET") return json(getMemory(ctx, mid));
    if (m === "PATCH") { updateMemory(ctx, mid, await body()); return json(getMemory(ctx, mid)); }
    if (m === "DELETE") { forget(ctx, mid); return json({ ok: true }); }
  }

  // Human-in-the-loop
  if (p === "/api/approvals") return json(listApprovals(ctx, url.searchParams.get("status") ?? undefined));
  if (/^\/api\/approvals\/\d+$/.test(p) && m === "POST") {
    const b: any = await body();
    resolveApproval(ctx, id(/(\d+)$/), !!b.approve, "dashboard", b.note);
    return json({ ok: true });
  }

  // Forge
  if (/^\/api\/forge\/tools\/[a-z0-9_]+\/diff$/.test(p) && m === "GET") { const v = (k: string) => (url.searchParams.get(k) ? +url.searchParams.get(k)! : undefined); return json(toolDiff(ctx, p.split("/")[4], v("from"), v("to"))); }
  if (p === "/api/forge") return json({ tools: listForged(ctx), skills: listSkills(ctx) });
  if (/^\/api\/forge\/tools\/[a-z0-9_]+\/(approve|reject|disable|rollback|global|workspace)$/.test(p) && m === "POST") {
    const [, name, action] = p.match(/tools\/([a-z0-9_]+)\/(\w+)$/)!;
    if (action === "rollback") rollbackTool(ctx, name);
    else if (action === "global" || action === "workspace") moveTool(ctx, name, action);
    else if (action === "approve") return json({ ok: true, ...(await approveTool(ctx, name, { print: ((await body().catch(() => null)) as any)?.print })) });
    else setToolStatus(ctx, name, action === "reject" ? "rejected" : "disabled");
    return json({ ok: true });
  }
  if (/^\/api\/forge\/skills\/[a-z0-9-]+\/(enable|disable|global|workspace)$/.test(p) && m === "POST") {
    const [, name, action] = p.match(/skills\/([a-z0-9-]+)\/(\w+)$/)!;
    if (action === "global" || action === "workspace") moveSkill(ctx, name, action);
    else setSkillStatus(ctx, name, action === "enable" ? "active" : "disabled");
    return json({ ok: true });
  }

  // Self-editable UI
  if (p === "/api/ui") return json({ panels: listPanels(ctx), theme: getTheme(ctx), kit: PANEL_KIT_CSS });
  if (p === "/api/ui/panels" && m === "POST") return json(upsertPanel(ctx, await body() as any, "human"));
  if (/^\/api\/ui\/panels\/[a-z0-9-]+$/.test(p) && m === "DELETE") { removePanel(ctx, p.split("/").pop()!); return json({ ok: true }); }
  if (/^\/api\/ui\/panels\/[a-z0-9-]+\/dismiss$/.test(p) && m === "POST") {
    const pid = p.split("/")[4];
    removePanel(ctx, pid);
    const db = openDb(ctx);
    kvSet(db, "ui.dismissed", JSON.stringify([...new Set([...JSON.parse(kvGet(db, "ui.dismissed") ?? "[]"), pid])]));
    return json({ ok: true });
  }
  if (/^\/api\/ui\/panels\/[a-z0-9-]+\/keep$/.test(p) && m === "POST") {
    const pid = p.split("/")[4];
    const row = openDb(ctx).query("SELECT spec FROM ui_panels WHERE id=?").get(pid) as any;
    if (row) {
      const spec = JSON.parse(row.spec); delete spec.suggested;
      openDb(ctx).query("UPDATE ui_panels SET spec=? WHERE id=?").run(JSON.stringify(spec), pid);
      emit(openDb(ctx), "ui.changed", { id: pid });
    }
    return json({ ok: true });
  }
  if (/^\/api\/ui\/panels\/[a-z0-9-]+\/approve$/.test(p) && m === "POST") {
    const pid = p.split("/")[4];
    openDb(ctx).query("UPDATE ui_panels SET status='active' WHERE id=?").run(pid);
    emit(openDb(ctx), "ui.changed", { id: pid });
    return json({ ok: true });
  }

  // Proactive insights surfaced by agents (ui_notify)
  if (p === "/api/insights" && m === "GET") {
    const db = openDb(ctx);
    const since = Number(kvGet(db, "insights.cleared") ?? 0);
    return json((db.query("SELECT data, created_at FROM events WHERE type='insight' AND id>? ORDER BY id DESC LIMIT 20").all(since) as any[]).map((r) => ({ ...JSON.parse(r.data), at: r.created_at })));
  }
  if (p === "/api/insights/dismiss" && m === "POST") { const db = openDb(ctx); const r = db.query("SELECT MAX(id) id FROM events").get() as any; kvSet(db, "insights.cleared", String(r?.id ?? 0)); return json({ ok: true }); }

  // AGENTS.md upkeep. Writing goes in two steps: the preview stores the descriptions, apply writes exactly those.
  if (p.startsWith("/api/agents-md")) {
    const A = await import("./agentsmd");
    if (p === "/api/agents-md" && m === "GET") return json(A.guideStatus(ctx));
    if (p === "/api/agents-md/preview" && m === "POST") {
      const b: any = await body(); let words: any, note: string | undefined;
      if (b.describe !== false) try { words = await A.describeRepo(ctx); } catch (e: any) { note = `No folder descriptions: ${e.message}`; }
      const plan = A.planGuides(ctx, { create: true, references: !!b.references, words });
      kvSet(openDb(ctx), "agentsmd.preview", JSON.stringify(plan));
      return json({ note, files: plan.filter((g) => g.state === "create" || g.state === "update").map((g) => ({ path: g.path, state: g.state, diff: A.lineDiff(g.before ?? "", g.after) })) });
    }
    if (p === "/api/agents-md/apply" && m === "POST") {
      const saved = kvGet(openDb(ctx), "agentsmd.preview");
      if (!saved) return json({ error: "nothing to write: open the preview first" }, 400);
      kvSet(openDb(ctx), "agentsmd.preview", "");
      return json(A.writeGuides(ctx, JSON.parse(saved), "human"));
    }
    if (p === "/api/agents-md/update" && m === "POST") return json(A.writeGuides(ctx, A.planGuides(ctx, { force: !!(await body() as any)?.force }), "human"));
    const pm = p.match(/^\/api\/agents-md\/proposals\/(\d+)$/);
    if (pm && m === "POST") { const b: any = await body(); try { A.decideProposal(ctx, +pm[1], !!b.accept, b.text, !!b.off); return json({ ok: true }); } catch (e: any) { return json({ error: e.message }, 400); } }
  }

  // MCP client registry
  if (p.startsWith("/api/mcp")) {
    const M = await import("./mcpclient");
    const { saveConfig: save, configView } = await import("./configapi");
    const writeServers = (scope: "global" | "workspace", mutate: (sv: any) => void, confirm: boolean) => {
      const v = configView(ctx); const next: any = structuredClone(scope === "global" ? v.scopes.global : v.config);
      next.mcp ??= { servers: {} }; next.mcp.servers ??= {}; mutate(next.mcp.servers);
      return save(ctx, next, "dashboard", confirm, scope);
    };
    const err = (e: any) => json({ error: e.message, downgrades: e.downgrades }, e.downgrades ? 409 : 400);
    if (p === "/api/mcp" && m === "GET") return json({ servers: M.mcpStatus(ctx), sources: M.IMPORT_SOURCES.map((x) => ({ id: x.id, label: x.label })) });
    if (p === "/api/mcp/import-preview" && m === "GET") return json(M.previewImports(M.discoverImports(ctx)));
    if (p === "/api/mcp/import" && m === "POST") {
      const b: any = await body(); const cands = M.discoverImports(ctx).filter((x) => x.conflict !== "same" && !x.name.startsWith("(") && (!b.names || b.names.includes(x.name)));
      try { writeServers(b.scope === "workspace" ? "workspace" : "global", (sv) => { for (const x of cands) sv[x.name] = x.config; }, !!b.confirm); } catch (e) { return err(e); }
      M.materializeImports(cands);
      const results = []; for (const x of cands) if (x.config.enabled !== false) results.push({ name: x.name, ...(await M.refreshServer(ctx, x.name)) });
      return json({ imported: cands.map((x) => x.name), results: results.map((r: any) => ({ name: r.name, ok: r.ok, tools: r.tools?.length, error: r.error, authRequired: r.authRequired })) });
    }
    if (p === "/api/mcp/secret" && m === "POST") { const b: any = await body(); if (!/^[A-Za-z0-9_.:-]+$/.test(b.name ?? "") || !b.value) return json({ error: "name and value required" }, 400); (await import("./secrets")).setSecret(b.name, String(b.value)); for (const n of Object.keys(M.servers(ctx))) if (b.name.startsWith(`mcp.${n}.`)) M.dropConnection(ctx, n); return json({ ok: true }); }
    const mm = /^\/api\/mcp\/([A-Za-z0-9_-]+)(?:\/(test|login|toggle))?$/.exec(p);
    if (mm) {
      const name = mm[1], act = mm[2];
      const scopes = M.serverScopes(ctx, name);
      if (act === "test" && m === "POST") { const r: any = await M.refreshServer(ctx, name); return json({ ok: r.ok, tools: r.tools?.length, error: r.error, authRequired: r.authRequired }); }
      if (act === "login" && m === "POST") {
        const cfg = M.servers(ctx)[name]; if (!cfg) return json({ error: "no such server" }, 404);
        let url = ""; const got = new Promise<void>((res) => {
          M.oauthLogin(name, cfg, { onUrl: (u) => { url = u; res(); }, opener: () => {} })
            .then(() => M.refreshServer(ctx, name)).catch((e) => emit(openDb(ctx), "mcp.error", { name, error: String(e.message) }));
          setTimeout(res, 15_000);
        });
        await got;
        return url ? json({ authUrl: url }) : json({ error: "could not start sign-in (see notifications)" }, 400);
      }
      if (act === "toggle" && m === "POST") { const b: any = await body(); if (!scopes.length) return json({ error: "no such server" }, 404); try { const r = writeServers(scopes[0], (sv) => { sv[name].enabled = !!b.enabled; }, !!b.confirm); M.dropConnection(ctx, name); return json(r); } catch (e) { return err(e); } }
      if (!act && m === "PUT") { const b: any = await body(); try { return json(writeServers(b.scope === "workspace" ? "workspace" : "global", (sv) => { sv[name] = b.server; }, !!b.confirm)); } catch (e) { return err(e); } }
      if (!act && m === "DELETE") { if (!scopes.length) return json({ error: "no such server" }, 404); try { for (const sc of scopes) writeServers(sc, (sv) => { delete sv[name]; }, true); } catch (e) { return err(e); } M.dropConnection(ctx, name); (await import("./secrets")).deleteSecret(`mcp.${name}`); return json({ ok: true }); }
    }
  }

  // Global brain
  if (p === "/api/brains" && m === "GET") {
    const B = await import("./brain");
    return json({ home: ctx.config.brain.home, path: brainPath(ctx), searchAlways: ctx.config.brain.searchAlways, connected: B.connectedBrains(ctx).map(({ label, scope, writable }) => ({ label, scope, writable })), shared: B.listSharedBrains(ctx) });
  }
  if (p === "/api/brains/search" && m === "GET") return json((await import("./brain")).searchBrains(ctx, url.searchParams.get("q") ?? "", 30));
  if (/^\/api\/memories\/\d+\/share$/.test(p) && m === "POST") { const b = await req.json().catch(() => ({})); try { return json((await import("./brain")).shareMemory(ctx, id(/memories\/(\d+)\/share$/), String(b.to ?? "global"), "human")); } catch (e: any) { return json({ error: e.message }, 400); } }
  if (p === "/api/memories/global" && m === "GET") return json((await import("./brain")).listGlobalMemories(ctx));
  if (/^\/api\/memories\/global\/\d+$/.test(p) && m === "DELETE") { (await import("./brain")).forgetGlobal(ctx, id(/global\/(\d+)$/)); return json({ ok: true }); }
  if (/^\/api\/memories\/\d+\/promote$/.test(p) && m === "POST") { try { return json((await import("./brain")).promoteMemory(ctx, id(/memories\/(\d+)\/promote$/))); } catch (e: any) { return json({ error: e.message }, 400); } }
  if (/^\/api\/memories\/\d+\/keep$/.test(p) && m === "POST") { try { return json((await import("./brain")).keepHere(ctx, id(/memories\/(\d+)\/keep$/))); } catch (e: any) { return json({ error: e.message }, 400); } }

  // Recurring jobs
  if (p === "/api/jobs" && m === "GET") return json({ jobs: listJobs(ctx), templates: JOB_TEMPLATES });
  if (p === "/api/jobs" && m === "POST") { try { return json(createJob(ctx, { ...(await body() as any), createdBy: "human" })); } catch (e: any) { return json({ error: e.message }, 400); } }
  if (p === "/api/jobs/preview" && m === "POST") {
    try { const c = toCron((await body() as any).schedule); let t = Date.now() / 1000; const next = [1, 2, 3].map(() => (t = nextRun(c, t))); return json({ cron: c, describe: describeCron(c), next }); }
    catch (e: any) { return json({ error: e.message }, 400); }
  }
  if (/^\/api\/jobs\/\d+$/.test(p)) {
    const jid = id(/jobs\/(\d+)$/);
    if (m === "GET") return json({ ...getJob(ctx, jid), runs: jobRuns(ctx, jid) });
    if (m === "PATCH") { try { return json(updateJob(ctx, jid, await body() as any, "human")); } catch (e: any) { return json({ error: e.message }, 400); } }
    if (m === "DELETE") { deleteJob(ctx, jid); return json({ ok: true }); }
  }
  if (/^\/api\/jobs\/\d+\/run$/.test(p) && m === "POST") { const jid = id(/jobs\/(\d+)\/run$/); runJob(ctx, jid, "manual").catch(() => {}); return json({ started: true }); }

  // What the harness has learned (self-improvement made visible)
  if (p === "/api/learning") { const B = await import("./brain"); return json({ ...learningReport(ctx), share: B.shareable(ctx).map((m) => ({ id: m.id, text: m.text, hits: m.hits })), copied: B.copiedUnasked(ctx) }); }

  // Config (view / edit / share) + command reference
  if (p === "/api/config" && m === "GET") return json(configView(ctx));
  if (p === "/api/config" && m === "PUT") {
    const b: any = await body();
    try { return json(saveConfig(ctx, b.config, "dashboard", !!b.confirmDowngrade, b.scope === "global" ? "global" : "workspace")); }
    catch (e: any) { return json({ error: e.message, downgrades: e.downgrades }, e.downgrades ? 409 : 400); }
  }
  if (p === "/api/config/export") return new Response(JSON.stringify(exportConfig(ctx), null, 2), { headers: { "content-type": "application/json", "content-disposition": 'attachment; filename="meelin.config.json"' } });
  if (p === "/api/config/import-preview" && m === "POST") { const b: any = await body(); return json(importPreview(ctx, b, b?.scope === "global" ? "global" : "workspace")); }
  if (p === "/api/config/trust" && m === "POST") return json(setTrust(ctx, !!(await body() as any).trusted, "dashboard"));
  if (p === "/api/commands") return json(COMMANDS);
  if (p === "/api/models/test" && m === "POST") return json(await pingModel(ctx, (await body() as any).ref));
  if (/^\/api\/models\/[\w.-]+$/.test(p) && m === "GET") return json(await listModels(ctx, p.split("/").pop()!).catch((e) => ({ error: String(e.message ?? e) })));

  // Ops
  if (p === "/api/sync" && m === "POST") return json(await syncAll(ctx));
  if (p === "/api/study" && m === "POST") return json(await studyTick(ctx));
  if (p === "/api/reflect" && m === "POST") return json({ reflected: await reflectPending(ctx, { force: true }) });
  if (p === "/api/evolve" && m === "POST") return json({ evolve: await evolve(ctx), trajectory: analyzeTrajectories(ctx) });
  if (p === "/api/index" && m === "POST") return json(await indexCode(ctx));
  if (p === "/api/git") { const { listTrees, whereabouts } = await import("./worktree"); return json({ where: whereabouts(ctx.root), trees: listTrees(ctx) }); }
  if (p === "/api/git/trees" && m === "POST") { const { addTree } = await import("./worktree"); return json(addTree(ctx, String(((await body()) as any).branch ?? ""))); }
  if (p === "/api/git/trees/remove" && m === "POST") { const { removeTree } = await import("./worktree"); return json(removeTree(ctx, String(((await body()) as any).path ?? ""))); }
  if (p === "/api/changes" && m === "GET") {
    const since = url.searchParams.get("since"), d = await (await import("./changes")).changes(ctx, { since: since === "last" || since === "branch" ? since : "head", tree: url.searchParams.get("tree") || undefined });
    return json({ ...d, patch: d.patch.slice(0, 2_000_000) });
  }
  if (p === "/api/stats") {
    const db = openDb(ctx);
    const one = (sql: string) => (db.query(sql).get() as any)?.n ?? 0;
    return json({
      docs: one("SELECT COUNT(*) n FROM docs"), memories: one("SELECT COUNT(*) n FROM memories"), links: one("SELECT COUNT(*) n FROM memory_links"),
      sessions: one("SELECT COUNT(*) n FROM sessions"), tasks: one("SELECT COUNT(*) n FROM tasks"), openTasks: one("SELECT COUNT(*) n FROM tasks WHERE status!='done'"),
      approvals: one("SELECT COUNT(*) n FROM approvals WHERE status='pending'"), tools: listForged(ctx).filter((t) => t.status === "active").length,
      skills: listSkills(ctx).filter((s) => s.status === "active").length,
    });
  }
  return json({ error: "not found" }, 404);
}


