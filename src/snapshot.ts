import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ts } from "ts-morph";
import type { ScanResult } from "./scan/index.js";
import type { AroundRef, Coverage, Edge, Evidence, Framework, RouteHandler, ServiceCategory } from "./types.js";

/**
 * What a version of a project does, request by request, reduced to what two versions are compared on.
 * Nothing here depends on a line number or on the order of the files.
 */
export interface Snapshot {
  requests: RequestSnapshot[];
  /** Every file that was read. */
  files: string[];
  tables: { key: string; app: string; name: string; table: string; fieldCount: number; file: string; line: number }[];
  services: { id: string; label: string; category: ServiceCategory }[];
  /** What the scan did not read, as the map says it. */
  limits: string[];
  /** Whether some routes were seen but could not be shown. */
  hasUnreadRoutes: boolean;
  /** Code of every symbol that runs around a request or checks something, by `file#name`. */
  code: Record<string, string>;
  /** Functions that requests run and that use data themselves. An owner check is often written there. */
  functions: { name: string; key: string; evidence: Evidence; requests: string[] }[];
  /** Next.js Server Actions. They answer requests without having an address. */
  actions: { name: string; key: string; file: string; line: number }[];
}

export type Access = "reads" | "writes" | "uses";
export interface Touched {
  kind: "table" | "service" | "validation" | "host" | "raw-sql";
  /** Key of a table, identifier of a service. */
  key: string;
  name: string;
  access: Access;
  evidence: Evidence;
}
/** Something that runs around a request, such as a guard. */
export interface Surrounding {
  role: AroundRef["role"];
  name: string;
  sometimes: boolean;
  /** Which requests, when the code says it. */
  only?: Coverage;
  evidence: Evidence;
  /** Its code and everything it runs, as keys of `code`. */
  runs: string[];
  /** What it is given where it is put in place, such as `AuthGuard("jwt")`. */
  setup: string;
  /** For a layout: the words of its own code that could be about who may go on. */
  gates?: string[];
  /** For a layout: true when nothing in it seems to decide who may go on, and all of it could be read. */
  onlyDraws?: boolean;
}
/** A function that the request goes through and whose name says that it checks something. */
export interface CheckCall {
  name: string;
  /** Whether the handler calls it itself, or through one other function. */
  isNear: boolean;
  evidence: Evidence;
}
export interface RequestSnapshot {
  app: string;
  method: string;
  url: string;
  label: string;
  framework: Framework | null;
  isPage: boolean;
  isStartUnknown: boolean;
  entry: string;
  file: string;
  line: number;
  /** Hash of the code where it is declared. */
  code: string;
  /** Hash of the code that answers it. */
  body: string;
  /** Keys in `code` of what answers it. */
  bodyKeys: string[];
  /** Whether that code uses data itself. */
  usesData: boolean;
  /** For a page: the words of its own code that could be about who may go on. */
  gates: string[];
  /** Whether something around it, or that it calls, seems to decide who may go on. */
  isGuarded: boolean;
  touches: Touched[];
  around: Surrounding[];
  /** Those that its code leads to, however deep. */
  checks: CheckCall[];
  /** Names of those that what runs around it leads to. */
  checksAround: string[];
  /** Places on its own path that could not be read. None means that an absence can be trusted. */
  unread: number;
  /** The same for what runs around it. */
  unreadAround: number;
}

const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
/** Line ends differ between Windows and what Git stores, which changes nothing. */
const plain = (text: string) => text.replace(/\r\n/g, "\n").trim();
const fileOf = (symbol: string) => symbol.slice(0, symbol.lastIndexOf("#"));
/** Symbols made from a place are named with its line, which moves with every edit above it. */
const withoutPlace = (name: string) => name.replace(/ \(line \d+\)|\s\(\d+\)$/g, "");

/**
 * Names that say that a function decides who may go on. They are only a hint, and the diff says so.
 * `validateEmail` looks at data, and `getSession` often opens a database, so neither counts.
 */
const WHO = "(auth|admin|user|role|permission|access|session|token|login|logged|signed|owner|signature|csrf|tenant|member|scope|api_?key|credential)";
const CHECK = new RegExp(
  [
    `^_*(require|ensure|assert|check|verify|validate|enforce|protect|with|is|has|can|throw_?if|redirect_?if)_?\\w*${WHO}`,
    "^_*(require|protect|guard|authenticate|authori[sz]e|authori[sz]ed|permit|deny|restrict|access_?control)(_|$|[a-z]*$)",
    "^_*(auth|authz|get_?(current|active|logged)_?\\w*(user|admin|member)|current_?\\w*user|rate_?limit(er)?|throttle|csrf\\w*)$",
    "(guard|_auth|auth_?middleware|_?required|permissions?_?checker|role_?checker|rate_?limit(er)?)$",
  ].join("|"),
  "i"
);
/** These limit how a request is made, not who makes it. */
const NOT_ABOUT_WHO = /rate_?limit|throttl|csrf/i;
export const isCheck = (name: string) => CHECK.test(name.split(".").at(-1) as string);

