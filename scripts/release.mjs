/**
 * Publishes the package from a folder of its own.
 *
 *   npm run release                 Builds, then publishes
 *   npm run release -- --dry-run    Shows what would be published
 *   npm run release -- --pack       Writes the package to a .tgz file instead
 *
 * npm shows the README it finds beside package.json. The one in this repository is written for GitHub, so the
 * published folder gets docs/npm/README.md instead, and nothing in the repository is changed.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const folder = join(root, ".release");
const options = process.argv.slice(2);
const isPack = options.includes("--pack");
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

const changed = git("status", "--porcelain", "--untracked-files=no");
if (changed && !isPack && !options.includes("--dry-run")) {
  console.error(`Commit these changes before publishing:\n${changed}`);
  process.exit(1);
}

execFileSync(process.execPath, ["build.mjs"], { cwd: root, stdio: "inherit" });

rmSync(folder, { recursive: true, force: true });
mkdirSync(folder);
const { scripts: _scripts, devDependencies: _devDependencies, ...manifest } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
writeFileSync(join(folder, "package.json"), `${JSON.stringify({ ...manifest, gitHead: git("rev-parse", "HEAD") }, null, 2)}\n`);
for (const name of [...manifest.files, "LICENSE"]) cpSync(join(root, name), join(folder, name), { recursive: true });
cpSync(join(root, "docs/npm/README.md"), join(folder, "README.md"));

const command = isPack ? ["pack", "--pack-destination", ".."] : ["publish", ...options];
// On Windows, npm is a script that only a shell can start.
const { status } = spawnSync("npm", command, { cwd: folder, stdio: "inherit", shell: process.platform === "win32" });
rmSync(folder, { recursive: true, force: true });
process.exitCode = status ?? 1;
