import type { FileKind, RouteNode } from "../types.js";

const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const METADATA_FILES = /^(sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image)\.(ts|tsx|js|jsx)$/;
const SPECIAL_FILES = /^(not-found|error|global-error|loading|template|default|forbidden|unauthorized)\.(ts|tsx|js|jsx)$/;
const PAGE_ENTRY_EXPORTS = ["default", "generateMetadata", "generateStaticParams", "generateViewport"];

export function findAppDir(files: string[]): string | null {
  for (const candidate of ["app", "src/app"]) {
    if (files.some((f) => f.startsWith(`${candidate}/`))) return candidate;
  }
  return null;
}

export function findPagesDir(files: string[]): string | null {
  for (const candidate of ["pages", "src/pages"]) {
    if (files.some((f) => f.startsWith(`${candidate}/`) && /\.(ts|tsx|js|jsx)$/.test(f))) return candidate;
  }
  return null;
}

/** Splits an App Router path into its URL and the route groups it passes through. */
export function urlFromSegments(segments: string[]): { url: string; groups: string[]; supported: boolean } {
  const url: string[] = [];
  const groups: string[] = [];
  let supported = true;
  for (const segment of segments) {
    if (/^\(\.{1,3}\)/.test(segment) || segment.startsWith("@")) {
      supported = false; // Parallel and intercepting routes are out of scope for v0.1.
    } else if (segment.startsWith("(") && segment.endsWith(")")) {
      groups.push(segment.slice(1, -1));
    } else {
      url.push(segment);
    }
  }
  return { url: `/${url.join("/")}`, groups, supported };
}

export function classifyFile(path: string, appDir: string | null): FileKind {
  const name = path.split("/").pop() ?? path;
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || /(^|\/)(__tests__|tests?|e2e)\//.test(path)) return "test";
  if (appDir && path.startsWith(`${appDir}/`)) {
    if (/^page\.[jt]sx?$/.test(name)) return "page";
    if (/^layout\.[jt]sx?$/.test(name)) return "layout";
    if (/^route\.[jt]s$/.test(name)) return "route";
    if (METADATA_FILES.test(name)) return "metadata";
    if (SPECIAL_FILES.test(name)) return "special";
  }
  if (/^(src\/)?(middleware|proxy)\.[jt]s$/.test(path)) return "middleware";
  if (/(^|\/)[\w.-]+\.config\.[cm]?[jt]s$/.test(path) || /^\.?[\w-]+rc\.[cm]?js$/.test(name)) return "config";
  if (/^(scripts?|tools?|bin)\//.test(path) || /^prisma\/seed\./.test(path)) return "tooling";
  if (/^(src\/)?lib\//.test(path)) return "logic";
  if (/\.(tsx|jsx)$/.test(name) || /(^|\/)components?\//.test(path)) return "component";
  return "logic";
}

export function buildRoutes(
  files: string[],
  appDir: string | null,
  exportsOf: (file: string) => string[]
): { routes: RouteNode[]; unsupported: string[] } {
  const routes: RouteNode[] = [];
  const unsupported: string[] = [];
  if (!appDir) return { routes, unsupported };
  const layouts = files.filter((f) => f.startsWith(`${appDir}/`) && /\/layout\.[jt]sx?$/.test(f));

  for (const file of files) {
    if (!file.startsWith(`${appDir}/`)) continue;
    const kind = classifyFile(file, appDir);
    if (kind !== "page" && kind !== "route" && kind !== "metadata") continue;
    const segments = file.slice(appDir.length + 1).split("/").slice(0, -1);
    const parsed = urlFromSegments(segments);
    if (!parsed.supported) {
      unsupported.push(file);
      continue;
    }
    const exported = exportsOf(file);
    if (kind === "route") {
      const methods = exported.filter((name) => HTTP_METHODS.has(name));
      routes.push({
        id: `route:${parsed.url}`,
        url: parsed.url,
        kind: "api",
        file,
        methods,
        groups: parsed.groups,
        layouts: [],
        entrySymbols: methods.map((m) => `${file}#${m}`),
      });
    } else if (kind === "page") {
      const directory = file.slice(0, file.lastIndexOf("/"));
      routes.push({
        id: `route:${parsed.url}`,
        url: parsed.url,
        kind: "page",
        file,
        methods: [],
        groups: parsed.groups,
        layouts: layouts
          .filter((layout) => directory === layout.slice(0, layout.lastIndexOf("/")) || directory.startsWith(`${layout.slice(0, layout.lastIndexOf("/"))}/`))
          .sort((a, b) => a.length - b.length),
        entrySymbols: PAGE_ENTRY_EXPORTS.filter((name) => exported.includes(name)).map((name) => `${file}#${name}`),
      });
    } else {
      const name = (file.split("/").pop() ?? "").replace(/\.[jt]sx?$/, "");
      const url = parsed.url === "/" ? `/${name}` : `${parsed.url}/${name}`;
      routes.push({
        id: `route:${url}`,
        url,
        kind: "metadata",
        file,
        methods: [],
        groups: parsed.groups,
        layouts: [],
        entrySymbols: exported.includes("default") ? [`${file}#default`] : [],
      });
    }
  }
  return { routes: routes.sort((a, b) => a.url.localeCompare(b.url)), unsupported };
}

/** Compiles `/blog/[slug]` into a matcher for concrete paths such as `/blog/hello`. */
export function routeMatcher(url: string): RegExp {
  const pattern = url
    .split("/")
    .map((segment) => {
      if (/^\[\[\.\.\..+\]\]$/.test(segment)) return "(?:/.*)?";
      if (/^\[\.\.\..+\]$/.test(segment)) return "/.+";
      if (/^\[.+\]$/.test(segment)) return "/[^/]+";
      return segment ? `/${segment.replace(/[.*+?^${}()|\\]/g, "\\$&")}` : "";
    })
    .join("");
  return new RegExp(`^${pattern || "/"}/?$`);
}
