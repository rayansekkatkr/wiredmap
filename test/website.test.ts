import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const build = read("demo/build.sh");
const about = read("demo/about.html");
const home = read("website/index.html");
const ADDRESS = "https://rayansekkatkr.github.io/wiredmap/";
const GUIDE = "review-ai-pull-requests/";
const idsOf: Record<string, string> = { "": home, [GUIDE]: read(`website/${GUIDE}index.html`), "demo/": about };

describe.each([["home page", ""], ["guide", GUIDE]])("the website: %s", (_name, folder) => {
  const page = idsOf[folder] as string;
  it("only names files that are published with it", () => {
    const local = [...page.matchAll(/(?:href|src)="(?!https?:|#|\.\/)([^"]+)"/g)].map((match) => new URL(match[1] as string, ADDRESS + folder).href.slice(ADDRESS.length));
    if (!folder) local.push(...[...read("website/style.css").matchAll(/url\((fonts\/[^)]+)\)/g)].map((match) => match[1] as string));
    expect(local.length).toBeGreaterThan(5);
    for (const target of local) {
      const [path = "", id] = target.split("#");
      const font = path.match(/^fonts\/(.+)-normal\.woff2$/);
      if (font) expect(build).toContain(font[1]);
      else if (path in idsOf) expect(id === undefined || (idsOf[path] as string).includes(`id="${id}"`), target).toBe(true);
      else expect(existsSync(join(root, "website", path)) || build.includes(path), target).toBe(true);
    }
    for (const [, name] of page.matchAll(/content="https:\/\/rayansekkatkr\.github\.io\/wiredmap\/([^"]+\.png)"/g)) expect(existsSync(join(root, "website", name as string))).toBe(true);
  });
  it("links to sections that exist", () => {
    for (const [, id] of page.matchAll(/href="#([^"]+)"/g)) expect(page).toContain(`id="${id}"`);
  });
  it("has one title, and tells search engines its address", () => {
    expect(page.match(/<h1/g)).toHaveLength(1);
    expect(page).toContain(`<link rel="canonical" href="${ADDRESS}${folder}">`);
    expect(build).toContain(`entry ${folder || '""'} website/${folder}index.html`);
  });
});

describe("the website", () => {
  it("describes itself in valid data", () => {
    expect(JSON.parse((home.match(/<script type="application\/ld\+json">([^]*?)<\/script>/) as RegExpMatchArray)[1] as string).url).toBe(ADDRESS);
  });
  it("leads to the guide from the home page and both READMEs", () => {
    expect(home).toContain(`href="${GUIDE}"`);
    for (const file of ["README.md", "docs/npm/README.md"]) expect(read(file)).toContain(`${ADDRESS}${GUIDE}`);
  });
  it("gives the live map a title and a way home", () => {
    expect(about.match(/<h1/g)).toHaveLength(1);
    expect(about).toContain('href="../"');
  });
  it("is published with the whole history, where the dates of the sitemap come from", () => {
    expect(build).toContain("git log -1 --format=%cs");
    expect(read(".github/workflows/demo.yml")).toContain("fetch-depth: 0");
  });
});

describe("what Wiredmap says it is", () => {
  it("starts with the same sentence everywhere", () => {
    const sentence = "See what a pull request changes in your app";
    expect(JSON.parse(read("package.json")).description).toMatch(new RegExp(`^${sentence}`));
    for (const file of ["README.md", "docs/npm/README.md"]) expect(read(file)).toContain(`\n**${sentence}.**`);
    expect(home.toLowerCase()).toContain(`<title>wiredmap: ${sentence.toLowerCase()}</title>`);
    expect(execFileSync(process.execPath, [join(root, "dist/cli.js"), "--help"], { encoding: "utf8" }).split("\n")[0]).toContain(`: ${sentence.toLowerCase()}`);
  });
});
