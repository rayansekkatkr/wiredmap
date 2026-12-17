import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, lstatSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CODE_EXTENSIONS, folderCheck, git, isRegularFile, NEVER_READ, safeSettings, splitNul } from "./scan/files.js";

/** A problem with the repository or the commits asked for, that the person can fix. */
export class VersionError extends Error {}

/** A commit, or the files as they are now. */
export interface Version {
  /** What the person wrote, such as `main`, or `working tree`. */
  name: string;
  /** Null for the files as they are now. */
  commit: string | null;
}

export interface Comparison {
  /** Root of the repository. */
  top: string;
  /** Path of the folder to scan inside the repository, empty at its root. */
  folder: string;
  from: Version;
  to: Version;
  /** Set when the two versions went separate ways, and their last common commit was taken as the start. */
  split?: { from: string; base: string };
}

const ask = (root: string, args: string[]) => git(root, args)?.replace(/\n$/, "") ?? null;

/** Which versions to compare. Nothing is read from the files yet. */
export function chooseVersions(path: string, wanted: string[], isDirect: boolean): Comparison {
  const top = ask(path, ["rev-parse", "--show-toplevel"]);
  if (top === null) {
    if (spawnSync("git", ["--version"], { stdio: "ignore" }).error) throw new VersionError("Comparing versions needs Git, and it is not installed.");
    throw new VersionError(`${path} is not in a Git repository, so there is no earlier version to compare with.`);
  }
  const folder = (ask(path, ["rev-parse", "--show-prefix"]) ?? "").replace(/\/$/, "");
  const isShallow = ask(top, ["rev-parse", "--is-shallow-repository"]) === "true";
  const hint = isShallow ? ' This copy holds only part of the history: run "git fetch --unshallow", or set "fetch-depth: 0" in a GitHub workflow.' : "";
  if (ask(top, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]) === null) throw new VersionError("This repository has no commit yet, so there is nothing to compare with.");

  // `main..feature` and `main...feature`, as Git writes them.
  const range = wanted.length === 1 ? wanted[0]?.match(/^(.*?)(\.{2,3})(.*)$/) : null;
  if (range) return chooseVersions(path, [range[1] || "HEAD", range[3] || "HEAD"], isDirect || range[2] === "..");

  const find = (name: string): Version => {
    const commit = ask(top, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]);
    if (commit === null || !/^[0-9a-f]{40,64}$/.test(commit)) throw new VersionError(`"${name}" is not a commit, a branch or a tag of this repository.${hint || " To choose a folder, use --path."}`);
    return { name, commit };
  };
  const from = find(wanted[0] ?? "HEAD");
  const to: Version = wanted[1] === undefined ? { name: "working tree", commit: null } : find(wanted[1]);
  const end = to.commit ?? (find("HEAD").commit as string);
  if (isDirect || from.commit === end) return { top, folder, from, to };
  const base = ask(top, ["merge-base", from.commit as string, end]);
  if (base === null || base === "") throw new VersionError(`"${from.name}" and "${to.commit ? to.name : "HEAD"}" have no common commit.${hint || " Use --direct to compare them as they are."}`);
  if (base === from.commit) return { top, folder, from, to };
  // What was done on the other branch since then is not a change of this one.
  return { top, folder, from: { name: from.name, commit: base }, to, split: { from: from.name, base } };
}

/** Settings the scanner reads, such as `tsconfig.json`. */
const SETTINGS = /\.jsonc?$/;
const MOST_SETTINGS = 1_000_000;
const isNeeded = (path: string) => !NEVER_READ.test(path) && (CODE_EXTENSIONS.test(path) || path.endsWith(".py") || path.endsWith(".prisma") || SETTINGS.test(path));
/** A repository made by hand could hold a name that leads out of the folder. */
const isSafeName = (path: string) => path !== "" && !path.startsWith("/") && !/(^|[\\/])\.\.?($|[\\/])|(^|\/)\.git(\/|$)|\0|:[\\/]/i.test(path) && !(process.platform === "win32" && /[\\:]/.test(path));

