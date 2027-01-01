/**
 * Notifications: desktop, webhooks (Slack/Discord/Teams/generic), ntfy push (phone), dashboard (SSE + browser).
 * Subscribes to the event bus; each channel filters by event type.
 */
import { platform } from "node:os";
import type { Ctx } from "./config";
import { onEvent, brainPath } from "./db";
import { expandEnv } from "./presets";

export const NOTIFY_EVENTS: Record<string, (d: any) => { title: string; body: string; urgent?: boolean }> = {
  "approval.requested": (d) => ({ title: `Approval needed #${d.id}`, body: `${d.tool}: ${d.reason}\n${d.preview ?? ""}`, urgent: true }),
  "task.review": (d) => ({ title: `Review MY-${d.id}`, body: d.title ?? "" }),
  "task.done": (d) => ({ title: `Done MY-${d.id}`, body: d.title ?? "" }),
  "task.failed": (d) => ({ title: `Failed MY-${d.id}`, body: `${d.title ?? ""}\n${d.error ?? ""}`, urgent: true }),
  "forge.pending": (d) => ({ title: `Forged tool awaiting approval`, body: `${d.name} v${d.version}` }),
  "forge.changed": (d) => ({ title: `A self-made tool was changed on disk`, body: `${d.name} does not run until you approve the new code: meelin forge approve ${d.name}`, urgent: true }),
  "forge.disabled": (d) => ({ title: `Forged tool auto-disabled`, body: d.name }),
  "memory.waiting": (d) => ({ title: d.asks ? "An agent wants to correct a note" : "A new rule waits for your OK", body: `${d.text}\nDecide with: meelin memory review` }),
  "memory.shareable": (d) => ({ title: d.ids.length > 1 ? `${d.ids.length} notes could help in all your projects` : "A note could help in all your projects", body: `${d.text}\nDecide with: meelin memory` }),
  "ui.pending": (d) => ({ title: `UI change awaiting approval`, body: d.title ?? d.id }),
  "job.failed": (d) => ({ title: `Job failed: ${d.name}`, body: d.error ?? "" }),
  insight: (d) => ({ title: `${({ risk: "⚠ ", decision: "Decision needed: ", finding: "", tip: "" } as any)[d.level] ?? ""}${d.title}`, body: d.body ?? "", urgent: d.level === "risk" || d.level === "decision" }),
  "job.paused": (d) => ({ title: `Job paused: ${d.name}`, body: d.reason ?? "", urgent: true }),
  "job.pending": (d) => ({ title: `Agent proposed a recurring job`, body: `${d.name} — enable it on the Jobs page` }),
  "connector.error": (d) => ({ title: `Connector ${d.name} failed`, body: d.error ?? "" }),
};

function desktop(title: string, body: string) {
  const os = platform();
  if (os === "darwin") {
    const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').slice(0, 220);
    Bun.spawn(["osascript", "-e", `display notification "${esc(body)}" with title "Meelin" subtitle "${esc(title)}"`]);
  } else if (os === "linux" && Bun.which("notify-send")) {
    Bun.spawn(["notify-send", "-a", "Meelin", title, body.slice(0, 400)]);
  } else if (os === "win32") {
    Bun.spawn(["powershell", "-NoProfile", "-Command", `[void][System.Reflection.Assembly]::LoadWithPartialName('System.Windows.Forms');` +
      `$n=New-Object System.Windows.Forms.NotifyIcon;$n.Icon=[System.Drawing.SystemIcons]::Information;$n.Visible=$true;$n.ShowBalloonTip(5000,'${title.replace(/'/g, "")}','${body.replace(/'/g, "").slice(0, 200)}',0)`]);
  }
}

async function webhook(url: string, format: string | undefined, title: string, body: string, link?: string) {
  const text = `*${title}*\n${body}${link ? `\n${link}` : ""}`;
  const payload =
    format === "discord" ? { content: text } :
    format === "teams" ? { text } :
    format === "generic" ? { title, body, link } :
    { text }; // slack-compatible default
  await fetch(expandEnv(url), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload), signal: AbortSignal.timeout(5000) }).catch(() => {});
}

async function ntfy(server: string, topic: string, title: string, body: string, urgent?: boolean, link?: string) {
  await fetch(`${expandEnv(server)}/${expandEnv(topic)}`, {
    method: "POST", body,
    headers: { Title: title, Priority: urgent ? "high" : "default", ...(link ? { Click: link } : {}) },
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
}

/** label: workspace name, prefixed to titles when one server watches several workspaces. */
export function startNotifier(ctx: Ctx, label?: string) {
  const n = ctx.config.notifications;
  const link = `http://localhost:${ctx.config.server.port}`;
  const mine = brainPath(ctx);
  return onEvent(({ type, data, src }) => {
    if (src && src !== mine) return; // another workspace's event: its own notifier handles it
    const fmt = NOTIFY_EVENTS[type];
    if (!fmt) return;
    const f = fmt(data), urgent = f.urgent, body = f.body, title = label ? `[${label}] ${f.title}` : f.title;
    const want = (events?: string[]) => !events?.length || events.includes(type);
    if (n.desktop && want(n.desktopEvents)) desktop(title, body);
    for (const w of n.webhooks ?? []) if (want(w.events)) webhook(w.url, w.format, title, body, link);
    if (n.ntfy?.topic && want(n.ntfy.events)) ntfy(n.ntfy.server ?? "https://ntfy.sh", n.ntfy.topic, title, body, urgent, link);
  });
}

export async function testNotify(ctx: Ctx) {
  const n = ctx.config.notifications;
  if (n.desktop) desktop("Test", "Meelin notifications work.");
  for (const w of n.webhooks ?? []) await webhook(w.url, w.format, "Test", "Meelin notifications work.");
  if (n.ntfy?.topic) await ntfy(n.ntfy.server ?? "https://ntfy.sh", n.ntfy.topic, "Test", "Meelin notifications work.");
}
