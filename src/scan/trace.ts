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

/** Importing a file runs its module-level code, so reaching a file reaches `<module>`. */
export function reachableFrom(entries: string[], adjacency: Adjacency): Set<string> {
  const seen = new Set<string>();
  const stack = [...entries];
  const push = (id: string) => {
    if (!seen.has(id)) stack.push(id);
  };
  while (stack.length > 0) {
    const current = stack.pop() as string;
    if (seen.has(current)) continue;
    seen.add(current);
    if (current.includes("#") && !adjacency.startupFiles.has(fileOf(current))) push(`${fileOf(current)}#${MODULE_SYMBOL}`);
    for (const edge of adjacency.outgoing.get(current) ?? []) {
      if (TRAVERSED.has(edge.kind)) push(edge.to);
    }
  }
  return seen;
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
function collectTouches(reached: Set<string>, adjacency: Adjacency, services: Map<string, ServiceNode>): Touches {
  const touches: Touches = { models: new Map(), services: new Set(), externalHosts: new Set(), rawSql: false, database: false };
  for (const id of reached) {
    for (const edge of adjacency.outgoing.get(id) ?? []) {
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

interface TraceInput {
  id: string;
  label: string;
  routeId: string;
  method?: string;
  entries: string[];
  /** Methods the route exports, to tell which one a request without a clear method could mean. */
  methods?: string[];
  around: AroundRef[];
  edges: Edge[];
  adjacency: Adjacency;
  symbols: Map<string, SymbolNode>;
  models: Map<string, ModelNode>;
  services: Map<string, ServiceNode>;
  unknowns: UnknownNote[];
  routeFile: string;
}

export function traceFlow(input: TraceInput): Flow {
  const { adjacency, entries } = input;
  const reached = reachableFrom(entries, adjacency);

  // Which reached symbols lead to something outside the code: data, a service or validation.
  const reverse = new Map<string, string[]>();
  const terminals = new Set<string>();
  for (const id of reached) {
    for (const edge of adjacency.outgoing.get(id) ?? []) {
      if (TERMINAL.has(edge.kind)) {
        terminals.add(edge.to);
        (reverse.get(edge.to) ?? reverse.set(edge.to, []).get(edge.to))?.push(id);
      } else if (TRAVERSED.has(edge.kind)) {
        (reverse.get(edge.to) ?? reverse.set(edge.to, []).get(edge.to))?.push(id);
      }
    }
  }
  const leadsToTerminal = new Set<string>(terminals);
  const stack = [...terminals];
  while (stack.length > 0) {
    const current = stack.pop() as string;
    for (const previous of reverse.get(current) ?? []) {
      if (!leadsToTerminal.has(previous)) {
        leadsToTerminal.add(previous);
        stack.push(previous);
      }
    }
  }

  // Keep a readable backbone: everything on the way to a terminal, plus what the
  // entry directly calls in other files, such as email preparation.
  const kept = new Set<string>(entries);
  const alsoRenders = new Set<string>();
  for (const id of reached) if (leadsToTerminal.has(id)) kept.add(id);
  for (const entry of entries) {
    for (const edge of adjacency.outgoing.get(entry) ?? []) {
      if (fileOf(edge.to) === fileOf(entry) || leadsToTerminal.has(edge.to)) continue;
      if (edge.kind === "calls" || edge.kind === "instantiates") kept.add(edge.to);
      else if (edge.kind === "renders" || edge.kind === "dynamic-import") alsoRenders.add(edge.to);
    }
  }

  const links: FlowLink[] = [];
  for (const id of kept) {
    for (const edge of adjacency.outgoing.get(id) ?? []) {
      if (TERMINAL.has(edge.kind) || (TRAVERSED.has(edge.kind) && kept.has(edge.to) && edge.to !== id)) {
        links.push({ from: edge.from, to: edge.to, kind: edge.kind, state: edge.state, evidence: edge.evidence, ...(edge.detail ? { detail: edge.detail } : {}) });
      }
    }
  }

  const stepIds = new Set<string>([...kept]);
  for (const link of links) stepIds.add(link.to);
  // List steps in the order the code reaches them: each entry, then what it calls, by line.
  const ordered: string[] = [];
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    visited.add(id);
    if (stepIds.has(id)) ordered.push(id);
    for (const edge of adjacency.outgoing.get(id) ?? []) {
      if (TERMINAL.has(edge.kind) || TRAVERSED.has(edge.kind)) visit(edge.to);
    }
  };
  for (const entry of entries) visit(entry);
  // Drop bare `<module>` steps that lead nowhere: they only appear because a file was imported.
  const steps = ordered
    .filter((id) => !id.endsWith(`#${MODULE_SYMBOL}`) || leadsToTerminal.has(id))
    .map((id) => stepFor(id, input.symbols, input.models, input.services));

  const envVars = new Set<string>();
  for (const id of reached) {
    for (const edge of adjacency.outgoing.get(id) ?? []) {
      if (edge.kind === "reads-env") envVars.add(edge.to.slice(4));
    }
  }

  // What could not be read in a file can concern any part of it.
  const filesReached = new Set([...reached].filter((id) => id.includes("#")).map(fileOf));
  const unknowns = input.unknowns.filter((note) => reached.has(note.owner) || (note.reason === "unreadable-code" && filesReached.has(note.file)));

  const touches = collectTouches(reached, adjacency, input.services);
  const around = input.around.map(({ entry, role }) => {
    const reachedAround = reachableFrom([entry], adjacency);
    const found = collectTouches(reachedAround, adjacency, input.services);
    const symbol = input.symbols.get(entry);
    const name = symbol?.name ?? entry.slice(entry.lastIndexOf("#") + 1);
    return {
      label: role === "layout" ? fileOf(entry) : name,
      role,
      file: fileOf(entry),
      ...(symbol ? { line: symbol.line } : {}),
      models: [...found.models.keys()].sort(),
      services: [...found.services].sort(),
      rawSql: found.rawSql,
      hasUnknowns: input.unknowns.some((note) => reachedAround.has(note.owner)),
      database: found.database,
    };
  });

  const callers: Evidence[] = [];
  const possibleCallers: Evidence[] = [];
  for (const edge of input.edges) {
    if (edge.to !== input.routeId || edge.evidence.file === input.routeFile) continue;
    if (edge.kind !== "fetches-route" && edge.kind !== "links-to-route") continue;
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
    alsoRenders: [...alsoRenders],
    envVars: [...envVars].sort(),
    unknowns,
    callers,
    possibleCallers,
    around: around.map(({ database: _database, ...item }) => item),
    touches: {
      models: [...touches.models].map(([name, ops]) => ({ name, ops: [...ops].sort() })),
      services: [...touches.services].sort(),
      externalHosts: [...touches.externalHosts].sort(),
      rawSql: touches.rawSql,
    },
    databaseFreeConfirmed: !touches.database && unknowns.length === 0 && !around.some((item) => item.database),
  };
}

export function buildFlows(
  routes: RouteNode[],
  edges: Edge[],
  adjacency: Adjacency,
  symbols: Map<string, SymbolNode>,
  models: Map<string, ModelNode>,
  services: Map<string, ServiceNode>,
  unknowns: UnknownNote[]
): Flow[] {
  const flows: Flow[] = [];
  const common = { edges, adjacency, symbols, models, services, unknowns };
  for (const route of routes) {
    if (route.kind === "metadata") continue;
    for (const { method, entries, file, around } of route.handlers) {
      const label = method ? `${method} ${route.url}` : route.url;
      const id = method ? `${method} ${route.id.slice("route:".length)}` : label;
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
  for (const model of routes.length > 0 ? models : []) {
    const users = edges.filter((edge) => edge.to === model.id && edge.state === "proven");
    if (users.some((edge) => possiblyReached.has(edge.from))) continue;
    modelsNotUsedByApp.push({ model: model.name, usedBy: [...new Set(users.map((edge) => edge.evidence.file))].sort() });
  }
  const callsOf = (routeId: string) => {
    const relevant = edges.filter((edge) => edge.to === routeId && (edge.kind === "fetches-route" || edge.kind === "links-to-route"));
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