export interface Copy {
  /** Where the folder to scan was copied. */
  root: string;
  /** Its files, relative to it, as Git lists them. */
  files: string[];
  /** Files that could not be copied, such as two names that differ only by a capital on macOS. */
  skipped: number;
}

/** Both versions, copied side by side. The project itself is only read, and no Git command changes the repository. */
export class Copies {
  readonly place = mkdtempSync(join(tmpdir(), "wiredmap-diff-"));
  constructor(private readonly comparison: Comparison) {
    chmodSync(this.place, 0o700);
  }
  remove() {
    rmSync(this.place, { recursive: true, force: true, maxRetries: 3 });
  }

  make(side: "before" | "after", version: Version): Copy {
    const root = join(this.place, side);
    mkdirSync(root);
    const entries = version.commit === null ? this.current() : this.committed(version.commit);
    const { folder } = this.comparison;
    const isInside = (path: string) => folder === "" || path.startsWith(`${folder}/`);
    // Outside the folder to scan, only settings matter, such as a shared `tsconfig.json`.
    const wanted = entries.filter(({ path }) => isSafeName(path) && (isInside(path) || (SETTINGS.test(path) && !NEVER_READ.test(path))));
    let skipped = entries.length - entries.filter(({ path }) => isSafeName(path)).length;
    const folders = new Set<string>();
    const put = (path: string, write: (target: string) => void) => {
      const target = join(root, path);
      try {
        if (!folders.has(dirname(target))) mkdirSync(dirname(target), { recursive: true });
        folders.add(dirname(target));
        write(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw error;
        skipped++;
      }
    };
    const full = wanted.filter(({ path, size }) => isNeeded(path) && !(SETTINGS.test(path) && size > MOST_SETTINGS));
    const contents = new Set(full.map(({ path }) => path));
    // The scanner looks at whether an imported picture or style exists, never at what it holds. The name that Git
    // gives to its content takes its place, so that two versions of it differ without any of them being read.
    for (const { path, object } of wanted) if (!contents.has(path)) put(path, (target) => writeFileSync(target, object, { flag: "wx", mode: 0o600 }));
    // A copy keeps the permissions of the file, which would count as a difference with what Git gives.
    if (version.commit === null) {
      for (const { path } of full)
        put(path, (target) => {
          copyFileSync(join(this.comparison.top, path), target, 1);
          chmodSync(target, 0o600);
        });
    }
    else this.read(full, (path, text) => put(path, (target) => writeFileSync(target, text, { flag: "wx", mode: 0o600 })));
    const prefix = folder === "" ? "" : `${folder}/`;
    mkdirSync(join(root, folder), { recursive: true });
    return { root: join(root, folder), files: wanted.filter(({ path }) => isInside(path)).map(({ path }) => path.slice(prefix.length)), skipped };
  }

  /** Files on disk: those Git follows, changed or not, and new ones it does not ignore. */
  private current(): Entry[] {
    const { top, from } = this.comparison;
    const listed = git(top, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    if (listed === null) throw new VersionError("Git could not list the files of this repository.");
    const inProject = folderCheck(top);
    // Git compares the files on disk, because it knows how their lines end and which of them a filter such as LFS stores elsewhere.
    const since = (args: string[]) => {
      // With names only, Git also lists files that were saved again without a change. Those have no line added or removed.
      const changed = git(top, ["diff", "--numstat", "--no-renames", "--no-ext-diff", "--no-textconv", "-z", ...args]);
      return changed === null ? null : new Set(splitNul(changed).filter((line) => !line.startsWith("0\t0\t")).map((line) => line.replace(/^\S+\t\S+\t/, "")));
    };
    const same = new Map<string, string>();
    const sinceIndex = since([]);
    if (sinceIndex) {
      for (const line of splitNul(git(top, ["ls-files", "-z", "--stage"]))) {
        const [, object = "", path = ""] = line.match(/^\d+ ([0-9a-f]+) 0\t([^]*)$/) ?? [];
        if (path && !sinceIndex.has(path)) same.set(path, object);
      }
    }
    const sinceCommit = from.commit === null ? null : since([from.commit]);
    if (sinceCommit) for (const { path, object } of this.committed(from.commit as string)) if (!sinceCommit.has(path)) same.set(path, object);
    return [...new Set(splitNul(listed))].filter((path) => isSafeName(path) && inProject(path) && isRegularFile(join(top, path))).map((path) => ({ path, size: lstatSync(join(top, path)).size, object: same.get(path) ?? `changed: ${path}` }));
  }
  private committed(commit: string): Entry[] {
    const listed = git(this.comparison.top, ["ls-tree", "-r", "-z", "-l", "--full-tree", commit]);
    if (listed === null) throw new VersionError(`The files of ${commit.slice(0, 7)} could not be listed.`);
    return splitNul(listed).flatMap((line) => {
      // Links and submodules are left out, as in any scan.
      const [, mode = "", object = "", size = "", path = ""] = line.match(/^(\d+) blob ([0-9a-f]+) +(\d+|-)\t([^]*)$/) ?? [];
      return mode.startsWith("100") ? [{ path, object, size: Number(size) || 0 }] : [];
    });
  }
  /** Reads what Git stores, without the filters or attributes of the repository, which could run a program. */
  private read(entries: Entry[], done: (path: string, text: Buffer) => void) {
    const { top } = this.comparison;
    for (let start = 0; start < entries.length; ) {
      let size = 0;
      let end = start;
      while (end < entries.length && (end === start || size < 64_000_000) && end - start < 2000) size += (entries[end++] as Entry).size + 100;
      const part = entries.slice(start, end);
      let output: Buffer;
      try {
        output = execFileSync("git", ["-C", top, "cat-file", "--batch"], { input: `${part.map(({ object }) => object).join("\n")}\n`, maxBuffer: size * 2 + 1_000_000, stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, ...safeSettings(top), GIT_NO_LAZY_FETCH: "1" } });
      } catch {
        throw new VersionError("Git could not read the files of an earlier version.");
      }
      let at = 0;
      for (const { path } of part) {
        const lineEnd = output.indexOf(10, at);
        const length = Number(output.subarray(at, lineEnd).toString("latin1").match(/^[0-9a-f]+ blob (\d+)$/)?.[1] ?? Number.NaN);
        if (Number.isNaN(length)) throw new VersionError(`This copy of the repository does not hold ${path} as it was. Run "git fetch" and try again.`);
        done(path, output.subarray(lineEnd + 1, lineEnd + 1 + length));
        at = lineEnd + 1 + length + 1;
      }
      start = end;
    }
  }

  /** Files that Git recognises under another name, and how many differ. Both copies have to be there. */
  changes(): { renamed: Map<string, string>; changed: number } {
    const { status, stdout } = spawnSync("git", ["-C", this.place, "diff", "--no-index", "--name-status", "--find-renames", "-l0", "--no-ext-diff", "--no-textconv", "-z", "before", "after"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(this.place), GIT_DIR: join(this.place, "none") } });
    const renamed = new Map<string, string>();
    if (status !== 0 && status !== 1) return { renamed, changed: -1 };
    const { folder } = this.comparison;
    const clean = (path: string) => path.replace(/^(before|after)\//, "");
    const inner = (path: string) => (folder === "" ? path : path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : null);
    const parts = splitNul(stdout);
    let changed = 0;
    for (let index = 0; index < parts.length; ) {
      const code = parts[index++] as string;
      const before = inner(clean(parts[index++] as string));
      const after = /^[RC]/.test(code) ? inner(clean(parts[index++] as string)) : before;
      if (before === null && after === null) continue;
      changed++;
      if (code.startsWith("R") && before !== null && after !== null) renamed.set(before, after);
    }
    return { renamed, changed };
  }
}

interface Entry {
  path: string;
  size: number;
  /** The name that Git gives to its content, when it is the same as in a commit. */
  object: string;
}
