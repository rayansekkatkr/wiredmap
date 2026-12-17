import { Addresses } from "./addresses.js";
import type { Coverage, FileKind, RouteHandler, RouteNode } from "../types.js";
import { appFolder } from "./shared.js";

export const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);
const METADATA_FILES = /^(sitemap|robots|manifest|icon|apple-icon|opengraph-image|twitter-image)\.(ts|tsx|js|jsx)$/;
const SPECIAL_FILES = /^(not-found|global-not-found|error|global-error|loading|template|default|forbidden|unauthorized)\.(ts|tsx|js|jsx)$/;
/** Exports Next.js calls for a page in `pages/`. */
const PAGES_ENTRY_EXPORTS = ["default", "getServerSideProps", "getStaticProps", "getStaticPaths"];
const PAGE_ENTRY_EXPORTS = ["default", "generateMetadata", "generateStaticParams", "generateViewport"];

export function findAppDir(files: string[], isNext = true): string | null {
  for (const candidate of ["app", "src/app"]) {
    // Many projects have an `app` folder. Without Next.js, only its own file names show what it is.
    if (files.some((f) => f.startsWith(`${candidate}/`) && (isNext || /\/(page|layout)\.[jt]sx$|^(src\/)?app\/api\/.+\/route\.[jt]s$/.test(f)))) return candidate;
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

/**
 * A `pages/` folder alone proves nothing: Astro, Nuxt and plain React apps have one too.
 * It is only read as routes when something else shows that this is a Next.js project.
 */
export function usesNext(files: string[], dependencies: Set<string>): boolean {
  return dependencies.has("next") || files.some((file) => /^next\.config\.[cm]?[jt]s$/.test(file) || /^(src\/)?pages\/_(app|document)\.[jt]sx?$/.test(file));
}

/** `isUsed` is for a file in a folder called `test` that the app itself imports. */
export function classifyFile(path: string, appDir: string | null, pagesDir: string | null = null, isUsed = false): FileKind {
  const name = path.split("/").pop() ?? path;
  // `app/api/test/route.ts` is an address like any other, so only what comes before the routes folder counts.
  const isRoute = (appDir !== null && path.startsWith(`${appDir}/`) && /^(page|layout|route)\.[jt]sx?$/.test(name)) || (pagesDir !== null && path.startsWith(`${pagesDir}/`));
  if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(name) || /(^|\/)__tests__\//.test(path) || (!isRoute && !isUsed && /(^|\/)(tests?|e2e)\//.test(path))) return "test";
  if (appDir && path.startsWith(`${appDir}/`)) {
    if (/^page\.[jt]sx?$/.test(name)) return "page";
    if (/^layout\.[jt]sx?$/.test(name)) return "layout";
    if (/^route\.[jt]sx?$/.test(name)) return "route";
    if (METADATA_FILES.test(name)) return "metadata";
    if (SPECIAL_FILES.test(name)) return "special";
  }
  if (pagesDir && path.startsWith(`${pagesDir}/`) && /\.[jt]sx?$/.test(name)) {
    if (path === `${pagesDir}/${name}` && /^_app\./.test(name)) return "layout";
    if (path === `${pagesDir}/${name}` && /^(_document|_error|404|500)\./.test(name)) return "special";
    return path.startsWith(`${pagesDir}/api/`) ? "route" : "page";
  }
  if (/^(src\/)?(middleware|proxy)\.[jt]s$/.test(path)) return "middleware";
  // Where Vite and Create React App start. `index.html` names it, not another file.
  if (!appDir && !pagesDir && /(^|\/)src\/(main|index)\.[jt]sx$/.test(path)) return "special";
  if (/^(src\/)?instrumentation(-client)?\.[jt]s$/.test(path)) return "special";
  if (/^(vitest|jest)[\w.-]*setup[\w.-]*\.[cm]?[jt]sx?$/.test(name)) return "config";
  if (/(^|\/)[\w.-]+\.config\.[cm]?[jt]s$/.test(path) || /^\.?[\w-]+rc\.[cm]?js$/.test(name)) return "config";
  if (/^(scripts?|tools?|bin|\.[\w-]+)\//.test(path) || /^prisma\/seed\./.test(path)) return "tooling";
  if (/^(src\/)?lib\//.test(path)) return "logic";
  if (/\.(tsx|jsx)$/.test(name) || /(^|\/)components?\//.test(path)) return "component";
  return "logic";
}

/** Routes of a `pages/` folder, where each file is an address and API routes answer every method. */
export function buildPagesRoutes(files: string[], pagesDir: string | null, exportsOf: (file: string) => string[], methodsOf: (file: string) => string[]): RouteNode[] {
  if (!pagesDir) return [];
  const app = files.find((file) => new RegExp(`^${pagesDir}/_app\\.[jt]sx?$`).test(file));
  const routes: RouteNode[] = [];
  for (const file of files) {
    const kind = classifyFile(file, null, pagesDir);
    if (!file.startsWith(`${pagesDir}/`) || (kind !== "page" && kind !== "route")) continue;
    const exported = exportsOf(file);
    // Next.js refuses to build a page without a default export, so this is a helper left in the folder.
    if (!exported.includes("default")) continue;
    const url = `/${file.slice(pagesDir.length + 1).replace(/\.[jt]sx?$/, "").replace(/(^|\/)index$/, "")}`;
    const layouts = kind === "page" && app ? [app] : [];
    const entries = kind === "page" ? PAGES_ENTRY_EXPORTS.filter((name) => exported.includes(name)).map((name) => `${file}#${name}`) : [`${file}#default`];
    const methods = kind === "route" ? methodsOf(file) : [];
    const handler: RouteHandler = { entries, file, around: layouts.map((layout) => ({ entry: `${layout}#default`, role: "layout" })) };
    if (kind === "route") handler.method = methods.length === 1 ? (methods[0] as string) : "ANY";
    routes.push({ id: `route:${url}`, app: appFolder(`${pagesDir}/x`), url, framework: "next-pages-router", kind: kind === "route" ? "api" : "page", file, methods, groups: [], layouts, entrySymbols: entries, handlers: [handler] });
  }
  return routes;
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
        app: appFolder(file),
        url: parsed.url,
        framework: "next-app-router",
        kind: "api",
        file,
        methods,
        groups: parsed.groups,
        layouts: [],
        entrySymbols: methods.map((m) => `${file}#${m}`),
        handlers: methods.map((method) => ({ method, entries: [`${file}#${method}`], file, around: [] })),
      });
    } else if (kind === "page") {
      const directory = file.slice(0, file.lastIndexOf("/"));
      const wrapping = layouts
        .filter((layout) => directory === layout.slice(0, layout.lastIndexOf("/")) || directory.startsWith(`${layout.slice(0, layout.lastIndexOf("/"))}/`))
        .sort((a, b) => a.length - b.length);
      const entrySymbols = PAGE_ENTRY_EXPORTS.filter((name) => exported.includes(name)).map((name) => `${file}#${name}`);
      routes.push({
        id: `route:${parsed.url}`,
        app: appFolder(file),
        url: parsed.url,
        framework: "next-app-router",
        kind: "page",
        file,
        methods: [],
        groups: parsed.groups,
        layouts: wrapping,
        entrySymbols,
        handlers: [{ entries: entrySymbols, file, around: wrapping.map((layout) => ({ entry: `${layout}#default`, role: "layout" })) }],
      });
    } else {
      const name = (file.split("/").pop() ?? "").replace(/\.[jt]sx?$/, "");
      const url = parsed.url === "/" ? `/${name}` : `${parsed.url}/${name}`;
      routes.push({
        id: `route:${url}`,
        app: appFolder(file),
        url,
        framework: "next-app-router",
        kind: "metadata",
        file,
        methods: [],
        groups: parsed.groups,
        layouts: [],
        entrySymbols: exported.includes("default") ? [`${file}#default`] : [],
        handlers: [],
      });
    }
  }
  return { routes: routes.sort((a, b) => a.url.localeCompare(b.url)), unsupported };
}

/** Writes `:id`, `{id}`, `{path:path}` and `*` the way Next.js does, so every framework's routes compare alike. */
function bracketSegment(segment: string): string {
  if (/^\*|^\{\*/.test(segment)) return "[...rest]";
  const fastapi = segment.match(/^\{(\w+)(?::(\w+))?\}$/);
  if (fastapi) return fastapi[2] === "path" ? `[...${fastapi[1]}]` : `[${fastapi[1]}]`;
  if (/^:\w+\*$/.test(segment)) return `[[...${segment.slice(1, -1)}]]`;
  return segment.startsWith(":") ? `[${segment.slice(1)}]` : segment;
}

/** An example path that a route answers, with a letter in place of each parameter. */
export function samplePath(url: string): string {
  return url.split("/").map((segment) => bracketSegment(segment).replace(/\[\[?\.{0,3}[^\]]+\]\]?/g, "x")).join("/");
}

/** 0 for a fixed segment, then `[x]`, `[...x]` and `[[...x]]`, in the order Next.js tries them. */
function segmentRank(written: string | undefined): number {
  const segment = written === undefined ? undefined : bracketSegment(written);
  if (segment === undefined) return 0;
  if (segment.startsWith("[[...")) return 3;
  if (segment.startsWith("[...")) return 2;
  return segment.startsWith("[") ? 1 : 0;
}

/** Sorts routes that match the same path so that the one Next.js serves comes first. */
export function compareSpecificity(a: string, b: string): number {
  const left = a.split("/");
  const right = b.split("/");
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = segmentRank(left[index]) - segmentRank(right[index]);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** Next.js apps below the scanned folder, for someone who scans the root of a monorepo. */
export function findNestedApps(files: string[]): string[] {
  const roots = files.map((file) => file.match(/^(.+?)\/(?:src\/)?(?:app\/(?:.+\/)?(?:page|layout)|pages\/_(?:app|document))\.[jt]sx?$/)?.[1]).filter((root) => root !== undefined);
  return [...new Set(roots)].filter((root) => root !== "src").sort();
}

/** Compiles `/blog/[slug]` into a matcher for concrete paths such as `/blog/hello`. */
export function routeMatcher(url: string): RegExp {
  return new RegExp(`^${routePattern(url) || "/"}/?$`);
}
/** The addresses that begin with those of a route, then with `/`, or with what `next` says. */
export function startOfRoute(url: string, next = ""): RegExp {
  return new RegExp(`^${routePattern(url)}${next ? `/${literal(next)}` : "(/|$)"}`);
}
const literal = (text: string) => text.replace(/[.*+?^${}()|\\]/g, "\\$&");
const routePattern = (url: string) =>
  url
    .split("/")
    .map(bracketSegment)
    .map((segment) => {
      if (/^\[\[\.\.\..+\]\]$/.test(segment)) return "(?:/.*)?";
      if (/^\[\.\.\..+\]$/.test(segment)) return "/.+";
      if (/^\[.+\]$/.test(segment)) return "/[^/]+";
      return segment ? `/${literal(segment)}` : "";
    })
    .join("");

/** Compiles one `matcher` of a Next.js middleware, such as `/admin/:path*` or `/((?!api|_next).*)`. Null when it is not valid. */
export function middlewareMatcher(source: string): RegExp | null {
  let pattern = "";
  let index = 0;
  /** Reads `(...)` with what it nests, and returns what is inside. */
  const group = (): string | null => {
    let depth = 0;
    for (let end = index; end < source.length; end++) {
      if (source[end] === "\\") end++;
      else if (source[end] === "(") depth++;
      else if (source[end] === ")" && --depth === 0) {
        const inside = source.slice(index + 1, end);
        index = end + 1;
        return inside;
      }
    }
    return null;
  };
  while (index < source.length) {
    const named = source.slice(index).match(/^(\/?):(\w+)/);
    const bare = source.slice(index).match(/^(\/?)\(/);
    // `{/old}?` is rare, and reading it as text would be wrong.
    if (source[index] === "{") return null;
    if (source[index] === "\\" && index + 1 < source.length) index++;
    if (!named && !bare) {
      pattern += (source[index] as string).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      index++;
      continue;
    }
    const prefix = (named ?? bare)?.[1] ?? "";
    index += named ? named[0].length : prefix.length;
    let inside = "[^/]+?";
    if (source[index] === "(") {
      const found = group();
      if (found === null) return null;
      inside = found;
    }
    const repeat = /[*+?]/.test(source[index] ?? "") ? source[index++] : "";
    const slash = prefix ? "\\/" : "";
    if (repeat === "*") pattern += `(?:${slash}(?:${inside})(?:\\/(?:${inside}))*)?`;
    else if (repeat === "+") pattern += `${slash}(?:${inside})(?:\\/(?:${inside}))*`;
    else pattern += repeat === "?" ? `(?:${slash}(?:${inside}))?` : `${slash}(?:${inside})`;
  }
  try {
    // Next.js compares letter case: `/Admin` does not cover `/admin`.
    return new RegExp(`^${pattern || "\\/"}\\/?$`);
  } catch {
    return null;
  }
}

/** A pattern that decides which addresses something runs for. Without `isSure`, it also looks at something else, such as a cookie. */
export interface AddressRule {
  matcher: RegExp;
  isSure: boolean;
}

type Segment = string | { holds: "one" | "some" | "any" };
const segmentsOf = (url: string): Segment[] =>
  url
    .split("/")
    .filter((written) => written !== "")
    .map((written) => {
      const segment = bracketSegment(written);
      if (/^\[\[\.\.\./.test(segment)) return { holds: "any" };
      if (/^\[\.\.\./.test(segment)) return { holds: "some" };
      return /[[{:*]/.test(segment) ? { holds: "one" } : segment;
    });
/** Whether one address can belong to both routes. */
function canMeet([a, ...restA]: Segment[], [b, ...restB]: Segment[]): boolean {
  const isMany = (segment: Segment | undefined) => typeof segment === "object" && segment.holds !== "one";
  if (isMany(a) || isMany(b)) return true;
  if (a === undefined || b === undefined) return a === b;
  return (typeof a === "object" || typeof b === "object" || a === b) && canMeet(restA, restB);
}

function ownAddresses(addresses: Addresses, url: string, all: string[]) {
  const segments = segmentsOf(url);
  const others = all.filter((item) => compareSpecificity(item, url) < 0).map(segmentsOf).filter((other) => canMeet(segments, other));
  return addresses.without(addresses.route(segments), others.map((other) => addresses.route(other)));
}

/** Whether something that runs for a part of a route runs for the same part in two versions. When it cannot be told, they differ. */
export function isSameCoverage(url: string, a: Coverage, b: Coverage, all: string[] = []): boolean {
  if (a.when !== b.when) return false;
  const patterns = ({ runs, except }: Coverage) => JSON.stringify([runs, except]);
  if (patterns(a) === patterns(b)) return true;
  const addresses = new Addresses();
  const own = ownAddresses(addresses, url, all);
  return [...new Set([...a.runs, ...b.runs].map((rule) => rule.when))].every((when) => {
    const [first, second] = [a, b].map(({ runs, except }) => {
      const read = (list: string[]) => list.map((item) => addresses.expression(new RegExp(item)));
      return { among: read(runs.filter((rule) => rule.when === when).map((rule) => rule.matches)), except: read(except) };
    }) as [Read, Read];
    return isComplete(first) && isComplete(second) && addresses.isSame(own, first, second) === true;
  });
}
type Expression = NonNullable<ReturnType<Addresses["expression"]>>;
type Read<Item = Expression | null> = { among: Item[]; except: Item[] };
const isComplete = (read: Read): read is Read<Expression> => ![...read.among, ...read.except].includes(null);

/**
 * Whether something runs for a route: for every request it answers, for some of them, or never.
 * `/blog/[slug]` also answers `/blog/public`, so every address counts, not an example. What cannot be settled is `sometimes`.
 * An address that a more precise route of `all` answers, such as `/blog/new`, does not belong to this one.
 */
export function runsFor(addresses: Addresses, rules: AddressRule[], url: string, all: string[] = []): "always" | "sometimes" | "never" {
  const segments = segmentsOf(url);
  const sure = rules.filter((rule) => rule.isSure);
  if (segments.every((segment) => typeof segment === "string")) {
    if (sure.some((rule) => rule.matcher.test(url))) return "always";
    return rules.some((rule) => rule.matcher.test(url)) ? "sometimes" : "never";
  }
  const own = ownAddresses(addresses, url, all);
  const read = (items: AddressRule[]) => {
    const texts = items.map((rule) => addresses.expression(rule.matcher));
    return texts.every((item) => item !== null) ? addresses.share(own, texts) : null;
  };
  if (sure.length > 0 && read(sure) === "all") return "always";
  return read(rules) === "none" ? "never" : "sometimes";
}
