/**
 * Where a memory belongs. A note about code is only as good as the code it talks about, and a branch switch can take that
 * away. So each note keeps the branch, the commit, and the files and names it mentions, and every recall compares them
 * with the files that are there now. A branch name alone would be the wrong key: after a merge the note is right there too.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export interface Place { branch?: string; commit?: string; /** Files that were there when it was written, with the names it mentions in them. */ files: Record<string, string[]> }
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
    if (code !== null) out.files[f] = wanted.filter((n) => has(code, n));
  }
  return out;
}

/** Compares notes with one checkout. Files are read once, so make a new one for every recall. */
export function checkout(root: string) {
  const seen = new Map<string, string | null>();
  const code = (f: string) => { if (!seen.has(f)) seen.set(f, read(root, f)); return seen.get(f)!; };
  /** What the note mentions and this checkout does not have. `stale`: that is half of it or more. */
  return (files: string[], place?: Place | null): { gone: string[]; stale: boolean } => {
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
}
