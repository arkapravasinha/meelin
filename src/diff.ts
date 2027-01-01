/** What differs between two texts: by word for notes, by line for the code of tools. Needs no git and no files. */

/** [kept | removed | added, piece] in reading order. */
export type Piece = [" " | "-" | "+", string];
export function pieces(a: string[], b: string[]): Piece[] {
  let s = 0, e = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const x = a.slice(s, a.length - e), y = b.slice(s, b.length - e), w = y.length + 1, out: Piece[] = a.slice(0, s).map((t) => [" ", t]);
  if (x.length * y.length > 4e6) out.push(...x.map((t): Piece => ["-", t]), ...y.map((t): Piece => ["+", t])); // too big to compare piece by piece
  else {
    const common = new Uint32Array((x.length + 1) * w); // longest common part of what is left from here
    for (let i = x.length - 1; i >= 0; i--) for (let j = y.length - 1; j >= 0; j--) common[i * w + j] = x[i] === y[j] ? common[(i + 1) * w + j + 1] + 1 : Math.max(common[(i + 1) * w + j], common[i * w + j + 1]);
    for (let i = 0, j = 0; i < x.length || j < y.length;) {
      if (i < x.length && j < y.length && x[i] === y[j]) { out.push([" ", x[i++]]); j++; }
      else if (j >= y.length || (i < x.length && common[(i + 1) * w + j] >= common[i * w + j + 1])) out.push(["-", x[i++]]);
      else out.push(["+", y[j++]]);
    }
  }
  return [...out, ...a.slice(a.length - e).map((t): Piece => [" ", t])];
}

export interface WordDiff { old: Piece[]; now: Piece[]; /** Share of words both have, 0 to 1. Below a half, colors only confuse. */ alike: number }
export function wordDiff(a: string, b: string): WordDiff {
  const words = (s: string) => s.replace(/\s+/g, " ").trim().split(/(?<=\s)|(?=\s)|(?<=[^\w\s])|(?=[^\w\s])/).filter(Boolean), x = words(a), y = words(b), all = pieces(x, y);
  const merge = (skip: string) => all.filter(([k]) => k !== skip).reduce<Piece[]>((out, [k, t]) => { const last = out.at(-1); if (last?.[0] === k) last[1] += t; else out.push([k, t]); return out; }, []);
  const real = (t: string) => t.trim().length > 0, kept = all.filter(([k, t]) => k === " " && real(t)).length;
  return { old: merge("+"), now: merge("-"), alike: kept / Math.max(1, Math.max(x.filter(real).length, y.filter(real).length)) };
}

/** A patch for one file in git's format, with three lines around each change. Empty when nothing differs. */
export function linePatch(path: string, a: string, b: string): string {
  const lines = (s: string) => (s ? s.replaceAll("\r\n", "\n").replace(/\n$/, "").split("\n") : []), all = pieces(lines(a), lines(b)), AROUND = 3;
  const hit = all.flatMap(([k], i) => (k === " " ? [] : [i]));
  if (!hit.length) return "";
  const parts: [number, number][] = [];
  for (const i of hit) { const last = parts.at(-1), from = Math.max(0, i - AROUND), to = Math.min(all.length, i + AROUND + 1); if (last && from <= last[1]) last[1] = to; else parts.push([from, to]); }
  let at = 0, old = 1, now = 1;
  const skip = (to: number) => { for (; at < to; at++) { if (all[at][0] !== "+") old++; if (all[at][0] !== "-") now++; } };
  return `diff --git a/${path} b/${path}\n${parts.map(([from, to]) => {
    skip(from);
    const part = all.slice(from, to), n = (x: string) => part.filter(([k]) => k !== x).length, head = `@@ -${old},${n("+")} +${now},${n("-")} @@`;
    skip(to);
    return `${head}\n${part.map(([k, t]) => k + t).join("\n")}`;
  }).join("\n")}\n`;
}

type Paint = Record<"d" | "g" | "r", (s: string) => string>;
/** Old and new below each other. Only the words that differ are colored. */
export function showWords(a: string, b: string, c: Paint, pad = "  "): string {
  const d = wordDiff(a, b), draw = (p: Piece[], color: (s: string) => string) => (d.alike < 0.4 ? color(p.map(([, t]) => t).join("")) : p.map(([k, t]) => (k === " " ? t : color(t))).join(""));
  return `${pad}${c.r("-")} ${draw(d.old, c.r)}\n${pad}${c.g("+")} ${draw(d.now, c.g)}`;
}