/** Next.js functions that stop a request or read who sends it. */
const STOPS = new Set(["redirect", "permanentRedirect", "forbidden", "unauthorized", "cookies"]);
const ABOUT_WHO = new Set(["auth", "authenticated", "authorized", "session", "user", "admin", "login", "signin", "permission", "permissions", "protected", "guard", "gate"]);
/** Names that code uses. What a page says, its texts and its comments are no names. */
function namesUsed(text: string): string[] {
  const found = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isIdentifier(node) && !(ts.isJsxAttribute(node.parent) && node.parent.name === node) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) found.add(node.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("piece.tsx", text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX));
  return [...found];
}
/**
 * Words of a page or a layout that could be about who may see it. Too many is better than too few:
 * they decide whether a reader is told to look, and never what is said about it.
 */
export const gatesIn = (text: string) =>
  namesUsed(text)
    .filter((word) => STOPS.has(word) || isCheck(word) || word.replace(/([a-z\d])([A-Z])/g, "$1 $2").toLowerCase().split(/[\s_$]+/).some((part) => ABOUT_WHO.has(part)))
    .sort();

/** `A, B` at the top level of a list of arguments. */
function splitArguments(text: string): string[] {
  const found: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let index = 0; index < text.length; index++) {
    const character = text[index] as string;
    if (quote) {
      if (character === "\\") index++;
      else if (character === quote) quote = "";
    } else if (/["'`]/.test(character)) quote = character;
    else if (/[([{]/.test(character)) depth++;
    else if (/[)\]}]/.test(character)) depth--;
    else if (character === "," && depth === 0) {
      found.push(text.slice(start, index));
      start = index + 1;
    }
  }
  return [...found, text.slice(start)].map((item) => item.trim()).filter((item) => item !== "");
}

/** `AuthGuard` in `AuthGuard`, `new AuthGuard("jwt")`, `AuthGuard("jwt")`, `[AuthGuard, Roles]` and `[Depends(AuthGuard)]`. */
function namesIn(text: string): { name: string; setup: string }[] {
  const value = text.trim().replace(/^\.\.\./, "");
  if (value.startsWith("[") && value.endsWith("]")) return splitArguments(value.slice(1, -1)).flatMap(namesIn);
  const injected = value.match(/^(?:\w+\.)*(?:Depends|Security)\(([^]*)\)$/);
  if (injected) {
    const [first = "", ...others] = splitArguments(injected[1] as string);
    return namesIn(first.replace(/^dependency\s*=\s*/, "")).map((item) => ({ ...item, setup: [item.setup, ...others].join(", ") }));
  }
  const loaded = value.match(/^require\(\s*["'`]([^"'`]+)["'`]\s*\)/);
  if (loaded) return [{ name: loaded[1] as string, setup: value }];
  const named = value.match(/^(?:new\s+)?([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*(?=\(|$)/);
  return [{ name: named && !/^(async|function|await)$/.test(named[1] as string) ? (named[1] as string).replace(/\s/g, "") : "inline function", setup: value }];
}

/** Regions are lines of code that put something in place, such as `app.use(auth, limiter)`. Other symbols are what runs. */
const isRegion = (name: string) => /^(use|middleware|router|param) |^(APP_|useGlobal)\w+ | dependencies( \(\d+\))?$|@\w+\(/.test(name);

const USE_SERVER = /^(?:\uFEFF|\s|\/\/.*\n|\/\*[^]*?\*\/)*["']use server["']/;

/** Reads a finished scan. `root` still has to hold the files. */
export function takeSnapshot(scan: ScanResult, root: string): Snapshot {
  const { graph } = scan;
  const texts = new Map<string, string>();
  const textOf = (file: string) => {
    let text = texts.get(file);
    if (text === undefined) texts.set(file, (text = readFileSync(join(root, file), "utf8").replace(file.endsWith(".py") ? /$^/ : /^\uFEFF/, "")));
    return text;
  };
  const pieces = (symbol: string) => (scan.code.get(symbol) ?? []).map(([start, end]) => plain(textOf(fileOf(symbol)).slice(start, end)));
  const symbols = new Map(graph.symbols.map((symbol) => [symbol.id, symbol]));
  const evidenceOf = (symbol: string): Evidence => ({ file: fileOf(symbol), line: symbols.get(symbol)?.line ?? 1 });
  const models = new Map(graph.models.map((model) => [model.id, model]));
  // One package can hold the same tables twice, written for two databases.
  const tableKeys = new Map<string, string>();
  const keysSeen = new Map<string, number>();
  for (const { id, app, name, file } of graph.models) {
    const key = `${app}|${plainName(name)}|${file}`;
    const count = (keysSeen.get(key) ?? 0) + 1;
    keysSeen.set(key, count);
    tableKeys.set(id, count === 1 ? key : `${key}|${count}`);
  }
  const labels = new Map(graph.services.map((service) => [service.id, service.label]));
  const unreadOwners = new Set(graph.unknowns.map((note) => note.owner));

  const code: Record<string, string> = {};
  const keyOf = (symbol: string) => withoutPlace(symbol);
  const codeOf = (symbol: string): string | null => {
    const key = keyOf(symbol);
    if (key in code) return key;
    const written = pieces(symbol);
    if (written.length === 0) return null;
    code[key] = hash(written.join("\n"));
    return key;
  };

  const next = new Map<string, Set<string>>();
  for (const { from, to, state, kind } of graph.edges) {
    if (state === "proven" && to.includes("#") && /^(calls|references|instantiates|reexports)$/.test(kind)) (next.get(from) ?? next.set(from, new Set()).get(from))?.add(to);
  }
  /** What these run, up to three functions away. Further on is the rest of the project, which says little about them. */
  const reachOf = (entries: string[]) => {
    const found = new Set(entries);
    let edge = entries;
    for (let step = 0; step < 3; step++) {
      edge = edge.flatMap((symbol) => [...(next.get(symbol) ?? [])]).filter((symbol) => !found.has(symbol));
      for (const symbol of edge) found.add(symbol);
    }
    return [...found].filter((symbol) => !symbol.endsWith("#<module>") || entries.includes(symbol));
  };
  const runsOf = (entries: string[]) => [...new Set(reachOf(entries).flatMap((symbol) => codeOf(symbol) ?? []))].sort();
  /** A layout draws the page around another, and can also be where a session is asked for. */
  const layout = (entry: string): Surrounding => {
    const gates = gatesIn(pieces(entry).join("\n"));
    const others = reachOf([entry]).filter((symbol) => symbol !== entry);
    const isAsking = others.some((symbol) => isCheck(symbol.slice(symbol.lastIndexOf("#") + 1)) || gatesIn(pieces(symbol).join("\n")).some((word) => STOPS.has(word) || isCheck(word)));
    return { role: "layout", name: fileOf(entry), sometimes: false, evidence: evidenceOf(entry), runs: runsOf([entry]), setup: "", gates, onlyDraws: gates.length === 0 && !isAsking && !behind(entry).isUnread };
  };
  const known = new Map<string, Surrounding[]>();
  const surroundings = ({ entry, role, sometimes = false, only }: AroundRef): Surrounding[] => {
    const id = `${role} ${sometimes} ${entry} ${only ? JSON.stringify(only) : ""}`;
    const found = known.get(id);
    if (found) return found;
    const symbol = entry.slice(entry.lastIndexOf("#") + 1);
    const make = (name: string, setup: string, runs: string[]): Surrounding => ({ role, name, sometimes, ...(only ? { only } : {}), evidence: evidenceOf(entry), runs, setup });
    let result: Surrounding[];
    if (role === "layout") result = [layout(entry)];
    // Next.js knows one such file, whatever its function is called, and `proxy.ts` is its new name.
    else if (role === "middleware" && /^(src\/)?(middleware|proxy)\.[jt]s$/.test(fileOf(entry))) result = [make("middleware", "", runsOf([entry]))];
    else if (!isRegion(symbol)) result = [make(symbol === "default" ? (fileOf(entry).split("/").pop() as string) : symbol, "", runsOf([entry]))];
    else {
      const named = pieces(entry).flatMap((piece) => namesIn(piece));
      const own = keyOf(entry);
      const reached = scan.reachedFrom([entry]);
      result = named.map(({ name, setup }) => {
        const last = name.split(".").at(-1) as string;
        const targets = [...reached].filter((item) => item !== entry && item.slice(item.lastIndexOf("#") + 1) === last);
        // Alone on its line, everything the line leads to is its own.
        const runs = targets.length > 0 ? runsOf(targets) : named.length === 1 ? runsOf([entry]).filter((item) => item !== own) : [];
        return make(name, name === "inline function" ? hash(setup) : setup.replace(/\s+/g, " "), runs);
      });
      if (result.length === 0) result = [make(withoutPlace(symbol), "", runsOf([entry]))];
    }
    known.set(id, result);
    return result;
  };

  // The links of a flow are those that the map draws, which leaves some out when a request goes through a lot of code.
  const ends = new Map<string, Edge[]>();
  for (const edge of graph.edges) if (edge.state === "proven" && /^(reads-model|writes-model|uses-service|uses-validation|fetches-external|raw-sql)$/.test(edge.kind)) (ends.get(edge.from) ?? ends.set(edge.from, []).get(edge.from))?.push(edge);
  const touched = (reached: Set<string>): Touched[] => {
    const found = new Map<string, Touched>();
    const add = (item: Touched) => {
      const id = `${item.kind} ${item.key} ${item.access}`;
      const before = found.get(id);
      if (!before || `${item.evidence.file}:${item.evidence.line}` < `${before.evidence.file}:${before.evidence.line}`) found.set(id, item);
    };
    for (const { to, kind, evidence } of [...reached].flatMap((symbol) => ends.get(symbol) ?? [])) {
      const model = models.get(to);
      if (model && (kind === "reads-model" || kind === "writes-model")) add({ kind: "table", key: tableKeys.get(model.id) as string, name: plainName(model.name), access: kind === "reads-model" ? "reads" : "writes", evidence });
      else if (kind === "uses-service") add({ kind: "service", key: to, name: labels.get(to) ?? to.slice(8), access: "uses", evidence });
      else if (kind === "uses-validation") add({ kind: "validation", key: to, name: to.slice(11), access: "uses", evidence });
      else if (kind === "fetches-external") add({ kind: "host", key: to, name: to.slice(9), access: "uses", evidence });
      else if (kind === "raw-sql") add({ kind: "raw-sql", key: to, name: "raw SQL", access: "uses", evidence });
    }
    return [...found.values()];
  };

  const tests = new Set(graph.files.filter((file) => file.kind === "test").map((file) => file.path));
  const handlers = new Map<string, RouteHandler>();
  const routes = new Map(graph.routes.map((route) => [route.id, route]));
  for (const route of graph.routes) for (const handler of route.handlers) handlers.set(`${route.id} ${handler.method ?? ""}`, handler);
  const checkOf = (symbol: string) => {
    const name = symbol.slice(symbol.lastIndexOf("#") + 1).replace(/\.(constructor|__init__|__call__)$/, "");
    return symbol.includes("#") && isCheck(name) && !isRegion(name) && codeOf(symbol) ? name : null;
  };
  // The same middleware runs around many requests.
  const aroundEntries = new Map<string, { checks: string[]; isUnread: boolean }>();
  const behind = (entry: string) => {
    const reached = aroundEntries.has(entry) ? [] : [...scan.reachedFrom([entry])];
    const found = aroundEntries.get(entry) ?? { checks: reached.flatMap((symbol) => checkOf(symbol) ?? []), isUnread: reached.some((item) => unreadOwners.has(item)) };
    aroundEntries.set(entry, found);
    return found;
  };
  const opensData = (symbol: string) => ends.get(symbol)?.some(({ kind }) => /^(reads-model|writes-model|raw-sql)$/.test(kind)) ?? false;
  const functions = new Map<string, Snapshot["functions"][number]>();
  const authServices = new Set(graph.services.filter(({ category }) => category === "auth").map(({ id }) => id));
  const requests = graph.flows.map((flow): RequestSnapshot => {
    const route = routes.get(flow.routeId);
    const handler = handlers.get(`${flow.routeId} ${flow.method ?? ""}`);
    const around = handler?.around ?? [];
    const entries = handler?.entries ?? [flow.entry];
    const checks = new Map<string, CheckCall>();
    const near = new Set(entries.flatMap((entry) => [...(next.get(entry) ?? [])].flatMap((symbol) => [symbol, ...(next.get(symbol) ?? [])])));
    const reached = scan.reachedFrom(entries);
    for (const symbol of [...near, ...[...reached].sort()]) {
      const name = entries.includes(symbol) ? null : checkOf(symbol);
      if (name && !checks.has(name)) checks.set(name, { name, isNear: near.has(symbol), evidence: evidenceOf(symbol) });
    }
    // `router.get("/", authenticate, limit, handler)`: all but the last run before it.
    const before = route?.framework === "express" ? entries.flatMap((entry) => pieces(entry).slice(0, -1).flatMap(namesIn)) : [];
    const middle = new Set<string>();
    const own = before.map(({ name, setup }): Surrounding => {
      const last = name.split(".").at(-1) as string;
      const targets = [...(next.get(flow.entry) ?? [])].filter((symbol) => symbol.slice(symbol.lastIndexOf("#") + 1).split(".").at(-1) === last);
      for (const target of targets) middle.add(target);
      for (const target of targets) checks.delete(target.slice(target.lastIndexOf("#") + 1));
      return { role: "middleware", name, sometimes: false, evidence: evidenceOf(flow.entry), runs: targets.length > 0 ? runsOf(targets) : [], setup: name === "inline function" ? hash(setup) : setup.replace(/\s+/g, " ") };
    });
    for (const symbol of reached) {
      const name = symbol.slice(symbol.lastIndexOf("#") + 1);
      const key = opensData(symbol) && !isRegion(name) && name !== "<module>" ? codeOf(symbol) : null;
      if (!key) continue;
      const known = functions.get(key) ?? { name, key, evidence: evidenceOf(symbol), requests: [] };
      if (!known.requests.includes(flow.label)) known.requests.push(flow.label);
      functions.set(key, known);
    }
    // `router.get("/", users.list)` says in one line what another function does.
    const answers = route?.framework === "express" ? [...(next.get(flow.entry) ?? [])].filter((symbol) => !middle.has(symbol)).sort() : [];
    const touches = touched(reached);
    const surrounding = [...around.flatMap(surroundings), ...own];
    const checksAround = [...new Set(around.flatMap(({ entry }) => behind(entry).checks))];
    const tellsWho = (name: string) => isCheck(name) && !NOT_ABOUT_WHO.test(name);
    return {
      app: route?.app ?? "",
      method: flow.method ?? "",
      url: route?.url ?? "",
      label: flow.label,
      framework: route?.framework ?? null,
      isPage: route?.kind === "page",
      isStartUnknown: route?.prefixUnknown ?? false,
      entry: withoutPlace(flow.entry),
      ...evidenceOf(flow.entry),
      code: hash(pieces(flow.entry).join("\n")),
      body: hash((route?.framework === "express" ? [...pieces(flow.entry).slice(-1), ...answers.flatMap(pieces).sort()] : pieces(flow.entry)).join("\n")),
      bodyKeys: [flow.entry, ...answers].flatMap((symbol) => codeOf(symbol) ?? []),
      usesData: [flow.entry, ...answers].some(opensData),
      gates: route?.kind === "page" ? gatesIn(pieces(flow.entry).join("\n")) : [],
      isGuarded:
        surrounding.some(({ role, name }) => tellsWho(name) || (role === "guard" && !NOT_ABOUT_WHO.test(name))) ||
        [...checksAround, ...checks.keys(), ...own.flatMap(({ runs }) => runs.map((key) => key.slice(key.lastIndexOf("#") + 1)))].some(tellsWho) ||
        touches.some(({ key }) => authServices.has(key)),
      touches,
      around: surrounding,
      checks: [...checks.values()].sort((a, b) => (a.name < b.name ? -1 : 1)),
      unread: flow.unknowns.length,
      checksAround,
      unreadAround: around.filter(({ entry }) => behind(entry).isUnread).length,
    };
  });

  // `"use server"` at the top of a file makes each of its exports one.
  const actionFiles = new Set(graph.routes.some((route) => route.framework.startsWith("next")) ? graph.files.filter(({ path, kind }) => kind !== "test" && /\.[jt]sx?$/.test(path) && USE_SERVER.test(readFileSync(join(root, path), "utf8"))).map((file) => file.path) : []);
  const actions = graph.symbols.filter((symbol) => symbol.exported && actionFiles.has(symbol.file)).flatMap(({ id, name, file, line }) => {
    const key = codeOf(id);
    return key ? [{ name, key, file, line }] : [];
  });

  return {
    requests,
    files: graph.files.map((file) => file.path),
    functions: [...functions.values()],
    actions,
    // A table that only a test declares is not one of the project.
    tables: graph.models.filter((model) => !tests.has(model.file)).map(({ id, app, name, table, fieldCount, file, line }) => ({ key: tableKeys.get(id) as string, app, name: plainName(name), table, fieldCount, file, line })),
    services: graph.services.map(({ id, label, category }) => ({ id, label, category })),
    limits: graph.project.limits,
    hasUnreadRoutes: graph.project.limits.some((limit) => /\b(not shown|not analysed|not read from here)\b|^No page or API route/.test(limit)),
    code,
  };
}

/** `User` in `User (apps/shop)`. The folder is kept beside it. */
const plainName = (name: string) => name.replace(/ \([^()]*\)$/, "");
