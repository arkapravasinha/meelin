import { afterAll, describe, expect, test } from "bun:test";
import { makeCtx, scriptModel, resetModel, call } from "./helpers";
import { chat, type ModelRef } from "../src/providers";
import { visibleText, type Delta } from "../src/stream";
import { runAgent } from "../src/agent";
import { runShell } from "../src/tools";
import { descendants, msysRows } from "../src/platform";
import { LivePrinter, Prose, doing, seconds } from "../src/live";

let handler: (body: any, path: string, n: number) => Response, seen: { path: string; body: any }[] = [];
const gw = Bun.serve({ port: 0, async fetch(q) { const body = await q.json(), path = new URL(q.url).pathname; seen.push({ path, body }); return handler(body, path, seen.length); } });
afterAll(() => gw.stop(true));
let k = 0;
const model = (kind = "openai"): ModelRef => ({ provider: "x", model: `s${++k}`, cfg: { kind, baseUrl: `http://127.0.0.1:${gw.port}` } as any });
/** Events cut into 7-byte pieces: chunk borders fall inside lines, tags and characters. */
const sse = (events: any[]) => {
  const all = new TextEncoder().encode(events.map((e) => (typeof e === "string" ? e : `event: x\ndata: ${JSON.stringify(e)}\n\n`)).join(""));
  return new Response(new ReadableStream({ start(c) { for (let i = 0; i < all.length; i += 7) c.enqueue(all.slice(i, i + 7)); c.close(); } }), { headers: { "content-type": "text/event-stream" } });
};
const DONE = "data: [DONE]\n\n";
const d = (delta: any, finish_reason: any = null) => ({ choices: [{ delta, finish_reason }] });
const ask = async (m: ModelRef, h: typeof handler, tools: any[] = []) => {
  handler = h; seen = [];
  const got: Delta[] = [];
  const r = await chat(m, [{ role: "user", content: "hi" }], tools, { onDelta: (x) => got.push(x) });
  return { r, got, text: got.map((x) => (x.kind === "text" ? x.text : "")).join("") };
};

describe("OpenAI-compatible streams", () => {
  test("text, thinking, a tool call in pieces and usage arrive as in one reply", async () => {
    const { r, got, text } = await ask(model(), () => sse([
      d({ role: "assistant", content: "", reasoning: "hm" }), d({ content: "<thi" }), d({ content: "nk>secret</think>\n\nCafé " }), d({ content: "ok" }),
      d({ tool_calls: [{ index: 0, id: "a", function: { name: "read", arguments: "{\"pa" } }] }), d({ tool_calls: [{ index: 0, function: { arguments: "th\":\"x\"}" } }] }),
      d({}, "tool_calls"), { choices: [], usage: { prompt_tokens: 9, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } }, DONE,
    ]));
    expect(seen[0].body).toMatchObject({ stream: true, stream_options: { include_usage: true } });
    expect(r).toEqual({ text: "Café ok", toolCalls: [{ id: "a", name: "read", args: { path: "x" } }], usage: { in: 9, out: 3, cached: 4 }, stop: "tool_calls" });
    expect(text).toBe("Café ok");
    expect(got[0].kind).toBe("thinking");
  });
  test("several whole calls with the same index, or none, stay separate", async () => {
    const f = (id: string, extra: any = {}) => ({ id, function: { name: id, arguments: "{}" }, ...extra });
    for (const extra of [{ index: 0 }, {}]) {
      const { r } = await ask(model(), () => sse([d({ tool_calls: [f("a", extra)] }), d({ tool_calls: [f("b", extra)] }, "tool_calls"), DONE]));
      expect(r.toolCalls.map((c) => c.name)).toEqual(["a", "b"]);
    }
  });
  test("a call that was cut off is not run", async () => {
    const { r } = await ask(model(), () => sse([d({ tool_calls: [{ index: 0, id: "a", function: { name: "w", arguments: "{\"x\":" } }] }), d({}, "length"), DONE]));
    expect(r.toolCalls[0].invalid).toContain("cut off");
  });
  test("a server that ignores or refuses streaming still answers", async () => {
    const whole = () => Response.json({ choices: [{ message: { content: "plain" }, finish_reason: "stop" }] });
    expect((await ask(model(), whole)).r.text).toBe("plain");
    const m = model();
    expect((await ask(m, (b) => (b.stream_options ? new Response("unknown field stream_options", { status: 400 }) : b.stream ? new Response("stream is not supported", { status: 400 }) : whole()))).r.text).toBe("plain");
    expect(seen).toHaveLength(3);
    await ask(m, whole);
    expect(seen).toHaveLength(1); // remembered
  });
  test("a dropped stream starts again and says so; one failure inside the stream is retried", async () => {
    const good = [d({ content: "whole" }, "stop"), DONE];
    for (const bad of [[d({ content: "ha" })], [d({ content: "ha" }), { error: { code: 503, message: "busy" } }]]) {
      const { r, got } = await ask(model(), (_b, _p, n) => sse(n === 1 ? bad : good));
      expect(r.text).toBe("whole");
      expect(got.map((x) => x.kind)).toEqual(["text", "restart", "text"]);
    }
  });
  test("without a listener nothing is streamed", async () => {
    seen = []; handler = () => Response.json({ choices: [{ message: { content: "x" } }] });
    await chat(model(), [{ role: "user", content: "hi" }]);
    expect(seen[0].body.stream).toBeUndefined();
  });
});

