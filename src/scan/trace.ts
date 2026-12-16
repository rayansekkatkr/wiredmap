import { createHash } from "node:crypto";
import type { AroundRef, Edge, EdgeKind, Evidence, Facts, FileNode, Flow, FlowLink, FlowStep, ModelNode, RouteNode, ServiceNode, SymbolNode, UnknownNote } from "../types.js";

/** Holds code that runs when a file is imported. */
export const MODULE_SYMBOL = "<module>";

const TRAVERSED: ReadonlySet<EdgeKind> = new Set(["calls", "renders", "references", "instantiates", "dynamic-import", "side-effect-import", "reexports"]);
const TERMINAL: ReadonlySet<EdgeKind> = new Set(["reads-model", "writes-model", "raw-sql", "uses-service", "uses-validation", "fetches-external"]);

export interface Adjacency {
  outgoing: Map<string, Edge[]>;
  /** Files whose top-level code starts a server. It runs once, so a request does not go through it. */
  startupFiles: Set<string>;
}

export function buildAdjacency(edges: Edge[], startupFiles: Set<string> = new Set()): Adjacency {
  const outgoing = new Map<string, Edge[]>();
  for (const edge of edges) {
    if (edge.state !== "proven") continue;
    const list = outgoing.get(edge.from);
    if (list) list.push(edge);
    else outgoing.set(edge.from, [edge]);
  }
  for (const list of outgoing.values()) list.sort((a, b) => a.evidence.line - b.evidence.line);
  return { outgoing, startupFiles };
}

const fileOf = (symbolId: string) => symbolId.slice(0, symbolId.lastIndexOf("#"));

/**
 * The same links by number instead of by name. A large project has a thousand routes that each go through
 * thousands of functions, and looking every name up again for each of them takes minutes.
 */
interface Indexed {
  names: string[];
  numbers: Map<string, number>;
  outgoing: { edge: Edge; to: number; ends: boolean; leads: boolean; link: FlowLink }[][];
  incoming: number[][];
  /** Where each symbol leads, without what it touches. */
  leads: number[][];
  /** Symbols that read a setting. */
  settings: { number: number; names: string[] }[];
  /** Files by number, and the file of each symbol or -1, to tell quickly which files a request goes through. */
  files: string[];
  fileOf: Int32Array;
  /** The `<module>` that runs when a symbol's file is imported, or -1. */
  moduleOf: Int32Array;
  /** Which search last saw each symbol. */
  seen: Int32Array;
  search: number;
}
const indexes = new WeakMap<Adjacency, Indexed>();
function indexOf(adjacency: Adjacency): Indexed {
  const known = indexes.get(adjacency);
  if (known) return known;
  const names: string[] = [];
  const numbers = new Map<string, number>();
  const numberOf = (name: string) => {
    const found = numbers.get(name);
    if (found !== undefined) return found;
    numbers.set(name, names.length);
    names.push(name);
    return names.length - 1;
  };
  const outgoing: Indexed["outgoing"] = [];
  for (const [from, edges] of adjacency.outgoing) {
    outgoing[numberOf(from)] = edges.map((edge) => ({
      edge,
      to: numberOf(edge.to),
      ends: TERMINAL.has(edge.kind),
      leads: TRAVERSED.has(edge.kind),
      link: { from: edge.from, to: edge.to, kind: edge.kind, state: edge.state, evidence: edge.evidence, ...(edge.detail ? { detail: edge.detail } : {}) },
    }));
  }
  const modules: number[] = [];
  for (let number = 0; number < names.length; number++) {
    const name = names[number] as string;
    const file = name.includes("#") ? fileOf(name) : null;
    modules[number] = file !== null && !adjacency.startupFiles.has(file) ? numberOf(`${file}#${MODULE_SYMBOL}`) : -1;
  }
  const fileNumbers = new Map<string, number>();
  const homes = Int32Array.from(names, (name) => {
    if (!name.includes("#")) return -1;
    const file = fileOf(name);
    if (!fileNumbers.has(file)) fileNumbers.set(file, fileNumbers.size);
    return fileNumbers.get(file) as number;
  });
  const incoming: number[][] = names.map(() => []);
  outgoing.forEach((links, from) => links.forEach(({ to, ends, leads }) => (ends || leads) && (incoming[to] as number[]).push(from)));
  const leads = names.map((_, number) => [...new Set((outgoing[number] ?? []).filter((link) => link.leads).map((link) => link.to))]);
  const settings = outgoing.flatMap((links, number) => {
    const found = links.filter(({ edge }) => edge.kind === "reads-env").map(({ edge }) => edge.to.slice(4));
    return found.length > 0 ? [{ number, names: found }] : [];
  });
  const index: Indexed = { names, numbers, outgoing, incoming, leads, settings, files: [...fileNumbers.keys()], fileOf: homes, moduleOf: Int32Array.from(modules), seen: new Int32Array(names.length), search: 0 };
  indexes.set(adjacency, index);
  return index;
}

