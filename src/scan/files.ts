import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";
import ignore from "ignore";

export const CODE_EXTENSIONS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const ALWAYS_IGNORED_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "out", "coverage", ".turbo", ".vercel"]);
/** Secrets and generated output never reach the parser, even when committed by mistake. */
const NEVER_READ = /(^|\/)\.env(\.|$)|\.(pem|key|p12|pfx)$|(^|\/)(id_rsa|id_ed25519)$/;

export interface DiscoveredFiles {
  code: string[];
  prismaSchemas: string[];
  ignoredCount: number;
}

function gitTrackedFiles(root: string): string[] | null {
  if (!existsSync(join(root, ".git"))) return null;
  try {
    // Argument array and no shell: a repository path can never become a command.
    const out = execFileSync("git", ["-C", root, "ls-files", "-z"], { maxBuffer: 256 * 1024 * 1024, encoding: "utf8" });
    return out.split("\0").filter(Boolean);
  } catch {
    return null;
  }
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
  const all = gitTrackedFiles(root) ?? walk(root);
  const code: string[] = [];
  const prismaSchemas: string[] = [];
  let ignoredCount = 0;
  for (const path of all) {
    const inIgnoredDir = path.split("/").slice(0, -1).some((segment) => ALWAYS_IGNORED_DIRS.has(segment));
    if (inIgnoredDir || NEVER_READ.test(path)) {
      ignoredCount++;
    } else if (CODE_EXTENSIONS.test(path) && !path.endsWith(".d.ts")) {
      const absolute = join(root, path);
      if (existsSync(absolute) && statSync(absolute).isFile()) code.push(path);
      else ignoredCount++;
    } else if (path.endsWith(".prisma")) {
      prismaSchemas.push(path);
    } else {
      ignoredCount++;
    }
  }
  return { code: code.sort(), prismaSchemas: prismaSchemas.sort(), ignoredCount };
}

export function hashContent(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export function gitInfo(root: string): { commit: string | null; repoUrl: string | null } {
  const run = (args: string[]) => {
    try {
      return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  const commit = run(["rev-parse", "HEAD"]);
  const remote = run(["remote", "get-url", "origin"]);
  // In a subfolder of a repository, scanned paths would not match paths on GitHub, so no deep links.
  const prefix = run(["rev-parse", "--show-prefix"]);
  return { commit, repoUrl: remote && !prefix ? normaliseRemote(remote) : null };
}

/** Reduces a remote to a public web URL and drops anything resembling credentials. */
export function normaliseRemote(remote: string): string | null {
  const ssh = remote.match(/^git@github\.com:([\w.-]+)\/([\w.-]+?)(\.git)?$/);
  if (ssh) return `https://github.com/${ssh[1]}/${ssh[2]}`;
  const https = remote.match(/^https:\/\/(?:[^@/]+@)?github\.com\/([\w.-]+)\/([\w.-]+?)(\.git)?\/?$/);
  if (https) return `https://github.com/${https[1]}/${https[2]}`;
  return null;
}
