import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = join(import.meta.dirname, "..");
const read = (path: string) => readFileSync(join(root, path), "utf8");
const page = read("website/index.html");
const build = read("demo/build.sh");
const ADDRESS = "https://rayansekkatkr.github.io/wiredmap/";

describe("the website", () => {
  it("only names files that are published with it", () => {
    const local = [...page.matchAll(/(?:href|src)="(?!https?:|#|\.\/)([^"]+)"/g), ...read("website/style.css").matchAll(/url\((fonts\/[^)]+)\)/g)].map((match) => match[1] as string);
    expect(local.length).toBeGreaterThan(5);
    for (const path of local) {
      const font = path.match(/^fonts\/(.+)-normal\.woff2$/);
      if (path === "demo/") expect(build).toContain('"$2/demo/index.html"');
      else if (font) expect(build).toContain(font[1]);
      else expect(existsSync(join(root, "website", path)) || build.includes(path)).toBe(true);
    }
    for (const [, name] of page.matchAll(/content="https:\/\/rayansekkatkr\.github\.io\/wiredmap\/([^"]+)"/g)) expect(existsSync(join(root, "website", name as string))).toBe(true);
  });
  it("links to sections that exist", () => {
    for (const [, id] of page.matchAll(/href="#([^"]+)"/g)) expect(page).toContain(`id="${id}"`);
  });
  it("tells search engines its address, and describes itself in valid data", () => {
    expect(page).toContain(`<link rel="canonical" href="${ADDRESS}">`);
    expect(read("website/sitemap.xml")).toContain(`<loc>${ADDRESS}</loc>`);
    expect(JSON.parse((page.match(/<script type="application\/ld\+json">([^]*?)<\/script>/) as RegExpMatchArray)[1] as string).url).toBe(ADDRESS);
  });
});
