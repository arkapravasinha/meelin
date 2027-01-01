/**
 * Where a memory belongs. A note about code is only as good as the code it talks about, and a branch switch can take that
 * away. So each note keeps the branch, the commit, and the files and names it mentions, and every recall compares them
 * with the files that are there now. A branch name alone would be the wrong key: after a merge the note is right there too.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { terms } from "./search";

export interface Place { branch?: string; commit?: string; /** Files that were there when it was written, with the names it mentions in them. */ files: Record<string, string[]>; /** Fingerprints of the code it is about, as it was then: by file, or by "name in file". */ sums?: Record<string, string> }
export interface Head { branch: string; commit: string }

/** Output of a git command that only reads, or null when it fails. */
export const git = (cwd: string, ...args: string[]) => { try { const r = Bun.spawnSync(["git", ...args], { cwd, stdin: "ignore", stderr: "ignore" }); return r.exitCode === 0 ? r.stdout.toString() : null; } catch { return null; } };
/** Null outside git and before the first commit. The branch is empty when none is checked out. */
export function headOf(cwd: string): Head | null {
  const commit = git(cwd, "rev-parse", "--short", "HEAD")?.trim(); // two calls: in one, the option for the name counts for both
  return commit ? { branch: git(cwd, "symbolic-ref", "--short", "-q", "HEAD")?.trim() ?? "", commit } : null;
}

const inside = (f: string) => !!f && !isAbsolute(f) && !/^[a-z]:/i.test(f) && !f.split(/[\\/]/).includes("..");
const read = (root: string, f: string): string | null => { try { const p = join(root, f); return statSync(p).size < 1_000_000 ? readFileSync(p, "utf8") : ""; } catch { return null; } };
const has = (code: string, name: string) => new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`).test(code);
/** Names of code in a sentence: `quoted`, called(), camelCase, snake_case. */
const names = (text: string) => [...new Set([...text.matchAll(/`([A-Za-z_$][\w$]{2,})(?:\(\))?`|(?<![\w$.\/])([A-Za-z_$][\w$]{2,})\(|(?<![\w$.\/-])([a-z]+[A-Z][\w$]*|[a-z]+_[a-z_\d]+)(?![\w$.\/-])/g)].map((m) => m[1] ?? m[2] ?? m[3]))].slice(0, 12);
/** With a folder, or a bare name with an ending. Only those that exist are kept, so "e.g." does no harm. */
const paths = (text: string) => [...text.matchAll(/(?<![\w@.\/:-])((?:[\w@.-]+\/)+[\w@.-]*\w|[\w@.-]*\w\.[a-z]\w{0,9}(?![\w\/]))/gi)].map((m) => m[1]);

const fingerprint = (lines: string[]) => Bun.hash(lines.map((l) => l.trim()).filter(Boolean).join("\n")).toString(36);
/** The code of a name: from where it is defined to the end of its block, or else every line that mentions it. */
function blockOf(lines: string[], name: string): string[] {
  const depth = (l: string) => l.length - l.trimStart().length, n = name.replaceAll("$", "\\$");
  const at = lines.findIndex((l) => new RegExp(`(?:\\b(?:function|class|const|let|var|def|fn|func|fun|type|interface|struct|enum|trait|module|sub|proc)\\s+(?:\\([^)]*\\)\\s*)?\\*?${n}(?![\\w$]))|^\\s*(?:(?:public|private|protected|static|async|final|override|export)\\s+)*${n}\\s*(?:\\([^)]*\\)[^;]*\\{|[:=]\\s*(?:async\\s*)?(?:\\(|function))`).test(l));
  if (at < 0) return lines.filter((l) => has(l, name));
  const out = [lines[at]];
  for (let i = at + 1; i < lines.length && i < at + 300; i++) {
    const l = lines[i];
    if (l.trim() && depth(l) <= depth(lines[at]) && !/^\s*[)\]}{]/.test(l)) break;
    out.push(l);
    if (/^\s*\}/.test(l) && depth(l) <= depth(lines[at])) break;
  }
  return out;
}
/**
 * Fingerprints of the part of a file that a note is about, so that an edit somewhere else in the file does not count: the
 * names it mentions, or the lines that share words with it, or the whole file when neither is there.
 */
function sumsOf(f: string, code: string, marks: string[], text: string): Record<string, string> {
  if (!code) return {}; // empty, or too big to read
  const lines = code.replaceAll("\r", "").split("\n");
  if (marks.length) return Object.fromEntries(marks.map((n) => [`${n} in ${f}`, fingerprint(blockOf(lines, n))]));
  const about = terms(text).filter((w) => w.length > 2 && !f.toLowerCase().includes(w)), numbers = about.filter((w) => /^\d+$/.test(w));
  const close = lines.filter((l) => { const t = new Set(terms(l)); return numbers.some((n) => t.has(n)) || about.filter((w) => t.has(w)).length >= 2; });
  return { [f]: fingerprint(close.length ? close : lines) };
}

/** What a new note refers to. `then` is the state it is about, when that is not what is checked out now. */
export function placeOf(root: string, text: string, files: string[], then?: Partial<Head>): Place {
  const now = headOf(root), at = then?.commit ? then : now, elsewhere = !!then?.commit && (then.branch || then.commit) !== (now?.branch || now?.commit);
  const get = (f: string) => {
    if (!elsewhere) return read(root, f);
    for (const ref of [then!.branch, then!.commit]) if (ref && !ref.startsWith("-")) { const s = git(root, "cat-file", "blob", `${ref}:${f.replaceAll("\\", "/")}`); if (s !== null) return s; }
    return null;
  };
  const wanted = names(text), out: Place = { ...(at?.branch ? { branch: at.branch } : {}), ...(at?.commit ? { commit: at.commit } : {}), files: {} };
  for (const f of [...new Set([...files, ...paths(text)])].filter(inside).slice(0, 12)) {
    const code = get(f);
    if (code === null) continue;
    out.files[f] = wanted.filter((n) => has(code, n));
    Object.assign((out.sums ??= {}), sumsOf(f, code, out.files[f], text));
  }
  return out;
}

/** Compares notes with one checkout. Files are read once, so make a new one for every recall. */
export function checkout(root: string) {
  const seen = new Map<string, string | null>();
  const code = (f: string) => { if (!seen.has(f)) seen.set(f, read(root, f)); return seen.get(f)!; };
  /** What the note mentions and this checkout does not have. `stale`: that is half of it or more. */
  const compare = (files: string[], place?: Place | null): { gone: string[]; stale: boolean } => {
    const gone: string[] = [];
    let all = 0;
    for (const f of new Set([...files, ...Object.keys(place?.files ?? {})].filter(inside))) {
      all++;
      if (!existsSync(join(root, f))) { gone.push(f); continue; }
      const marks = place?.files[f] ?? [];
      all += marks.length;
      for (const n of marks) if (!has(code(f) ?? "", n)) gone.push(`${n} in ${f}`);
    }
    return { gone, stale: gone.length > 0 && gone.length * 2 >= all };
  };
  /** What is still there, but reads differently from when the note was written. Nothing for notes from before this was kept. */
  const changed = (text: string, place?: Place | null): string[] => Object.entries(place?.files ?? {}).flatMap(([f, marks]) => {
    if (!place?.sums || !inside(f)) return [];
    const now = code(f);
    if (!now) return [];
    const sums = sumsOf(f, now, marks.filter((n) => has(now, n)), text);
    return Object.keys(sums).filter((k) => place.sums![k] && place.sums![k] !== sums[k]);
  });
  return Object.assign(compare, { changed });
}