/** Importing a file runs its module-level code, so reaching a file reaches `<module>`. */
function reach(entries: string[], adjacency: Adjacency): { numbers: number[]; others: string[] } {
  const index = indexOf(adjacency);
  const search = ++index.search;
  const numbers: number[] = [];
  const others: string[] = [];
  const stack: number[] = [];
  for (const entry of entries) {
    const number = index.numbers.get(entry);
    if (number !== undefined) stack.push(number);
    else {
      // Nothing links from or to this symbol, but its file still runs.
      if (!others.includes(entry)) others.push(entry);
      const home = entry.includes("#") && !adjacency.startupFiles.has(fileOf(entry)) ? `${fileOf(entry)}#${MODULE_SYMBOL}` : null;
      const module = home === null ? undefined : index.numbers.get(home);
      if (module !== undefined) stack.push(module);
      else if (home !== null && !others.includes(home)) others.push(home);
    }
  }
  while (stack.length > 0) {
    const current = stack.pop() as number;
    if (index.seen[current] === search) continue;
    index.seen[current] = search;
    numbers.push(current);
    const module = index.moduleOf[current] as number;
    if (module >= 0 && index.seen[module] !== search) stack.push(module);
    for (const to of index.leads[current] as number[]) if (index.seen[to] !== search) stack.push(to);
  }
  return { numbers, others };
}

export function reachableFrom(entries: string[], adjacency: Adjacency): Set<string> {
  const { numbers, others } = reach(entries, adjacency);
  const { names } = indexOf(adjacency);
  return new Set([...numbers.map((number) => names[number] as string), ...others]);
}

function stepFor(
  id: string,
  symbols: Map<string, SymbolNode>,
  models: Map<string, ModelNode>,
  services: Map<string, ServiceNode>
): FlowStep {
  if (id.startsWith("model:")) {
    const model = models.get(id);
    return { id, type: "model", label: model?.name ?? id.slice(6), file: model?.file, line: model?.line };
  }
  if (id.startsWith("service:")) return { id, type: "service", label: services.get(id)?.label ?? id.slice(8) };
  if (id.startsWith("validation:")) return { id, type: "validation", label: id.slice(11) };
  if (id === "database:raw") return { id, type: "database-raw", label: "Raw SQL" };
  if (id.startsWith("external:")) return { id, type: "external", label: id.slice(9) };
  const symbol = symbols.get(id);
  const name = symbol?.name ?? id.slice(id.lastIndexOf("#") + 1);
  return { id, type: "symbol", label: name === "default" ? (fileOf(id).split("/").pop() ?? name) : name.replace(/^default\./, ""), file: symbol?.file ?? fileOf(id), line: symbol?.line };
}

interface Touches {
  models: Map<string, Set<string>>;
  services: Set<string>;
  externalHosts: Set<string>;
  rawSql: boolean;
  database: boolean;
}

