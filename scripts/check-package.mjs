/**
 * Installs the package the way a user gets it, in an empty folder, and runs it on a small project.
 * A build that works here can still be broken once published, for example when a file is left out.
 *
 *   npm run check-package
 */
import { execFileSync } from "node:child_process";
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

execFileSync(process.execPath, [join(root, "scripts/release.mjs"), "--pack"], { cwd: root, stdio: "inherit" });
const archive = readdirSync(root).find((file) => file.endsWith(`-${version}.tgz`));
const work = mkdtempSync(join(tmpdir(), "wiredmap-package-"));
try {
  cpSync(join(root, archive), join(work, "package.tgz"));
  writeFileSync(join(work, "package.json"), '{ "private": true }\n');
  execFileSync("npm", ["install", "./package.tgz", "--no-audit", "--no-fund"], { cwd: work, stdio: "inherit", shell });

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
  }
} finally {
  rmSync(work, { recursive: true, force: true });
  rmSync(join(root, archive), { force: true });
}
