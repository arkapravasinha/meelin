/**
 * Evolve: the self-improvement sweep (runs nightly in `serve`, or `meelin evolve`).
 *  1. Reflect any un-reflected sessions (memories, skills, tool ideas).
 *  2. Mine repeated bash command sequences across sessions → "Forge tool" cards.
 *  3. Decay stale, never-recalled memories; prune very weak ones.
 *  4. Health-check forged tools (auto-disable handled at call time) and refresh the tool index.
 */
import type { Ctx } from "./config";
import { openDb, emit, kvSet } from "./db";
import { reflectPending, exportMemoryMd } from "./brain";
import { createTask } from "./tasks";
import { syncToolIndex } from "./toolindex";

function normalizeCmd(c: string) {
  return c.replace(/\s+/g, " ").replace(/(["'])(?:(?!\1).)*\1/g, "STR").replace(/\b\d+\b/g, "N").trim().slice(0, 160);
}

export function mineRepeatedCommands(ctx: Ctx, minSessions = 3) {
  const db = openDb(ctx);
  const rows = db
    .query(`SELECT session_id, content FROM messages WHERE role='assistant' AND session_id IN (SELECT id FROM sessions ORDER BY id DESC LIMIT 200)`)
    .all() as any[];
  const seen = new Map<string, Set<number>>();
  for (const r of rows) {
    const m = JSON.parse(r.content);
    for (const c of m.tool_calls ?? []) {
      if (c.name !== "bash" || !c.args?.command) continue;
      const k = normalizeCmd(c.args.command);
      if (k.length < 12 || /^(ls|cat|git (status|diff|log)|pwd|echo)\b/.test(k)) continue;
      (seen.get(k) ?? seen.set(k, new Set()).get(k)!).add(r.session_id);
    }
  }
  const ideas: { cmd: string; sessions: number }[] = [];
  for (const [cmd, s] of seen) if (s.size >= minSessions) ideas.push({ cmd, sessions: s.size });
  ideas.sort((a, b) => b.sessions - a.sessions);
  for (const i of ideas.slice(0, 5)) {
    createTask(ctx, {
      title: `Forge tool for repeated command`,
      body: `Agents ran this command pattern in ${i.sessions} different sessions:\n\n\`\`\`sh\n${i.cmd}\n\`\`\`\n\nCreate a parameterised tool with forge_tool (least privilege, with examples as tests) so future sessions call it directly.`,
      status: "backlog", source: "agent", labels: ["forge", "evolve"], external_ref: `evolve:${Bun.hash(i.cmd).toString(36)}`,
    });
  }
  return ideas;
}

export function decayMemories(ctx: Ctx) {
  const db = openDb(ctx);
  // Untouched for 60 days and never recalled: weaken. Very weak: delete.
  db.query("UPDATE memories SET strength=strength*0.8 WHERE last_seen < unixepoch()-60*86400 AND hits=0 AND kind!='preference'").run();
  const r = db.query("DELETE FROM memories WHERE strength < 0.2 RETURNING id").all();
  return r.length;
}

export async function evolve(ctx: Ctx) {
  const reflected = await reflectPending(ctx);
  const ideas = mineRepeatedCommands(ctx);
  const pruned = decayMemories(ctx);
  const shareable = (await import("./brain")).suggestSharing(ctx);
  await syncToolIndex(ctx);
  exportMemoryMd(ctx);
  const db = openDb(ctx);
  kvSet(db, "evolve.last", String(Date.now()));
  const out = { reflected, toolIdeas: ideas.length, pruned, shareable };
  emit(db, "evolve.done", out);
  return out;
}
