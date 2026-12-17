import {
  type AroundRef, type Coverage, type Edge, type EdgeKind, type EdgeState, type Evidence, type Facts, type FileKind, type FileNode, type Flow, type FlowLink, type FlowStep, type Framework,
  type Graph, type Layer, type ModelNode, type ModuleNode, type Reach, type RouteHandler, type RouteNode, SCHEMA_VERSION, type ServiceCategory, type ServiceNode, type SymbolNode,
  type UnknownNote, type UnknownReason,
} from "./types.js";

/**
 * Requests share most of their steps and links. Written out in full for each request, a large project
 * gives a file of hundreds of megabytes, so on disk each request only points to shared lists.
 */
const SHARED = ["steps", "links", "unknowns"] as const;
type Shared = (typeof SHARED)[number];

export type PackedGraph = Omit<Graph, "flows"> & {
  flows: (Omit<Flow, Shared> & Record<Shared, number[]>)[];
  flowItems: { [Key in Shared]: Flow[Key] };
};

export function packGraph(graph: Graph): PackedGraph {
  const flowItems: PackedGraph["flowItems"] = { steps: [], links: [], unknowns: [] };
  const places = { steps: new Map<string, number>(), links: new Map<string, number>(), unknowns: new Map<string, number>() };
  const indexOf = (kind: Shared, item: Flow[Shared][number]) => {
    const key = JSON.stringify(item);
    const known = places[kind].get(key);
    if (known !== undefined) return known;
    const index = flowItems[kind].length;
    places[kind].set(key, index);
    (flowItems[kind] as Flow[Shared][number][]).push(item);
    return index;
  };
  const flows = graph.flows.map((flow) => ({
    ...flow,
    steps: flow.steps.map((item) => indexOf("steps", item)),
    links: flow.links.map((item) => indexOf("links", item)),
    unknowns: flow.unknowns.map((item) => indexOf("unknowns", item)),
  }));
  return { ...graph, flows, flowItems };
}

/** Says what is wrong with one value, with the way to it, or returns null. */
type Check = (value: unknown, path: string) => string | null;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const must = (test: (value: unknown) => boolean, wanted: string): Check => (value, path) => (value === undefined ? `"${path}" is missing` : test(value) ? null : `"${path}" is not ${wanted}`);
const text = must((value) => typeof value === "string", "a text");
const flag = must((value) => typeof value === "boolean", "true or false");
const count = must((value) => Number.isInteger(value) && (value as number) >= 0, "a whole number");
const optional = (check: Check): Check => (value, path) => (value === undefined ? null : check(value, path));
const orNull = (check: Check): Check => (value, path) => (value === null ? null : check(value, path));
/** Written as a record so that a name added to the type has to be added here too. */
const oneOf = <Name extends string>(names: Record<Name, true>) => must((value) => typeof value === "string" && Object.hasOwn(names, value), "a value wiredmap knows");
const listOf = (check: Check): Check => (value, path) => {
  if (!Array.isArray(value)) return value === undefined ? `"${path}" is missing` : `"${path}" is not a list`;
  for (const [index, item] of value.entries()) {
    const problem = check(item, `${path}[${index}]`);
    if (problem) return problem;
  }
  return null;
};
/** Every field of `Type` needs a check, so that a field added to it cannot be forgotten. */
const shape = <Type>(fields: { [Key in keyof Required<Type>]: Check }): Check => (value, path) => {
  if (!isObject(value)) return value === undefined ? `"${path}" is missing` : `"${path}" is not an object`;
  for (const [key, check] of Object.entries<Check>(fields)) {
    const problem = check(value[key], path ? `${path}.${key}` : key);
    if (problem) return problem;
  }
  return null;
};

