import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ignore from "ignore";

export const CODE_EXTENSIONS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const ALWAYS_IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "out", "coverage", ".turbo", ".vercel", "venv", ".venv", "__pycache__", "site-packages", ".tox", ".mypy_cache"]);
/** Secrets and generated output never reach the parser, even when committed by mistake. */
const NEVER_READ = /(^|\/)\.env(\.|$)|\.(pem|key|p12|pfx)$|(^|\/)(id_rsa|id_ed25519)$/;

export interface DiscoveredFiles {
  /** JavaScript and TypeScript. */
  code: string[];
  python: string[];
  prismaSchemas: string[];
  /** Interface files in a format that is not read, such as `.vue`. They may use code that then looks unused. */
  unreadInterfaces: number;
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
  let ignoredCount = 0;
  let unreadInterfaces = 0;
  for (const path of all) {
    if (/\.(vue|svelte|astro)$/.test(path)) unreadInterfaces++;
    const inIgnoredDir = path.split("/").slice(0, -1).some((segment) => ALWAYS_IGNORED_DIRS.has(segment));
    if (inIgnoredDir || NEVER_READ.test(path)) {
      ignoredCount++;
    } else if (CODE_EXTENSIONS.test(path) && !path.endsWith(".d.ts")) {
      if (isRegularFile(join(root, path))) code.push(path);
      else ignoredCount++;
    } else if (path.endsWith(".py") && isRegularFile(join(root, path))) {
      python.push(path);
    } else if (path.endsWith(".prisma") && isRegularFile(join(root, path))) {
      prismaSchemas.push(path);
    } else {
      ignoredCount++;
    }
  }
  return { code: code.sort(), python: python.sort(), prismaSchemas: prismaSchemas.sort(), unreadInterfaces, ignoredCount };
}

export function hashContent(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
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
