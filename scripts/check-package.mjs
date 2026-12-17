/**
 * Installs the package the way a user gets it, in an empty folder, and runs it on a small project.
 * A build that works here can still be broken once published, for example when a file is left out.
 *
 *   npm run check-package                  the package as this folder would build it
 *   npm run check-package -- --published   the one on npm that has the version of this folder
 */
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const { name, version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const shell = process.platform === "win32";
const check = (condition, message) => {
  if (!condition) throw new Error(message);
  console.log(`ok  ${message}`);
};

/** A route of the test project, taken away to see whether `diff` tells. */
const REMOVED = "app/api/ghost/route.ts";

const isPublished = process.argv.includes("--published");
if (!isPublished) execFileSync(process.execPath, [join(root, "scripts/release.mjs"), "--pack"], { cwd: root, stdio: "inherit" });
const archive = isPublished ? undefined : readdirSync(root).find((file) => file.endsWith(`-${version}.tgz`));
const work = mkdtempSync(join(tmpdir(), "wiredmap-package-"));
try {
  if (archive) cpSync(join(root, archive), join(work, "package.tgz"));
  writeFileSync(join(work, "package.json"), '{ "private": true }\n');
  execFileSync("npm", ["install", archive ? "./package.tgz" : `${name}@${version}`, "--no-audit", "--no-fund"], { cwd: work, stdio: "inherit", shell });

  const installed = join(work, "node_modules", name);
  check(readFileSync(join(installed, "README.md"), "utf8") === readFileSync(join(root, "docs/npm/README.md"), "utf8"), "the package holds the README written for npm");
  check(readFileSync(join(installed, "skills/wiredmap/SKILL.md"), "utf8").includes("name: wiredmap"), "the package holds the Agent Skill");

  for (const [fixture, expected] of [["trap-app", "reads-model"], ["fastapi-app", "reads-model"]]) {
    // A folder with a space, as in "My projects".
    const project = join(work, "my projects", fixture);
    mkdirSync(join(work, "my projects"), { recursive: true });
    cpSync(join(root, "test/fixtures", fixture), project, { recursive: true });
    const output = execFileSync("npx", ["wiredmap", "map", "."], { cwd: project, encoding: "utf8", shell });
    check(/^Scanned [1-9]\d* files in \d+ ms: [1-9]\d* routes/m.test(output), `${fixture}: the installed command finds files and routes`);
    check(readFileSync(join(project, ".wiredmap/graph.json"), "utf8").includes(`"${expected}"`), `${fixture}: the graph links code to tables`);
    const html = readFileSync(join(project, ".wiredmap/map.html"), "utf8");
    check(html.length > 400_000 && html.includes("</html>"), `${fixture}: the map is one complete page`);
    // A second run replaces files that exist, which Windows treats differently.
    const again = execFileSync("npx", ["wiredmap", "map", "."], { cwd: project, encoding: "utf8", shell });
    const left = readdirSync(join(project, ".wiredmap")).filter((file) => /tmp|\.part/.test(file));
    check(/^Scanned/m.test(again) && left.length === 0, `${fixture}: a second run replaces the first`);
  }
  const project = join(work, "my projects", "trap-app");
  const git = (...args) => execFileSync("git", ["-c", "user.name=check", "-c", "user.email=check@example.com", "-c", "core.safecrlf=false", ...args], { cwd: project, encoding: "utf8" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  const compare = () => execFileSync("npx", ["wiredmap", "diff", "--out", "../changes"], { cwd: project, encoding: "utf8", shell });
  check(/ 0 file\(s\) changed/.test(compare()) && /No difference found/.test(compare()), "diff finds nothing in a project that did not change");
  rmSync(join(project, REMOVED));
  const status = git("status", "--porcelain");
  execFileSync("npx", ["wiredmap", "diff", "--markdown", "--out", "../changes"], { cwd: project, encoding: "utf8", shell });
  check(readFileSync(join(work, "my projects/changes/diff.md"), "utf8").includes("### Requests no longer found"), "diff writes the report for a pull request");
  check(compare().includes("Requests no longer found") && git("status", "--porcelain") === status, "diff shows requests that are gone, and leaves the project as it was");
  check(execFileSync("npx", ["wiredmap", "--version"], { cwd: work, encoding: "utf8", shell }).trim() === version, "the command gives its version");
  const wrong = spawnSync("npx", ["wiredmap", "map", "no-such-folder"], { cwd: work, encoding: "utf8", shell });
  check(wrong.status !== 0 && !/\n\s+at /.test(wrong.stderr), "a wrong folder is explained without a stack trace");
} finally {
  rmSync(work, { recursive: true, force: true });
  if (archive) rmSync(join(root, archive), { force: true });
}
