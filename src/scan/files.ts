import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, posix, relative, sep } from "node:path";
import ignore, { type Ignore } from "ignore";

export const CODE_EXTENSIONS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const ALWAYS_IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "out", "coverage", ".turbo", ".vercel", "venv", ".venv", "__pycache__", "site-packages", ".tox", ".mypy_cache", ".yarn", ".pnpm-store", "bower_components", "__generated__"]);
/** Above this many files of a language, its tests are left out to save time and memory. */
const LARGE_PROJECT = 3000;
/** Secrets and generated output never reach the parser, even when committed by mistake. */
export const NEVER_READ = /(^|\/)\.env(\.|$)|\.(pem|key|p12|pfx)$|(^|\/)(id_rsa|id_ed25519)$/;

export interface ScanOptions {
  /** The files to consider, relative to the folder, instead of asking Git. */
  files?: string[];
  /** Whether a project counts as large. Comparing two versions needs the same answer for both. */
  isLarge?: { code: boolean; python: boolean };
}

export interface DiscoveredFiles {
  /** JavaScript and TypeScript. */
  code: string[];
  python: string[];
  prismaSchemas: string[];
  /** Every `package.json`, to tell the project's own packages from the ones it installs. */
  manifests: string[];
  /** Interface files in a format that is not read, such as `.vue`. They may use code that then looks unused. */
  unreadInterfaces: number;
  isLarge: { code: boolean; python: boolean };
  /** Tests left out because the project is large. No route goes through them. */
  skippedTests: number;
  /** Size of the JavaScript and TypeScript to read, in bytes. */
  codeBytes: number;
  ignoredCount: number;
}

/** Reads a text file without the mark some Windows editors put at the start, which JSON does not allow. */
export const readText = (path: string) => readFileSync(path, "utf8").replace(/^\uFEFF/, "");

/**
 * Settings that a repository's own configuration could use to start a program: Git would run a monitor or a content
 * filter just to list changed files. They are emptied, so that scanning a project never runs anything it contains.
 */
const overrides = new Map<string, Record<string, string>>();
export function safeSettings(root: string): Record<string, string> {
  const known = overrides.get(root);
  if (known) return known;
  const settings: [string, string][] = [["core.fsmonitor", "false"], ["diff.autoRefreshIndex", "false"]];
  const asEnvironment = () => ({
    // Without this, reading the state of a project can rewrite its index.
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
  });
  overrides.set(root, asEnvironment());
  // The person's own filters, such as Git LFS, are set outside the repository and stay as they are.
  const listed = splitNul(git(root, ["config", "--show-scope", "--name-only", "-z", "--get-regexp", "^filter\\."]));
  const names = new Set<string>();
  for (let index = 0; index + 1 < listed.length; index += 2) {
    const name = listed[index + 1]?.match(/^filter\.(.+)\.[^.]+$/)?.[1];
    if (name && /^(local|worktree)$/.test(listed[index] as string)) names.add(name);
  }
  for (const name of names) settings.push([`filter.${name}.clean`, ""], [`filter.${name}.smudge`, ""], [`filter.${name}.process`, ""], [`filter.${name}.required`, "false"]);
  const complete = asEnvironment();
  overrides.set(root, complete);
  return complete;
}

/** Argument array and no shell: a repository path can never become a command. */
export function git(root: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", root, "-c", "core.fsmonitor=false", ...args], { maxBuffer: 256 * 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, ...safeSettings(root) } });
  } catch {
    return null;
  }
}

export const splitNul = (output: string | null) => (output ?? "").split("\0").filter(Boolean);

/** Tracked files plus new ones Git does not ignore: an agent's latest work is often not committed yet. */
function gitFiles(root: string): string[] | null {
  const files = splitNul(git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]));
  // Empty when this is not a repository, or when a parent repository ignores the folder.
  return files.length > 0 ? [...new Set(files)] : null;
}

/** Files whose content differs from the last commit, so a link to that commit could show other code. */
function changedFiles(root: string): string[] {
  return [
    ...splitNul(git(root, ["diff", "--name-only", "--no-ext-diff", "--relative", "-z", "HEAD"])),
    ...splitNul(git(root, ["ls-files", "-z", "--others", "--exclude-standard"])),
  ].sort();
}