/** Everything outside the code that a set of reached symbols touches. */
function collectTouches(reached: number[], adjacency: Adjacency, services: Map<string, ServiceNode>): Touches {
  const touches: Touches = { models: new Map(), services: new Set(), externalHosts: new Set(), rawSql: false, database: false };
  const index = indexOf(adjacency);
  for (const number of reached) {
    for (const { edge, ends } of index.outgoing[number] ?? []) {
      if (!ends) continue;
      if (edge.kind === "reads-model" || edge.kind === "writes-model") {
        const name = edge.to.slice(6);
        (touches.models.get(name) ?? touches.models.set(name, new Set()).get(name))?.add(edge.detail ?? "");
      } else if (edge.kind === "fetches-external") {
        touches.externalHosts.add(edge.to.slice(9));
      } else if (edge.kind === "raw-sql") {
        touches.rawSql = true;
      } else if (edge.kind === "uses-service") {
        touches.services.add(services.get(edge.to)?.label ?? edge.to);
        if (services.get(edge.to)?.category === "database") touches.database = true;
      }
    }
  }
  if (touches.models.size > 0 || touches.rawSql) touches.database = true;
  return touches;
}

/** Past this many steps, a trace shows the shortest way to each thing it reaches rather than every way. */
const LONGEST_TRACE = 300;
/** Past this many symbols, a request reaches most of the project, and only the shortest ways are worked out. */
const WIDEST_REACH = 4000;

function shortestPaths(index: Indexed, entries: number[]): Set<number> {
  const previous = new Map<number, number>(entries.map((entry) => [entry, -1]));
  const queue = [...entries];
  const kept = new Set<number>();
  const found = new Set<number>();
  for (let at = 0; at < queue.length; at++) {
    const current = queue[at] as number;
    const add = (next: number) => {
      if (previous.has(next)) return;
      previous.set(next, current);
      queue.push(next);
    };
    for (const { to, ends } of index.outgoing[current] ?? []) {
      if (!ends || found.has(to)) continue;
      found.add(to);
      for (let step = current; step !== -1 && !kept.has(step); step = previous.get(step) as number) kept.add(step);
    }
    for (const to of index.leads[current] as number[]) add(to);
    const module = index.moduleOf[current] as number;
    if (module >= 0) add(module);
  }
  return kept;
}

type Surrounding = Flow["around"][number] & { database: boolean; code: Set<string> };

/** The order in which a framework runs what surrounds a request. Those with the same role keep the order of the code. */
const ROLE_ORDER: AroundRef["role"][] = ["middleware", "layout", "guard", "dependency", "interceptor", "pipe"];

interface TraceInput {
  /** Shared by every request, so that each thing is worked out once. */
  surroundings: Map<string, Surrounding>;
  hashes: Map<string, string>;
  stepOf: Map<string, FlowStep>;
  /** Files with a part that could not be read. */
  unreadable: Set<string>;
  /** Requests and links to each route. */
  requests: Map<string, Edge[]>;
  id: string;
  label: string;
  routeId: string;
  method?: string;
  entries: string[];
  /** Methods the route exports, to tell which one a request without a clear method could mean. */
  methods?: string[];
  around: AroundRef[];
  adjacency: Adjacency;
  symbols: Map<string, SymbolNode>;
  models: Map<string, ModelNode>;
  services: Map<string, ServiceNode>;
  unknowns: UnknownNote[];
  routeFile: string;
}

