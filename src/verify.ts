/**
 * Verification gate: after an agent changes files, the HARNESS (not the model) runs the project's checks before
 * the run may finish. Failures go back to the agent as a tool-like observation. Models routinely claim
 * "tests pass" without running them; this makes that claim impossible to get away with.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Ctx } from "./config";
import { runShell } from "./tools";
import { failureKey } from "./trace";

export function detectVerifyCommand(ctx: Ctx, cwd: string, written: Iterable<string> = []): string | null {
  const v = ctx.config.agent.verify ?? "auto";
  if (v === "off") return null;
  if (v !== "auto") return v;
  const has = (f: string) => existsSync(join(cwd, f));
  if (has("package.json")) {
    try {
      const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
      const t = pkg.scripts?.test;
      if (t && !/no test specified/.test(t)) return has("bun.lock") || has("bun.lockb") ? "bun run test" : has("pnpm-lock.yaml") ? "pnpm test" : has("yarn.lock") ? "yarn test" : "npm test --silent";
    } catch {}
  }
  if (has("go.mod")) return "go test ./...";
  if (has("Cargo.toml")) return "cargo test -q";
  if (has("pytest.ini") || has("pyproject.toml") && /pytest/.test(readFileSync(join(cwd, "pyproject.toml"), "utf8"))) return "python -m pytest -q";
  const isTest = (f: string) => /(\.|_)(test|spec)\.(ts|tsx|js|jsx|mjs)$/.test(f);
  if ([...written].some(isTest)) return "bun test";
  for (const f of new Bun.Glob("**/*.{test,spec}.{ts,tsx,js,mjs}").scanSync({ cwd, onlyFiles: true })) { if (!f.includes("node_modules")) return "bun test"; }
  return null;
}

export async function runVerify(cmd: string, cwd: string, signal?: AbortSignal, sandbox?: Ctx) {
  const t0 = Date.now();
  const r = await runShell(cmd, cwd, 180_000, { CI: "1", NO_COLOR: "1" }, signal, sandbox);
  const out = (r.out + "\n" + r.err).replace(/\x1b\[[0-9;]*m/g, "").trim();
  return { ok: r.code === 0, code: r.code, key: `exit ${r.code} ${failureKey(out)}`, silent: !out, ms: Date.now() - t0, tail: out.length > 3500 ? "…" + out.slice(-3500) : out };
}