/** Bundles and minified libraries kept in the repository are not the project's own code. */
function isBundled(root: string, path: string): boolean {
  if (/(\.min\.[cm]?js|\.bundle\.js|(^|\/)\.pnp\.c?js)$/.test(path)) return true;
  const size = lstatSync(join(root, path)).size;
  if (size < 30_000) return false;
  if (size > 2_000_000) return true;
  const text = readFileSync(join(root, path), "utf8");
  return text.length / (text.split("\n").length || 1) > 300;
}

/** False for a file deleted but still tracked, and for a symbolic link, which could point outside the project. */
export function isRegularFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/** Tells the folders that are really in the project from the ones reached through a link, which could lead outside. */
export function folderCheck(root: string): (path: string) => boolean {
  const start = realpathSync(root);
  const known = new Map<string, boolean>([[".", true]]);
  const check = (folder: string): boolean => {
    const found = known.get(folder);
    if (found !== undefined) return found;
    const result = check(posix.dirname(folder)) && (lstatSync(join(start, folder), { throwIfNoEntry: false })?.isDirectory() ?? false);
    known.set(folder, result);
    return result;
  };
  return (path) => check(posix.dirname(path));
}

/** Lists a folder that is not in Git, leaving out what its `.gitignore` files name, at every depth. */
function walk(root: string): string[] {
  const found: string[] = [];
  const rules: { base: string; matcher: Ignore }[] = [];
  const isIgnored = (path: string) => {
    let ignored = false;
    // A deeper file has the last word, as in Git.
    for (const { base, matcher } of rules) {
      if (!path.startsWith(base)) continue;
      const result = matcher.test(path.slice(base.length));
      if (result.ignored) ignored = true;
      else if (result.unignored) ignored = false;
    }
    return ignored;
  };
  const visit = (dir: string) => {
    const base = relative(root, dir).split(sep).join("/");
    const gitignore = join(dir, ".gitignore");
    const hasRules = isRegularFile(gitignore);
    if (hasRules) rules.push({ base: base ? `${base}/` : "", matcher: ignore().add(readText(gitignore)) });
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue; // A link could point outside the project.
      const absolute = join(dir, entry.name);
      const rel = relative(root, absolute).split(sep).join("/");
      if (entry.isDirectory()) {
        if (ALWAYS_IGNORED_DIRS.has(entry.name) || isIgnored(`${rel}/`)) continue;
        visit(absolute);
      } else if (entry.isFile() && !isIgnored(rel)) {
        found.push(rel);
      }
    }
    if (hasRules) rules.pop();
  };
  visit(root);
  return found;
}