export function traceFlow(input: TraceInput): Flow {
  const { adjacency, entries } = input;
  const index = indexOf(adjacency);
  const { names, outgoing, incoming } = index;
  const { numbers: reached, others } = reach(entries, adjacency);
  const isReached = new Uint8Array(names.length);
  for (const number of reached) isReached[number] = 1;

  // Which reached symbols lead to something outside the code: data, a service or validation.
  const leadsToTerminal = new Uint8Array(names.length);
  let backbone: Iterable<number>;
  let isLong = reached.length > WIDEST_REACH;
  if (!isLong) {
    const stack: number[] = [];
    for (const number of reached) {
      for (const { to, ends } of outgoing[number] ?? []) {
        if (!ends || leadsToTerminal[to]) continue;
        leadsToTerminal[to] = 1;
        stack.push(to);
      }
    }
    while (stack.length > 0) {
      for (const previous of incoming[stack.pop() as number] ?? []) {
        if (!isReached[previous] || leadsToTerminal[previous]) continue;
        leadsToTerminal[previous] = 1;
        stack.push(previous);
      }
    }
  }

  // Keep a readable backbone: everything on the way to a terminal, plus what the
  // entry directly calls in other files, such as email preparation.
  const entryNumbers = entries.flatMap((entry) => index.numbers.get(entry) ?? []);
  const way = isLong ? [] : reached.filter((number) => leadsToTerminal[number]);
  isLong ||= way.length > LONGEST_TRACE;
  if (isLong) {
    backbone = shortestPaths(index, entryNumbers);
    leadsToTerminal.fill(0);
    for (const number of backbone) leadsToTerminal[number] = 1;
  } else backbone = way;
  const kept = new Set<number>([...entryNumbers, ...backbone]);
  const alsoRenders = new Set<string>();
  for (const entry of entryNumbers) {
    for (const { edge, to } of outgoing[entry] ?? []) {
      if (fileOf(edge.to) === fileOf(edge.from) || leadsToTerminal[to]) continue;
      if (edge.kind === "calls" || edge.kind === "instantiates") kept.add(to);
      else if (edge.kind === "renders" || edge.kind === "dynamic-import") alsoRenders.add(edge.to);
    }
  }

  const links: FlowLink[] = [];
  const stepNumbers = new Set<number>(kept);
  for (const number of kept) {
    for (const { to, ends, leads, link } of outgoing[number] ?? []) {
      if (!ends && !(leads && to !== number && kept.has(to))) continue;
      links.push(link);
      stepNumbers.add(to);
    }
  }

  // List steps as they are written: each entry, then what it calls, by line. Branches and parallel calls have no order here.
  const ordered: number[] = isLong ? [...stepNumbers] : [];
  const visited = new Uint8Array(names.length);
  for (const entry of isLong ? [] : entryNumbers) {
    const waiting = [entry];
    while (waiting.length > 0) {
      const current = waiting.pop() as number;
      if (visited[current]) continue;
      visited[current] = 1;
      if (stepNumbers.has(current)) ordered.push(current);
      const next = outgoing[current] ?? [];
      for (let at = next.length - 1; at >= 0; at--) {
        const { to, ends, leads } = next[at] as (typeof next)[number];
        if ((ends || leads) && !visited[to]) waiting.push(to);
      }
    }
  }
  // Drop bare `<module>` steps that lead nowhere: they only appear because a file was imported.
  const steps = [
    ...ordered.filter((number) => leadsToTerminal[number] || !(names[number] as string).endsWith(`#${MODULE_SYMBOL}`)).map((number) => names[number] as string),
    ...entries.filter((entry) => !index.numbers.has(entry) && !entry.endsWith(`#${MODULE_SYMBOL}`)),
  ].map((id) => {
    const known = input.stepOf.get(id);
    if (known) return known;
    const step = stepFor(id, input.symbols, input.models, input.services);
    input.stepOf.set(id, step);
    return step;
  });

  const envVars = new Set<string>();
  for (const { number, names: read } of index.settings) if (isReached[number]) for (const name of read) envVars.add(name);

  // What could not be read in a file can concern any part of it.
  const unreadable = new Set<string>();
  if (input.unreadable.size > 0) {
    for (const id of [...reached.map((number) => names[number] as string), ...others]) {
      const file = id.includes("#") ? fileOf(id) : "";
      if (input.unreadable.has(file)) unreadable.add(file);
    }
  }
  const unknowns = input.unknowns.filter((note) => {
    const number = index.numbers.get(note.owner);
    return (number === undefined ? others.includes(note.owner) : isReached[number] === 1) || (note.reason === "unreadable-code" && unreadable.has(note.file));
  });

  const touches = collectTouches(reached, adjacency, input.services);
  const around = [...input.around].sort((a, b) => ROLE_ORDER.indexOf(a.role) - ROLE_ORDER.indexOf(b.role)).map(({ entry, role, sometimes }) => {
    // The same middleware runs around many routes, so what it reaches is worked out once.
    const key = `${role}|${sometimes ?? false}|${entry}`;
    const known = input.surroundings.get(key);
    if (known) return known;
    const found = reach([entry], adjacency);
    const reachedAround = new Set([...found.numbers.map((number) => names[number] as string), ...found.others]);
    const touched = collectTouches(found.numbers, adjacency, input.services);
    const symbol = input.symbols.get(entry);
    const name = symbol?.name ?? entry.slice(entry.lastIndexOf("#") + 1);
    const item: Surrounding = {
      label: role === "layout" ? fileOf(entry) : name,
      role,
      ...(sometimes ? { sometimes } : {}),
      file: fileOf(entry),
      ...(symbol ? { line: symbol.line } : {}),
      models: [...touched.models.keys()].sort(),
      services: [...touched.services].sort(),
      rawSql: touched.rawSql,
      hasUnknowns: input.unknowns.some((note) => reachedAround.has(note.owner)),
      database: touched.database,
      code: new Set([...reachedAround].filter((id) => id.includes("#")).map(fileOf)),
    };
    input.surroundings.set(key, item);
    return item;
  });

  const passed = new Uint8Array(index.files.length);
  for (const number of reached) if ((index.fileOf[number] as number) >= 0) passed[index.fileOf[number] as number] = 1;
  const code = new Set([...index.files.filter((_, number) => passed[number] === 1), ...others.filter((id) => id.includes("#")).map(fileOf), ...around.flatMap((item) => [...item.code])]);
  const codeHash = createHash("sha256").update([...code].sort().map((file) => `${file}:${input.hashes.get(file) ?? ""}`).join("\n")).digest("hex").slice(0, 16);

  const callers: Evidence[] = [];
  const possibleCallers: Evidence[] = [];
  for (const edge of input.requests.get(input.routeId) ?? []) {
    if (edge.evidence.file === input.routeFile) continue;
    // A request for another method of the same address does not run this code.
    if (input.method && input.method !== "ANY" && edge.method && edge.method !== input.method) continue;
    const methodSettled = !input.method || input.method === "ANY" || edge.method !== undefined || (input.methods?.length ?? 0) <= 1;
    (edge.state === "proven" && methodSettled ? callers : possibleCallers).push(edge.evidence);
  }

  return {
    id: input.id,
    label: input.label,
    routeId: input.routeId,
    ...(input.method ? { method: input.method } : {}),
    entry: entries[0] ?? "",
    steps,
    links,
    codeHash,
    alsoRenders: [...alsoRenders],
    envVars: [...envVars].sort(),
    ...(isLong ? { allSteps: reached.length } : {}),
    unknowns,
    callers,
    possibleCallers,
    around: around.map(({ database: _database, code: _code, ...item }) => item),
    touches: {
      models: [...touches.models].map(([name, ops]) => ({ name, ops: [...ops].sort() })),
      services: [...touches.services].sort(),
      externalHosts: [...touches.externalHosts].sort(),
      rawSql: touches.rawSql,
    },
    databaseFreeConfirmed: !touches.database && unknowns.length === 0 && !around.some((item) => item.database || item.hasUnknowns),
  };
}

