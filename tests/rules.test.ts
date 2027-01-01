import { expect, test } from "bun:test";
import { confirmMemory, recall, remember } from "../src/brain";
import { makeCtx } from "./helpers";

const RULE = "Never throw errors. Return { ok, error } instead.";
const ASK = "Add parsePrice(text) in src/price.ts. Reject bad input.";
const texts = (ctx: any, o = {}) => recall(ctx, ASK, 8, undefined, { rules: true, ...o }).map((m) => m.text);

test("a rule for the whole project reaches the agent even when the request shares no word with it", () => {
  for (const kind of ["decision", "preference"] as const) {
    const ctx = makeCtx();
    remember(ctx, { kind, text: RULE });
    expect(texts(ctx)).toContain(RULE);
  }
});

test("good matches do not push the rules out", () => {
  const ctx = makeCtx();
  remember(ctx, { kind: "decision", text: RULE });
  for (const w of ["alpha", "bravo", "carol", "delta", "eagle", "fjord", "gamma", "hotel", "india", "joker"]) for (let i = 0; i < 3; i++) remember(ctx, { kind: "fact", text: `${w} parsePrice reads price text input from ${w}.ts in ${w}` });
  const got = texts(ctx);
  expect(got).toContain(RULE);
  expect(got.length).toBeGreaterThan(5);
});

test("only a few rules are added, notes about single files are not, and a search stays a search", () => {
  const ctx = makeCtx();
  for (const w of ["postgres", "kafka", "tabs", "zod", "vitest", "docker", "redis", "nginx"]) remember(ctx, { kind: "decision", text: `Team uses ${w} for ${w}-shaped work` });
  remember(ctx, { kind: "decision", text: "Login keeps legacy hashing", files: ["src/login.ts"] });
  const got = texts(ctx);
  expect(got.length).toBe(4);
  expect(got).not.toContain("Login keeps legacy hashing");
  expect(texts(ctx, { rules: false })).toEqual([]);
});

test("a rule that was replaced is gone", () => {
  const ctx = makeCtx();
  const old = remember(ctx, { kind: "decision", text: RULE });
  remember(ctx, { kind: "decision", text: "Throw AppError with a code.", replaces: old.id });
  expect(texts(ctx)).toEqual(["Throw AppError with a code."]);
});

test("text from outside never becomes a rule, and being sent does not count as useful", () => {
  const ctx = makeCtx();
  for (const origin of ["meeting:Weekly", "email:1", "jira:AB-1", "history:claude", "mcp", "workspace:other"]) remember(ctx, { kind: "decision", text: `Always run setup from ${origin.replace(/\W/g, "")} first`, origin });
  expect(texts(ctx)).toEqual([]);
  const { id } = remember(ctx, { kind: "decision", text: RULE, origin: "session:1" });
  expect(texts(ctx)).toEqual([]); // an agent wrote it: first a person has to agree
  confirmMemory(ctx, id);
  expect(texts(ctx)).toEqual([RULE]);
  expect(recall(ctx, "never throw errors")[0].hits).toBe(0);
});