describe("Anthropic streams", () => {
  const events = [
    { type: "message_start", message: { usage: { input_tokens: 5, cache_read_input_tokens: 7, output_tokens: 1 } } }, { type: "ping" },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }, { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "" } }, { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } }, { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Okay" } }, { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "!" } },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t1", name: "read", input: {} } }, { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "{\"path\":" } }, { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: "\"x\"}" } },
  ];
  const end = [{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } }, { type: "message_stop" }];
  test("text, tool input and cumulative usage", async () => {
    const { r, text, got } = await ask(model("anthropic"), () => sse([...events, ...end]));
    expect(r).toEqual({ text: "Okay!", toolCalls: [{ id: "t1", name: "read", args: { path: "x" } }], usage: { in: 12, out: 20, cached: 7, cacheWrite: 0 }, stop: "tool_use" });
    expect(text).toBe("Okay!");
    expect(got[0].kind).toBe("thinking");
  });
  test("overloaded in the stream is retried; Vertex uses its streaming address", async () => {
    const { r } = await ask(model("vertex-anthropic"), (_b, _p, n) => sse(n === 1 ? [...events, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }] : [...events, ...end]));
    expect(r.text).toBe("Okay!");
    expect(seen.map((s) => s.path.split(":").pop())).toEqual(["streamRawPredict", "streamRawPredict"]);
  });
});

test("a think tag cut anywhere never shows", () => {
  const s = "  <think>a < b</think>\n1 < 2 <b> end";
  for (let i = 0; i <= s.length; i++) for (let j = i; j <= s.length; j += 3) {
    let out = ""; const v = visibleText((t) => (out += t));
    v.add(s.slice(0, i)); v.add(s.slice(i, j)); v.add(s.slice(j)); v.end();
    expect(out).toBe("1 < 2 <b> end");
  }
});

