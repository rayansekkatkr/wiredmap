/** The on-disk contract between the scanner, the agent and the viewer. */
export const SCHEMA_VERSION = 1;

export type FileKind =
  | "page"
  | "layout"
  | "route"
  | "metadata"
  | "special"
  | "middleware"
  | "component"
  | "logic"
  | "schema"
  | "tooling"
  | "config"
  | "test"
  | "other";

export type Layer = "interface" | "api" | "logic" | "data" | "external" | "tooling" | "unclassified";

/**
 * Whether a file can be reached from an app entry point.
 * - entry: Next.js loads it by convention
 * - reachable: an entry point leads to it through proven links
 * - referenced: something imports it, but no app entry leads there
 * - none: nothing in the scanned code refers to it
 * "none" never means dead: dynamic loading can hide a caller.
 */
export type Reach = "entry" | "reachable" | "referenced" | "none" | "not-applicable";

export interface FileNode {
  path: string;
  loc: number;
  /** sha256 of the file. Lets explanations go stale visibly when code changes. */
  hash: string;
  kind: FileKind;
  layer: Layer;
  moduleId: string;
  isClient: boolean;
  exports: string[];
  tags: string[];
  reach: Reach;
}

export interface SymbolNode {
  /** `path#name`. `<module>` holds code that runs at import time. */
  id: string;
  file: string;
  name: string;
  line: number;
  exported: boolean;
}

/** One piece of code that runs around a request handler, such as a layout or a middleware. */
export interface AroundRef {
  /** The symbol that runs. */
  entry: string;
  /** `dependency` is what FastAPI's `Depends` runs. A guard can refuse a request, and a pipe checks or converts its data. */
  role: "middleware" | "layout" | "guard" | "dependency" | "interceptor" | "pipe";
  /** True when it only runs for some of the requests to this address. */
  sometimes?: boolean;
  /** Which ones, when the code says it. */
  only?: Coverage;
}

/** The part of the requests to a route that something runs for. */
export interface Coverage {
  /** As the code writes it, such as `/admin/:path*`. */
  written: string;
  /** Regular expressions for the addresses it runs for. `when` is a condition on something else, such as a cookie. */
  runs: { matches: string; when?: string }[];
  /** Regular expressions for the addresses left out. */
  except: string[];
  /** A condition that could not be read as addresses, such as a setting. */
  when?: string;
}

export interface RouteHandler {
  /** An HTTP method, `ANY` when one function answers several, or absent for a page. */
  method?: string;
  entries: string[];
  file: string;
  around: AroundRef[];
}

export type Framework = "next-app-router" | "next-pages-router" | "express" | "nestjs" | "fastapi";

export interface RouteNode {
  /** `route:/users`. When several servers of the project have this address, the others name their folder as well. */
  id: string;
  /** Folder of the server that answers, empty at the root. */
  app: string;
  /** The address as the framework writes it, without route groups, e.g. `/blog/[slug]` or `/users/:id`. */
  url: string;
  framework: Framework;
  kind: "page" | "api" | "metadata";
  file: string;
  methods: string[];
  /** Route groups the file sits in, e.g. `legacy`. Purely descriptive. */
  groups: string[];
  layouts: string[];
  entrySymbols: string[];
  /** What answers a request to this address. A page has one handler, an API route one per method. */
  handlers: RouteHandler[];
  /** True when the start of the address is computed at runtime, or its router is never seen mounted. */
  prefixUnknown?: boolean;
}

export interface ModelNode {
  /** `model:User`. When several services have a table of this name, the others name their folder as well. */
  id: string;
  name: string;
  /** Folder of the package that declares it, empty at the root. */
  app: string;
  table: string;
  fieldCount: number;
  file: string;
  line: number;
}

export type ServiceCategory =
  | "email"
  | "payments"
  | "ai"
  | "auth"
  | "database"
  | "analytics"
  | "storage"
  | "monitoring"
  | "messaging";

export interface ServiceNode {
  id: string;
  pkg: string;
  label: string;
  category: ServiceCategory;
}

export type EdgeKind =
  | "calls"
  | "renders"
  | "references"
  | "instantiates"
  | "dynamic-import"
  | "side-effect-import"
  | "reexports"
  | "wrapped-by"
  | "reads-model"
  | "writes-model"
  | "raw-sql"
  | "uses-service"
  | "uses-validation"
  | "fetches-route"
  | "fetches-external"
  | "links-to-route"
  | "reads-env";

/**
 * proven: read directly from the syntax tree or a framework convention.
 * unknown: the code hints at a link that static analysis cannot confirm.
 * There is deliberately no state for "the AI thinks so": agent text never
 * creates or upgrades a link.
 */
export type EdgeState = "proven" | "unknown";

export interface Evidence {
  file: string;
  line: number;
}