export function buildFlows(
  routes: RouteNode[],
  edges: Edge[],
  adjacency: Adjacency,
  symbols: Map<string, SymbolNode>,
  models: Map<string, ModelNode>,
  services: Map<string, ServiceNode>,
  unknowns: UnknownNote[],
  hashes: Map<string, string>
): Flow[] {
  const flows: Flow[] = [];
  const requests = new Map<string, Edge[]>();
  for (const edge of edges) {
    if (edge.kind === "fetches-route" || edge.kind === "links-to-route") (requests.get(edge.to) ?? requests.set(edge.to, []).get(edge.to))?.push(edge);
  }
  const unreadable = new Set(unknowns.filter((note) => note.reason === "unreadable-code").map((note) => note.file));
  const common = { surroundings: new Map<string, Surrounding>(), hashes, stepOf: new Map<string, FlowStep>(), unreadable, requests, adjacency, symbols, models, services, unknowns };
  for (const route of routes) {
    if (route.kind === "metadata") continue;
    for (const { method, entries, file, around } of route.handlers) {
      const name = route.id.slice("route:".length);
      const id = method ? `${method} ${name}` : name;
      // Two servers with the same address are told apart by their folder.
      const label = route.prefixUnknown ? (method ? `${method} ${route.url}` : route.url) : id;
      flows.push(traceFlow({ ...common, id, label, routeId: route.id, ...(method ? { method, methods: route.handlers.map((handler) => handler.method as string) } : {}), entries, around, routeFile: file }));
    }
  }
  const weight = (flow: Flow) => (flow.touches.models.length > 0 || flow.touches.services.length > 0 || flow.touches.externalHosts.length > 0 || flow.touches.rawSql ? 0 : 1);
  return flows.sort((a, b) => weight(a) - weight(b) || a.label.localeCompare(b.label));
}