const layer = oneOf<Layer>({ interface: true, api: true, logic: true, data: true, external: true, tooling: true, unclassified: true });
const state = oneOf<EdgeState>({ proven: true, unknown: true });
const framework = oneOf<Framework>({ "next-app-router": true, "next-pages-router": true, express: true, nestjs: true, fastapi: true });
const coverage = shape<Coverage>({ written: text, runs: listOf(shape<Coverage["runs"][number]>({ matches: text, when: optional(text) })), except: listOf(text), when: optional(text) });
const role = oneOf<AroundRef["role"]>({ middleware: true, layout: true, guard: true, dependency: true, interceptor: true, pipe: true });
const edgeKind = oneOf<EdgeKind>({
  calls: true, renders: true, references: true, instantiates: true, "dynamic-import": true, "side-effect-import": true, reexports: true, "wrapped-by": true,
  "reads-model": true, "writes-model": true, "raw-sql": true, "uses-service": true, "uses-validation": true, "fetches-route": true, "fetches-external": true,
  "links-to-route": true, "reads-env": true,
});
const evidence = shape<Evidence>({ file: text, line: count });
const unknownNote = shape<UnknownNote>({
  file: text, line: count, owner: text, detail: optional(text),
  reason: oneOf<UnknownReason>({
    "dynamic-import": true, "dynamic-url": true, "unresolved-import": true, "dynamic-model-access": true, "unknown-model": true, "client-passed": true,
    "injected-dependency": true, "shared-state": true, "unreadable-code": true, "raw-sql": true, "dynamic-navigation": true, "unsupported-router": true, "path-mention": true,
  }),
});
const link = { from: text, to: text, kind: edgeKind, state, evidence, detail: optional(text) };

const packedGraph = shape<PackedGraph>({
  schemaVersion: must((value) => value === SCHEMA_VERSION, `${SCHEMA_VERSION}`),
  tool: shape<Graph["tool"]>({ name: text, version: text }),
  project: shape<Graph["project"]>({ name: text, commit: orNull(text), repoUrl: orNull(text), changedFiles: listOf(text), frameworks: listOf(framework), limits: listOf(text) }),
  stats: shape<Graph["stats"]>({ filesAnalysed: count, filesIgnored: count, loc: count, edgesProven: count, unknowns: count, scanMs: count }),
  files: listOf(shape<FileNode>({
    path: text, loc: count, hash: text, layer, moduleId: text, isClient: flag, exports: listOf(text), tags: listOf(text),
    kind: oneOf<FileKind>({ page: true, layout: true, route: true, metadata: true, special: true, middleware: true, component: true, logic: true, schema: true, tooling: true, config: true, test: true, other: true }),
    reach: oneOf<Reach>({ entry: true, reachable: true, referenced: true, none: true, "not-applicable": true }),
  })),
  symbols: listOf(shape<SymbolNode>({ id: text, file: text, name: text, line: count, exported: flag })),
  routes: listOf(shape<RouteNode>({
    id: text, app: text, url: text, framework, kind: oneOf<RouteNode["kind"]>({ page: true, api: true, metadata: true }), file: text,
    methods: listOf(text), groups: listOf(text), layouts: listOf(text), entrySymbols: listOf(text), prefixUnknown: optional(flag),
    handlers: listOf(shape<RouteHandler>({ method: optional(text), entries: listOf(text), file: text, around: listOf(shape<AroundRef>({ entry: text, role, sometimes: optional(flag), only: optional(coverage) })) })),
  })),
  models: listOf(shape<ModelNode>({ id: text, name: text, app: text, table: text, fieldCount: count, file: text, line: count })),
  services: listOf(shape<ServiceNode>({
    id: text, pkg: text, label: text,
    category: oneOf<ServiceCategory>({ email: true, payments: true, ai: true, auth: true, database: true, analytics: true, storage: true, monitoring: true, messaging: true }),
  })),
  edges: listOf(shape<Edge>({ ...link, method: optional(text) })),
  unknowns: listOf(unknownNote),
  flows: listOf(shape<PackedGraph["flows"][number]>({
    id: text, label: text, routeId: text, method: optional(text), entry: text, steps: listOf(count), links: listOf(count), unknowns: listOf(count), codeHash: text,
    alsoRenders: listOf(text), envVars: listOf(text), callers: listOf(evidence), possibleCallers: listOf(evidence), databaseFreeConfirmed: flag, allSteps: optional(count),
    around: listOf(shape<Flow["around"][number]>({ label: text, role, sometimes: optional(flag), file: text, line: optional(count), models: listOf(text), services: listOf(text), rawSql: flag, hasUnknowns: flag })),
    touches: shape<Flow["touches"]>({ models: listOf(shape<Flow["touches"]["models"][number]>({ name: text, ops: listOf(text) })), services: listOf(text), externalHosts: listOf(text), rawSql: flag }),
  })),
  flowItems: shape<PackedGraph["flowItems"]>({
    steps: listOf(shape<FlowStep>({
      id: text, label: text, file: optional(text), line: optional(count),
      type: oneOf<FlowStep["type"]>({ symbol: true, model: true, service: true, validation: true, "database-raw": true, external: true }),
    })),
    links: listOf(shape<FlowLink>(link)),
    unknowns: listOf(unknownNote),
  }),
  modules: listOf(shape<ModuleNode>({
    id: text, label: text, layer, files: listOf(text),
    basis: oneOf<ModuleNode["basis"]>({ route: true, folder: true, filename: true, "database-client": true, unclassified: true }),
  })),
  facts: shape<Facts>({
    filesWithoutReference: listOf(text),
    filesOnlyReferenced: listOf(text),
    modelsNotUsedByApp: listOf(shape<Facts["modelsNotUsedByApp"][number]>({ model: text, usedBy: listOf(text) })),
    apiRoutesWithoutCaller: listOf(shape<Facts["apiRoutesWithoutCaller"][number]>({ route: text, possibleCallers: listOf(evidence) })),
    pagesWithoutInboundLink: listOf(shape<Facts["pagesWithoutInboundLink"][number]>({ route: text, possibleLinks: listOf(evidence) })),
  }),
});