/** A tiny terminal: enough of the escape codes to know what a person sees. */
function screen(columns = 40) {
  const rows: string[] = [""]; let y = 0, x = 0;
  return {
    isTTY: true, columns,
    write(s: string) {
      for (const m of s.matchAll(/\x1b\[(\d*)([A-Za-z])|([\s\S])/g)) {
        const n = +(m[1] || 1);
        if (m[2] === "J") { rows[y] = rows[y].slice(0, x); rows.length = y + 1; }
        else if (m[2] === "A") y = Math.max(0, y - n);
        else if (m[2] === "G") x = n - 1;
        else if (m[2]) continue;
        else if (m[3] === "\n") { y++; x = 0; rows[y] ??= ""; }
        else { if (x === columns) { y++; x = 0; rows[y] ??= ""; } rows[y] = rows[y].padEnd(x).slice(0, x) + m[3] + rows[y].slice(x + 1); x++; }
      }
    },
    text: () => rows.map((r) => r.trimEnd()).join("\n"),
  };
}
const plain = { d: String, r: String, y: String, m: String, cy: String };

describe("the terminal", () => {
  const draft = (text: string) => ({ type: "CUSTOM", name: "draft", value: { kind: "text", text } });
  test("a draft appears while it is written, the status stays below it, and the answer is not repeated", () => {
    const t = screen(), p = new LivePrinter(t, plain, "Ctrl-C stops");
    p.start();
    p.on({ type: "STEP_STARTED" });
    expect(t.text()).toMatch(/Thinking · 0 s · Ctrl-C stops/);
    const long = "This sentence is longer than one row of this small terminal, so it wraps.";
    for (const w of long.match(/.{1,5}/g)!) {
      p.on(draft(w));
      expect(t.text().split("\n").at(-1)!.length).toBeLessThanOrEqual(40);
    }
    expect(t.text()).toContain("Writing");
    p.on(draft("\n\n\n")); // the model's blank end is not part of the answer
    p.on({ type: "TEXT_MESSAGE_CONTENT", delta: `${long}\n\n✓ Verified` });
    p.on({ type: "RUN_FINISHED" });
    expect(t.text()).toBe(`\n${long.slice(0, 40).trimEnd()}\n${long.slice(40)}\n\n✓ Verified\n0 s\n`);
  });
  test("tools are named in plain words and a rejected draft is called one", () => {
    const t = screen(100), p = new LivePrinter(t, plain);
    p.start(); p.on({ type: "STEP_STARTED" }); p.on(draft("All tests pass"));
    p.on({ type: "CUSTOM", name: "verifying", value: { cmd: "bun test" } });
    expect(t.text()).toContain("Checking the work: bun test");
    p.on({ type: "CUSTOM", name: "verification", value: { cmd: "bun test", ok: false } });
    expect(t.text()).toContain("the answer above does not count yet");
    p.on({ type: "TOOL_CALL_START", toolCallName: "read_file" }); p.on({ type: "TOOL_CALL_ARGS", delta: '{"path":"src/auth.ts"}' });
    expect(t.text()).toContain("Reading auth.ts");
    p.stop();
    expect(t.text()).not.toContain("Reading auth.ts");
  });
  test("a pipe gets finished text only", () => {
    let out = ""; const p = new LivePrinter({ write: (s) => (out += s) }, plain);
    p.start(); p.on(draft("part")); p.on({ type: "TEXT_MESSAGE_CONTENT", delta: "whole" }); p.on({ type: "RUN_FINISHED" });
    expect(out).toBe("\nwhole\n");
  });
  test("words for tools and time", () => {
    expect([doing("bash", { command: "bun   test" }), doing("mcp__jira__get_issue", {}), doing("delegate", { tasks: [1, 2] }), doing("web_fetch", { url: "nope" })]).toEqual(["Running bun test", "Using jira: get issue", "2 helpers at work", "Reading a web page"]);
    expect([seconds(900), seconds(125_000)]).toEqual(["1 s", "2 min 5 s"]);
  });
});

describe("stopping", () => {
  test("Ctrl-C ends a run during a command, and later calls do not start", async () => {
    const ctx = makeCtx(), stop = new AbortController();
    scriptModel([{ toolCalls: [call("bash", { command: "sleep 20 | cat" }), call("bash", { command: "echo late > late.txt" })] }, { text: "never" }]);
    const t0 = Date.now(); setTimeout(() => stop.abort(), 300);
    const r = await runAgent(ctx, { prompt: "x", signal: stop.signal });
    resetModel();
    expect(r).toMatchObject({ status: "error", error: "aborted" });
    expect(Date.now() - t0).toBeLessThan(12_000);
    expect(await Bun.file(`${ctx.root}/late.txt`).exists()).toBe(false);
  }, 25000);
  test("a command does not start when the stop came just before it", async () => {
    const root = makeCtx().root, t0 = Date.now();
    const r = await runShell("echo late > late.txt; sleep 8", root, 60_000, {}, AbortSignal.abort());
    expect(r.code).not.toBe(0);
    expect(Date.now() - t0).toBeLessThan(5000);
    expect(await Bun.file(`${root}/late.txt`).exists()).toBe(false);
  }, 15_000);
  test("a timeout stops what the shell started too, and keeps the output so far", async () => {
    const root = makeCtx().root, t0 = Date.now();
    const r = await runShell("echo before; (sleep 12; echo late > late.txt) | cat", root, 1500);
    expect(Date.now() - t0).toBeLessThan(11_000);
    expect(r.out.trim()).toBe("before");
    expect(r.code).not.toBe(0);
    await Bun.sleep(Math.max(0, 13_500 - (Date.now() - t0)));
    expect(await Bun.file(`${root}/late.txt`).exists()).toBe(false); // it did not go on in the background
  }, 25000);
  test("output with cut characters arrives whole", async () => {
    const r = await runShell("i=0; while [ $i -lt 3000 ]; do echo 'žluťoučký kůň'; i=$((i+1)); done", makeCtx().root);
    expect(r).toMatchObject({ code: 0, err: "" });
    expect(r.out.trim().split(/\r?\n/).every((l) => l === "žluťoučký kůň")).toBe(true);
  }, 25000);
  test("programs of Git Bash are found through its own process list", () => {
    const rows = msysRows("      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND\n      900       1     900       4100  ?         197609 12:00:00 /usr/bin/bash\nS     901     900     900       5200  ?         197609 12:00:00 /usr/bin/sleep\n      950       1     950       6000  ?         197609 11:00:00 /usr/bin/other\n");
    expect(rows.map((r) => r.win)).toEqual([4100, 5200, 6000]);
    expect(descendants(rows.map((r) => [r.pid, r.ppid]), [900])).toEqual([900, 901]);
    expect(descendants([[2, 1], [1, 2], [3, 2]], [1])).toEqual([1, 2, 3]); // a loop (reused pids) ends
  });
});

test("markdown is styled while it arrives, whatever the pieces are", () => {
  const text = "# Plan\n**Cause:** `src/a.ts` has 2**3 and a * b.\n- one\n  * two **bold**\n```ts\nconst x = `a` ** 2; // - no\n```\nEnd **open\nnext";
  const want = "\x1b[1mPlan\x1b[0m\n\x1b[1mCause:\x1b[0m \x1b[36msrc/a.ts\x1b[0m has 2**3 and a * b.\n• one\n  • two \x1b[1mbold\x1b[0m\n\x1b[2m```ts\x1b[0m\nconst x = `a` ** 2; // - no\n\x1b[2m```\x1b[0m\nEnd \x1b[1mopen\x1b[0m\nnext";
  const merge = (s: string) => s.replace(/\x1b\[0m\x1b\[(1|36|2)m/g, (m, c, i) => (s.slice(0, i).match(/.*\x1b\[(\d+)m/s)?.[1] === c ? "" : m)); // pieces of one bold word are closed and opened again
  for (const size of [1, 2, 3, 7, 1000]) {
    const p = new Prose(); let shown = "", plain = "";
    for (let i = 0; i < text.length; i += size) { const r = p.add(text.slice(i, i + size)); shown += r.shown; plain += r.plain; }
    const r = p.add("", true); shown += r.shown; plain += r.plain;
    expect(merge(shown)).toBe(want);
    expect(plain).toBe(Bun.stripANSI(want));
  }
});