export function computeFacts(
  files: FileNode[],
  routes: RouteNode[],
  models: ModelNode[],
  edges: Edge[],
  appReached: Set<string>
): Facts {
  // A table behind a possible link is not a lead: the code may well reach it.
  const everyEdge = { outgoing: new Map<string, Edge[]>(), startupFiles: new Set<string>() };
  for (const edge of edges) (everyEdge.outgoing.get(edge.from) ?? everyEdge.outgoing.set(edge.from, []).get(edge.from))?.push(edge);
  const possiblyReached = reachableFrom([...appReached], everyEdge);
  const modelsNotUsedByApp: Facts["modelsNotUsedByApp"] = [];
  // Without any route, "no route reaches it" would be true of every table and say nothing.
  const usersOf = new Map<string, Edge[]>();
  for (const edge of edges) if (edge.state === "proven" && edge.to.startsWith("model:")) (usersOf.get(edge.to) ?? usersOf.set(edge.to, []).get(edge.to))?.push(edge);
  for (const model of routes.length > 0 ? models : []) {
    const users = usersOf.get(model.id) ?? [];
    if (users.some((edge) => possiblyReached.has(edge.from))) continue;
    modelsNotUsedByApp.push({ model: model.name, usedBy: [...new Set(users.map((edge) => edge.evidence.file))].sort() });
  }
  const requests = new Map<string, Edge[]>();
  for (const edge of edges) {
    if (edge.kind === "fetches-route" || edge.kind === "links-to-route") (requests.get(edge.to) ?? requests.set(edge.to, []).get(edge.to))?.push(edge);
  }
  const callsOf = (routeId: string) => {
    const relevant = requests.get(routeId) ?? [];
    return { proven: relevant.filter((edge) => edge.state === "proven"), possible: relevant.filter((edge) => edge.state === "unknown").map((edge) => edge.evidence) };
  };
  const apiRoutesWithoutCaller: Facts["apiRoutesWithoutCaller"] = [];
  const pagesWithoutInboundLink: Facts["pagesWithoutInboundLink"] = [];
  for (const route of routes) {
    if (route.kind === "metadata") continue;
    const { proven, possible } = callsOf(route.id);
    if (proven.some((edge) => edge.evidence.file !== route.file)) continue;
    if (route.kind === "api") apiRoutesWithoutCaller.push({ route: route.url, possibleCallers: possible });
    else pagesWithoutInboundLink.push({ route: route.url, possibleLinks: possible });
  }
  // Nothing in a backend on its own calls its routes, so listing every one would hide the real leads.
  if (!routes.some((route) => route.kind === "page")) apiRoutesWithoutCaller.length = 0;
  return {
    filesWithoutReference: files.filter((file) => file.reach === "none").map((file) => file.path),
    filesOnlyReferenced: files.filter((file) => file.reach === "referenced").map((file) => file.path),
    modelsNotUsedByApp,
    apiRoutesWithoutCaller,
    pagesWithoutInboundLink,
  };
}
