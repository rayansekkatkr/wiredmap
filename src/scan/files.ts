import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ignore from "ignore";

export const CODE_EXTENSIONS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const ALWAYS_IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "out", "coverage", ".turbo", ".vercel", "venv", ".venv", "__pycache__", "site-packages", ".tox", ".mypy_cache", ".yarn", ".pnpm-store", "bower_components", "__generated__"]);
/** Above this many files of a language, its tests are left out to save time and memory. */
const LARGE_PROJECT = 3000;
/** Secrets and generated output never reach the parser, even when committed by mistake. */
const NEVER_READ = /(^|\/)\.env(\.|$)|\.(pem|key|p12|pfx)$|(^|\/)(id_rsa|id_ed25519)$/;

export interface DiscoveredFiles {
  /** JavaScript and TypeScript. */
  code: string[];
  python: string[];
  prismaSchemas: string[];
  /** Every `package.json`, to tell the project's own packages from the ones it installs. */
  manifests: string[];
  /** Interface files in a format that is not read, such as `.vue`. They may use code that then looks unused. */
  unreadInterfaces: number;
  /** Tests left out because the project is large. No route goes through them. */
  skippedTests: number;
  /** Size of the JavaScript and TypeScript to read, in bytes. */
  codeBytes: number;
  ignoredCount: number;
}

/** Argument array and no shell: a repository path can never become a command. */
function git(root: string, args: string[]): string | null {
  try {
    // A repository's own config may name a monitor program to run: never start it.
    return execFileSync("git", ["-C", root, "-c", "core.fsmonitor=false", ...args], { maxBuffer: 256 * 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return null;
  }
}

const splitNul = (output: string | null) => (output ?? "").split("\0").filter(Boolean);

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
function isRegularFile(path: string): boolean {
  return lstatSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

function walk(root: string): string[] {
  const matcher = ignore();
  const gitignore = join(root, ".gitignore");
  if (existsSync(gitignore)) matcher.add(readFileSync(gitignore, "utf8"));
  const found: string[] = [];
  const visit = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue; // A link could point outside the project.
      const absolute = join(dir, entry.name);
      const rel = relative(root, absolute).split(sep).join("/");
      if (entry.isDirectory()) {
        if (ALWAYS_IGNORED_DIRS.has(entry.name) || matcher.ignores(`${rel}/`)) continue;
        visit(absolute);
      } else if (entry.isFile() && !matcher.ignores(rel)) {
        found.push(rel);
      }
    }
  };
  visit(root);
  return found;
}

export function discoverFiles(root: string): DiscoveredFiles {
  const all = gitFiles(root) ?? walk(root);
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
  for (const list of [code, python]) {
    if (list.length <= LARGE_PROJECT) continue;
    const kept = list.filter((path) => !isTest(path));
    skippedTests += list.length - kept.length;
    list.splice(0, list.length, ...kept);
  }
  const codeBytes = code.reduce((sum, path) => sum + lstatSync(join(root, path)).size, 0);
  return { skippedTests, codeBytes, code: code.sort(), python: python.sort(), prismaSchemas: prismaSchemas.sort(), manifests: manifests.sort(), unreadInterfaces, ignoredCount };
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
        const manifest = JSON.parse(readFileSync(join(root, path), "utf8")) as Record<string, object | undefined>;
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
      const manifest = JSON.parse(readFileSync(join(root, path), "utf8")) as { name?: unknown; exports?: unknown; source?: unknown; module?: unknown; main?: unknown; types?: unknown };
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
    const manifest = JSON.parse(readFileSync(file, "utf8")) as Record<string, Record<string, unknown> | undefined>;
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
