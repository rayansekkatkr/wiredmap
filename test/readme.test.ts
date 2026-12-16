import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const npm = readFileSync(join(root, "docs/npm/README.md"), "utf8");
const github = readFileSync(join(root, "README.md"), "utf8");

/** npm shows no alerts, no diagrams and no file of this repository. */
describe("the README shown on npm", () => {
  it("uses only what npm can show", () => {
    expect(npm).not.toMatch(/^> \[!|```mermaid|<picture|<details/m);
    for (const [, target] of npm.matchAll(/\]\(([^)\s]+)\)/g)) expect(target).toMatch(/^https:\/\//);
  });
  it("links to sections that exist", () => {
    const anchors = [...github.matchAll(/^#+ (.+)$/gm)].map((match) => (match[1] as string).toLowerCase().replace(/[^\w\s-]/g, "").trim().replace(/\s/g, "-"));
    const used = [...npm.matchAll(/blob\/main\/README\.md#([\w-]+)|wiredmap#([\w-]+)/g)].map((match) => match[1] ?? match[2]).filter((anchor) => anchor !== "readme");
    expect(used.length).toBeGreaterThan(0);
    for (const anchor of used) expect(anchors).toContain(anchor);
  });
});