/** Says what is wrong with a `graph.json` that was cut short or edited, or returns null when all of it can be read. */
export function graphProblem(value: unknown): string | null {
  if (!isObject(value)) return "it does not hold a scan";
  const problem = packedGraph(value, "");
  if (problem) return problem;

  const graph = value as unknown as PackedGraph;
  // Two schemas of a monorepo can each have a `User` table, so tables are left out.
  for (const name of ["files", "routes", "services", "flows", "modules"] as const) {
    const ids = new Set<string>();
    for (const item of graph[name]) {
      const id = "path" in item ? item.path : item.id;
      if (ids.has(id)) return `"${name}" holds "${id}" twice`;
      ids.add(id);
    }
  }
  const files = new Set(graph.files.map((file) => file.path));
  const modules = new Set(graph.modules.map((module) => module.id));
  const routes = new Set(graph.routes.map((route) => route.id));
  for (const file of graph.files) if (!modules.has(file.moduleId)) return `"${file.path}" belongs to a missing group`;
  for (const module of graph.modules) if (module.files.some((path) => !files.has(path))) return `"${module.id}" holds a missing file`;
  for (const step of graph.flowItems.steps) if (step.type === "symbol" && step.file !== undefined && !files.has(step.file)) return `"${step.id}" is in a missing file`;
  for (const flow of graph.flows) {
    if (!routes.has(flow.routeId)) return `"${flow.id}" belongs to a missing route`;
    for (const kind of SHARED) if (flow[kind].some((index) => index >= graph.flowItems[kind].length)) return `"${flow.id}" points to a missing item`;
  }
  return null;
}

export function unpackGraph({ flowItems, ...packed }: PackedGraph): Graph {
  const pick = <Item>(items: Item[], indexes: number[]) => indexes.map((index) => items[index] as Item);
  return {
    ...packed,
    flows: packed.flows.map((flow) => ({ ...flow, steps: pick(flowItems.steps, flow.steps), links: pick(flowItems.links, flow.links), unknowns: pick(flowItems.unknowns, flow.unknowns) })),
  };
}
