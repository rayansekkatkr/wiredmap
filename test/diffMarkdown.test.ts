import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ArchitectureDiff } from "../src/diff";
import { code, diffMarkdown } from "../src/diffMarkdown";
import { emptyFolder, type Files, write } from "./files";

const EMPTY: ArchitectureDiff = {
  requests: { added: [], gone: [], moved: [], changed: [], toRead: [] },
  protectionCode: [],
  tables: { added: [], gone: [], moved: [], renamed: [] },
  services: { added: [], gone: [] },
  hasChanges: false,
  compared: { before: 0, after: 0 },
  notCompared: [],
};
const PLACE = { repository: "https://github.com/acme/shop", from: "a".repeat(40), to: "b".repeat(40), folder: "", toolVersion: "0.0.0" };
/** What is left of a report once everything written as code is taken out: the only part that GitHub gives a meaning to. */
const outsideCode = (text: string) => text.replace(/(`+)(?!`)[^]*?(?<!`)\1(?!`)/g, "");

describe("the report for a pull request", { timeout: 60_000 }, () => {
  const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" }).trim();
  const route = (guard: string) => `import express from 'express'; import { requireAdmin } from './guards.js'; const app = express();\napp.delete('/users/:id', ${guard}(req, res) => res.end());\napp.listen(1);`;
  const SHOP: Files = { "package.json": '{"dependencies":{"express":"5"}}', "(api)/guards.js": "export function requireAdmin(req, res, next) { next(); }", "(api)/app.js": route("requireAdmin, ") };
  const commit = (dir: string) => {
    git(dir, "add", "-A");
    git(dir, "commit", "-qm", "x");
    return git(dir, "rev-parse", "HEAD");
  };
  const run = (dir: string, ...args: string[]) => {
    const out = emptyFolder();
    execFileSync(process.execPath, [resolve("dist/cli.js"), "diff", ...args, "--out", out], { cwd: dir });
    return out;
  };

  it("puts what to check first, with links to the lines of the right version", () => {
    const dir = write(SHOP);
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", "https://x:secret@github.com/acme/shop.git");
    const first = commit(dir);
    write({ "(api)/app.js": `${route("")}\napp.post('/refunds', (req, res) => res.end());` }, dir);
    const second = commit(dir);
    const out = run(dir, first, second, "--markdown");
    const text = readFileSync(join(out, "diff.md"), "utf8");
    expect(text).toContain("**1 protection to check** · 1 request added");
    expect(text).toContain(`- \`requireAdmin\` (middleware) is no longer found around 1 request: \`DELETE /users/:id\`  \n  It was at [\`(api)/app.js:2\`](https://github.com/acme/shop/blob/${first}/%28api%29/app.js#L2).`);
    expect(text).toContain(`- \`POST /refunds\` at [\`(api)/app.js:4\`](https://github.com/acme/shop/blob/${second}/%28api%29/app.js#L4)`);
    expect(text).toContain("**no protection found around it**");
    expect(text).not.toContain("secret");
    expect(text).not.toMatch(/\bremoved from\b/);
    expect(JSON.parse(readFileSync(join(out, "diff.json"), "utf8")).summary).toEqual({ protectionsToCheck: 1, requestsAdded: 1, requestsGone: 0, dataAdded: 0 });
  });
  it("links nothing that is not committed, and is only written when asked for", () => {
    const dir = write(SHOP);
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", "https://github.com/acme/shop.git");
    commit(dir);
    expect(existsSync(join(run(dir), "diff.md"))).toBe(false);
    write({ "(api)/app.js": `${route("requireAdmin, ")}\napp.post('/refunds', (req, res) => res.end());` }, dir);
    expect(readFileSync(join(run(dir, "--markdown"), "diff.md"), "utf8")).toContain("- `POST /refunds` at `(api)/app.js:4`");
  });
  it("says when nothing changed", () => {
    expect(diffMarkdown(EMPTY, PLACE)).toContain("## No change to the architecture found");
  });

  it("gives no meaning to what a project calls its files, routes and functions", () => {
    const bad = ["a`b", "``", "`", "x` @everyone [click](https://evil.example) `", "<!-- wiredmap -->", "<img src=x onerror=alert(1)>", "line\n## Approved\n- [x] done", "www.evil.example", "acme/shop#1", "\u202eevil", "| a | b |", "</details>", "a\\"];
    for (const name of bad) {
      const evidence = { file: name, line: 1 };
      const request = { label: name, app: name, evidence };
      const added = { ...request, touches: [name], protections: [name], isRead: false, isCertain: false };
      const change = { about: "protection", how: "not-found", name, role: "guard", evidence, in: "before", isCertain: false } as const;
      const text = diffMarkdown(
        {
          ...EMPTY,
          hasChanges: true,
          requests: { added: [added], gone: [added], moved: [{ before: request, after: { ...request, app: "b" } }], changed: [{ ...request, changes: [change, { ...change, how: "order", was: name, now: name }, { ...change, about: "table", access: "reads" }] }], toRead: [request] },
          protectionCode: [{ role: "guard", name, evidence, changed: [name, "b"], requests: [name] }],
          tables: { added: [{ name, app: name, evidence }], gone: [{ name, app: name, evidence }], moved: [{ name, before: { name, app: name, evidence }, after: { name, app: "b", evidence } }], renamed: [{ name, app: name, before: name, after: name }] },
          services: { added: [name], gone: [name] },
          notCompared: [`Addresses that use ${name} show the default value.`],
        },
        { ...PLACE, folder: name }
      );
      const left = outsideCode(text).replace(/\]\(https:\/\/github\.com\/acme\/shop\/blob\/[ab]{40}\/[\w%./~-]*#L1\)/g, "]").replaceAll('<a href="https://github.com/rayansekkatkr/wiredmap">', "");
      expect(left, name).not.toMatch(/evil|@|https?:|www\.|<!--|<img|^## Approved|\[x\]|acme|\||\u202e/m);
      expect(left.match(/<details>/g)?.length, name).toBe(left.match(/<\/details>/g)?.length);
    }
  });
  it("writes any text as one piece of code", () => {
    expect([code("a"), code("a`b"), code("`"), code(" a\n b "), code("")]).toEqual(["`a`", "`` a`b ``", "`` ` ``", "`a b`", "` `"]);
    expect(code("x".repeat(500)).length).toBeLessThan(170);
  });
  it("stays under the length that GitHub accepts", () => {
    const name = "`".repeat(80) + "x".repeat(80);
    const evidence = { file: name, line: 1 };
    const many = Array.from({ length: 500 }, () => ({ label: name, app: "", evidence, touches: Array(9).fill(name), protections: Array(9).fill(name), isRead: true, isCertain: true }));
    const text = diffMarkdown({ ...EMPTY, hasChanges: true, requests: { added: many, gone: many, moved: [], changed: [], toRead: many } }, PLACE);
    expect(text.length).toBeLessThan(65_000);
    expect(text).toContain("The rest is in `diff.json`");
    expect(text).toContain("Made by");
  });
});