const isTestName = (path: string) => /\.(test|spec|stories|cy)\.[cm]?[jt]sx?$|(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/.test(path);
const stem = (path: string) => path.replace(/\.[^./]+$/, "").replace(/\/(index|__init__)$/, "");

/**
 * A folder called `test` can hold the code of a feature, such as exams or A/B tests. What the rest of the project
 * imports from one is kept, and so is what that code imports in turn.
 */
function importedByApp(root: string, kept: string[], left: string[]): Set<string> {
  const byEnding = new Map<string, string[]>();
  for (const path of left) {
    if (isTestName(path)) continue;
    const pieces = stem(path).split("/");
    for (let start = 0; start < pieces.length; start++) {
      const ending = pieces.slice(start).join("/");
      (byEnding.get(ending) ?? byEnding.set(ending, []).get(ending))?.push(path);
    }
  }
  const found = new Set<string>();
  if (byEnding.size === 0) return found;
  const queue = [...kept];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    const text = readFileSync(join(root, path), "utf8");
    const folder = posix.dirname(path);
    const targets: string[] = [];
    if (path.endsWith(".py")) {
      for (const [, dots = "", module = "", names = ""] of text.matchAll(/^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+\(?([\w \t,\n]*)/gm)) {
        const start = dots ? posix.join(folder, ...dots.slice(1).split("").map(() => "..")) : "";
        const base = posix.join(start, module.replaceAll(".", "/"));
        targets.push(base, ...names.split(",").map((name) => posix.join(base, (name.trim().split(/\s/)[0] ?? "") || ".")));
      }
      for (const [, module = ""] of text.matchAll(/^[ \t]*import[ \t]+([\w.]+)/gm)) targets.push(module.replaceAll(".", "/"));
    } else {
      for (const [, name = ""] of text.matchAll(/(?:\bfrom|\bimport|\brequire|\bimport\s*\(|\brequire\s*\()\s*\(?\s*["'`]([^"'`\n]+)["'`]/g)) targets.push(name.startsWith(".") ? posix.join(folder, name) : name.replace(/^([@~#][^/]*)?\//, ""));
    }
    for (const target of targets) {
      for (const match of byEnding.get(stem(target)) ?? byEnding.get(target) ?? []) {
        if (found.has(match)) continue;
        found.add(match);
        queue.push(match);
      }
    }
  }
  return found;
}

export function discoverFiles(root: string, options: ScanOptions = {}): DiscoveredFiles {
  const inProject = folderCheck(root);
  const all = (options.files ?? gitFiles(root) ?? walk(root)).filter(inProject);
  const code: string[] = [];
  const python: string[] = [];
  const prismaSchemas: string[] = [];
  const manifests: string[] = [];
  let ignoredCount = 0;
  let unreadInterfaces = 0;
  for (const path of all) {
    if (/\.(vue|svelte|astro)$/.test(path)) unreadInterfaces++;
    const inIgnoredDir = path.split("/").slice(0, -1).some((segment) => ALWAYS_IGNORED_DIRS.has(segment));
    if (inIgnoredDir || NEVER_READ.test(path)) {
      ignoredCount++;
    } else if (CODE_EXTENSIONS.test(path) && !path.endsWith(".d.ts")) {
      if (isRegularFile(join(root, path)) && !isBundled(root, path)) code.push(path);
      else ignoredCount++;
    } else if (path.endsWith(".py") && isRegularFile(join(root, path))) {
      python.push(path);
    } else if (path.endsWith(".prisma") && isRegularFile(join(root, path))) {
      prismaSchemas.push(path);
    } else {
      if (path.endsWith("/package.json") && isRegularFile(join(root, path))) manifests.push(path);
      ignoredCount++;
    }
  }
  // `app/api/test/route.ts` is a route of a Next.js project, not a test.
  const beforeRoutes = (path: string) => path.replace(/(^|\/)app\/(.+\/)?(page|layout|route)(\.[jt]sx?)$|(^|\/)pages\/.+\/([^/]+)$/, "$1$5$3$4$6");
  const isTest = (full: string) => ((path: string) => /\.(test|spec|stories|cy)\.[cm]?[jt]sx?$|(^|\/)(__tests__|__mocks__|tests?|e2e|cypress)\/|(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/.test(path))(beforeRoutes(full));
  let skippedTests = 0;
  const isLarge = { code: code.length > LARGE_PROJECT, python: python.length > LARGE_PROJECT };
  for (const [list, kind] of [[code, "code"], [python, "python"]] as const) {
    if (!(options.isLarge ?? isLarge)[kind]) continue;
    const left = list.filter(isTest);
    const others = list.filter((path) => !isTest(path));
    const used = importedByApp(root, others, left);
    const kept = [...others, ...left.filter((path) => used.has(path))];
    skippedTests += list.length - kept.length;
    list.splice(0, list.length, ...kept);
  }
  const codeBytes = code.reduce((sum, path) => sum + lstatSync(join(root, path)).size, 0);
  return { isLarge, skippedTests, codeBytes, code: code.sort(), python: python.sort(), prismaSchemas: prismaSchemas.sort(), manifests: manifests.sort(), unreadInterfaces, ignoredCount };
}

export function hashContent(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** A package of the project itself, in a monorepo scanned from its root. */
export interface LocalPackage {
  folder: string;
  /** Files its `package.json` names for `.` or `./client`, best guess first. */
  targets(subpath: string): string[];
}

/** Every package that a `package.json` of the project lists, wherever it is. */
export function listedDependencies(root: string, manifests: string[]): Set<string> {
  return new Set(
    manifests.flatMap((path) => {
      try {
        const manifest = JSON.parse(readText(join(root, path))) as Record<string, object | undefined>;
        return ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((key) => Object.keys(manifest[key] ?? {}));
      } catch {
        return [];
      }
    })
  );
}

export function localPackages(root: string, manifests: string[]): Map<string, LocalPackage> {
  const found = new Map<string, LocalPackage>();
  const files = (value: unknown): string[] => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(files) : []);
  for (const path of manifests) {
    try {
      const manifest = JSON.parse(readText(join(root, path))) as { name?: unknown; exports?: unknown; source?: unknown; module?: unknown; main?: unknown; types?: unknown };
      if (typeof manifest.name !== "string" || found.has(manifest.name)) continue;
      const listed = manifest.exports;
      const bySubpath = listed && typeof listed === "object" && Object.keys(listed).some((key) => key.startsWith(".")) ? (listed as Record<string, unknown>) : { ".": listed };
      found.set(manifest.name, {
        folder: path.slice(0, -"/package.json".length),
        targets: (subpath) => {
          const exact = files(bySubpath[subpath]);
          // `"./*": "./src/*.ts"`
          const patterns = Object.entries(bySubpath).flatMap(([key, value]) => {
            const star = key.indexOf("*");
            if (star === -1 || !subpath.startsWith(key.slice(0, star)) || !subpath.endsWith(key.slice(star + 1))) return [];
            const matched = subpath.slice(star, subpath.length - (key.length - star - 1));
            return files(value).map((target) => target.replaceAll("*", matched));
          });
          return [...exact, ...patterns, ...(subpath === "." ? files([manifest.source, manifest.module, manifest.main, manifest.types]) : [])];
        },
      });
    } catch {
      // Not valid JSON: the package is then treated like any other.
    }
  }
  return found;
}

/** Names listed in package.json. `workspace` holds those that live in the same monorepo, outside the scanned folder. */
export function packageDependencies(root: string): { all: Set<string>; workspace: Set<string> } {
  const file = join(root, "package.json");
  const none = { all: new Set<string>(), workspace: new Set<string>() };
  if (!isRegularFile(file)) return none;
  try {
    const manifest = JSON.parse(readText(file)) as Record<string, Record<string, unknown> | undefined>;
    const dependencies = Object.entries({ ...manifest.devDependencies, ...manifest.dependencies });
    const workspace = dependencies.filter(([, version]) => typeof version === "string" && /^(workspace:|file:|link:|portal:|\*$)/.test(version));
    return { all: new Set(dependencies.map(([name]) => name)), workspace: new Set(workspace.map(([name]) => name)) };
  } catch {
    return none;
  }
}

export function gitInfo(root: string): { commit: string | null; repoUrl: string | null; changedFiles: string[] } {
  const run = (args: string[]) => git(root, args)?.trim() ?? null;
  const commit = run(["rev-parse", "HEAD"]);
  const remote = run(["remote", "get-url", "origin"]);
  // In a subfolder of a repository, scanned paths would not match paths on GitHub, so no deep links.
  const prefix = run(["rev-parse", "--show-prefix"]);
  return { commit, repoUrl: remote && !prefix ? normaliseRemote(remote) : null, changedFiles: commit ? changedFiles(root) : [] };
}

/** Reduces a remote to a public web URL and drops anything resembling credentials. */
export function normaliseRemote(remote: string): string | null {
  const ssh = remote.match(/^git@github\.com:([\w.-]+)\/([\w.-]+?)(\.git)?$/);
  if (ssh) return `https://github.com/${ssh[1]}/${ssh[2]}`;
  const https = remote.match(/^https:\/\/(?:[^@/]+@)?github\.com\/([\w.-]+)\/([\w.-]+?)(\.git)?\/?$/);
  if (https) return `https://github.com/${https[1]}/${https[2]}`;
  return null;
}