export interface Edge {
  from: string;
  to: string;
  kind: EdgeKind;
  state: EdgeState;
  evidence: Evidence;
  /** The operation or imported name, e.g. `findMany`. Never source text or a value. */
  detail?: string;
  /** HTTP method of a request to a route. Absent when the code does not settle it. */
  method?: string;
}

export type UnknownReason =
  | "dynamic-import"
  | "dynamic-url"
  | "unresolved-import"
  | "dynamic-model-access"
  | "unknown-model"
  | "client-passed"
  | "injected-dependency"
  | "shared-state"
  | "unreadable-code"
  | "raw-sql"
  | "dynamic-navigation"
  | "unsupported-router"
  | "path-mention";

export interface UnknownNote {
  file: string;
  line: number;
  owner: string;
  reason: UnknownReason;
  detail?: string;
}

export interface FlowStep {
  id: string;
  /** Node kind so the viewer can draw it without guessing. */
  type: "symbol" | "model" | "service" | "validation" | "database-raw" | "external";
  label: string;
  file?: string;
  line?: number;
}

export interface FlowLink {
  from: string;
  to: string;
  kind: EdgeKind;
  state: EdgeState;
  evidence: Evidence;
  detail?: string;
}

export interface Flow {
  id: string;
  label: string;
  routeId: string;
  method?: string;
  entry: string;
  steps: FlowStep[];
  links: FlowLink[];
  /** Changes when any file that the request goes through changes, however deep, with what runs around it. */
  codeHash: string;
  /** Components this entry renders that lead to no data or service. */
  alsoRenders: string[];
  envVars: string[];
  unknowns: UnknownNote[];
  /** Proven callers from inside the repository. */
  callers: Evidence[];
  /** What runs around the handler, such as layouts and middleware. It is not part of the handler's own path. */
  around: { label: string; role: AroundRef["role"]; sometimes?: boolean; file: string; line?: number; models: string[]; services: string[]; rawSql: boolean; hasUnknowns: boolean }[];
  /** Places that might call this route but could not be proven. */
  possibleCallers: Evidence[];
  touches: {
    models: { name: string; ops: string[] }[];
    services: string[];
    /** Hosts reached with a literal URL, for APIs called without an SDK. */
    externalHosts: string[];
    rawSql: boolean;
  };
  /**
   * True only if the trace found no database access, nothing in the trace was
   * left unknown, and nothing that runs around it reaches a database or was left unknown.
   * Database means Prisma or a library listed in packages.ts.
   */
  databaseFreeConfirmed: boolean;
  /** Set when `steps` holds only the shortest way to each thing reached, out of this many steps. */
  allSteps?: number;
}

export interface ModuleNode {
  id: string;
  label: string;
  layer: Layer;
  files: string[];
  /** Which deterministic rule grouped these files. */
  basis: "route" | "folder" | "filename" | "database-client" | "unclassified";
}

export interface Facts {
  filesWithoutReference: string[];
  filesOnlyReferenced: string[];
  /** Models no app entry point reaches, and what does use them. */
  modelsNotUsedByApp: { model: string; usedBy: string[] }[];
  /** API routes with no proven caller in the repository. */
  apiRoutesWithoutCaller: { route: string; possibleCallers: Evidence[] }[];
  /** Pages with no proven link pointing at them. */
  pagesWithoutInboundLink: { route: string; possibleLinks: Evidence[] }[];
}

export interface Graph {
  schemaVersion: number;
  tool: { name: string; version: string };
  project: {
    name: string;
    commit: string | null;
    /** `https://github.com/owner/repo`, used for deep links. Never contains credentials. */
    repoUrl: string | null;
    /** Files that differ from `commit`, so their lines may not match it. */
    changedFiles: string[];
    frameworks: Framework[];
    /** Limits that apply to this scan, shown to the reader. */
    limits: string[];
  };
  stats: {
    filesAnalysed: number;
    filesIgnored: number;
    loc: number;
    edgesProven: number;
    /** Notes in `unknowns` plus edges whose state is "unknown". */
    unknowns: number;
    scanMs: number;
  };
  files: FileNode[];
  symbols: SymbolNode[];
  routes: RouteNode[];
  models: ModelNode[];
  services: ServiceNode[];
  edges: Edge[];
  unknowns: UnknownNote[];
  flows: Flow[];
  modules: ModuleNode[];
  facts: Facts;
}

/** What the agent writes. Plain-language text, tied to a hash of the code it was written against. */
export interface Explanations {
  schemaVersion: number;
  language: string;
  generatedBy?: string;
  overview?: string;
  /** Ties the overview to the pages, routes, tables and services the app had when it was written. */
  overviewHash?: string;
  files: Record<string, { hash: string; summary: string }>;
  modules: Record<string, { hash: string; summary: string }>;
  flows: Record<string, { hash: string; summary: string }>;
}
