import { hashContent } from "./scan/files.js";
import { SECRET_SHAPES } from "./scan/shared.js";
import { SCHEMA_VERSION, type Explanations, type Graph } from "./types.js";

export interface ExplainTodo {
  instructions: string;
  language: string;
  overview: boolean;
  overviewHash: string;
  files: { path: string; hash: string; kind: string; loc: number; exports: string[] }[];
  modules: { id: string; hash: string; label: string; layer: string; files: string[] }[];
  flows: { id: string; hash: string; label: string; steps: string[]; touches: Graph["flows"][number]["touches"] }[];
}

export function emptyExplanations(language: string): Explanations {
  return { schemaVersion: SCHEMA_VERSION, language, files: {}, modules: {}, flows: {} };
}

/** Only flows that do something outside their own file need a written walkthrough. */
function flowNeedsText(flow: Graph["flows"][number]): boolean {
  return flow.links.length > 0 || flow.touches.models.length > 0 || flow.touches.services.length > 0 || flow.touches.externalHosts.length > 0 || flow.touches.rawSql;
}

/**
 * One hash for a group or a request, which changes when any file behind it does. A request also depends on the guards,
 * middleware and layouts around it, and on what it was found to reach. The overview only follows the app's pages,
 * routes and their methods, tables and services, so that fixing a typo does not ask for a new one.
 */
function fingerprints(graph: Graph): { overview: string; modules: Map<string, string>; flows: Map<string, string> } {
  const fileHash = new Map(graph.files.map((file) => [file.path, file.hash]));
  const combine = (paths: Iterable<string>) => hashContent([...new Set(paths)].sort().map((path) => `${path}:${fileHash.get(path) ?? ""}`).join("\n"));
  const overview = [...graph.routes.map((route) => `route:${route.url} ${[...route.methods].sort().join()}`), ...graph.models.map((model) => `model:${model.name}`), ...graph.services.map((service) => `service:${service.label}`)];
  return {
    overview: hashContent([...new Set(overview)].sort().join("\n")),
    modules: new Map(graph.modules.map((module) => [module.id, combine(module.files)])),
    flows: new Map(graph.flows.map((flow) => [flow.id, hashContent([combine([...flow.steps.flatMap((step) => step.file ?? []), ...flow.around.map((item) => item.file)]), flow.codeHash, JSON.stringify(flow.touches), JSON.stringify(flow.around), flow.unknowns.length, flow.allSteps ?? 0].join("\n"))])),
  };
}

/** Lists what is missing or stale, so an agent only rereads files that changed. */
export function buildTodo(graph: Graph, existing: Explanations): ExplainTodo {
  const current = fingerprints(graph);
  const explainable = graph.files.filter((file) => file.kind !== "config");
  return {
    instructions:
      "Copy each hash exactly: it ties the text to this version of the code. Read each listed file, then write one or two plain sentences saying what it does for the product, for someone who cannot read code. Describe only what the code shows. Never invent links between files: the map's links come from the scanner. Flow steps are listed as they are written in the code, from the entry point. That is not always the order they run in: a branch may not run, and calls made together have no order. Only say that one thing happens before another when the code shows it. Config files are not listed one by one: describe them together in their group's summary.",
    language: existing.language,
    overview: !existing.overview || existing.overviewHash !== current.overview,
    overviewHash: current.overview,
    files: explainable
      .filter((file) => existing.files[file.path]?.hash !== file.hash)
      .map(({ path, hash, kind, loc, exports }) => ({ path, hash, kind, loc, exports })),
    modules: graph.modules
      .filter((module) => existing.modules[module.id]?.hash !== current.modules.get(module.id))
      .map(({ id, label, layer, files }) => ({ id, hash: current.modules.get(id) ?? "", label, layer, files })),
    flows: graph.flows
      .filter((flow) => flowNeedsText(flow) && existing.flows[flow.id]?.hash !== current.flows.get(flow.id))
      .map((flow) => ({ id: flow.id, hash: current.flows.get(flow.id) ?? "", label: flow.label, steps: flow.steps.map((step) => step.id), touches: flow.touches })),
  };
}

export interface ValidationReport {
  errors: string[];
  /** Written against an older version of the code. */
  stale: string[];
  /** About something the scan does not contain: a deleted file, or one that never existed. */
  notInScan: string[];
  missing: number;
  /** Explanations with stale and unknown entries removed. Safe to embed. */
  clean: Explanations;
}

const MAX_SUMMARY_LENGTH = 800;

function checkText(where: string, text: unknown, errors: string[]): text is string {
  if (typeof text !== "string" || text.trim().length === 0) {
    errors.push(`${where}: summary must be non-empty text`);
    return false;
  }
  if (text.length > MAX_SUMMARY_LENGTH) {
    errors.push(`${where}: summary is longer than ${MAX_SUMMARY_LENGTH} characters`);
    return false;
  }
  // Agent text is embedded in a shareable page, so anything shaped like a credential is refused.
  if (SECRET_SHAPES.test(text)) {
    errors.push(`${where}: summary looks like it contains a credential`);
    return false;
  }
  return true;
}

export function validateExplanations(graph: Graph, input: unknown): ValidationReport {
  const errors: string[] = [];
  const stale: string[] = [];
  const notInScan: string[] = [];
  const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isObject(input)) errors.push("the file must hold one JSON object");
  const raw = (isObject(input) ? input : {}) as Partial<Explanations>;
  for (const key of ["language", "generatedBy", "overview", "overviewHash"] as const) {
    if (raw[key] !== undefined && typeof raw[key] !== "string") errors.push(`${key} must be text`);
  }
  const clean = emptyExplanations(typeof raw.language === "string" ? raw.language : "en");
  if (isObject(input) && raw.schemaVersion !== SCHEMA_VERSION) errors.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (typeof raw.generatedBy === "string") clean.generatedBy = raw.generatedBy.slice(0, 80);
  const current = fingerprints(graph);
  // An overview written before it had a hash is kept, and the agent is asked to check it.
  if (typeof raw.overview === "string" && raw.overviewHash !== undefined && raw.overviewHash !== current.overview) stale.push("overview");
  else if (typeof raw.overview === "string" && checkText("overview", raw.overview, errors)) {
    clean.overview = raw.overview;
    if (raw.overviewHash !== undefined) clean.overviewHash = raw.overviewHash;
  }

  const sections = [
    { name: "files", hashes: new Map(graph.files.map((file) => [file.path, file.hash])) },
    { name: "modules", hashes: current.modules },
    { name: "flows", hashes: current.flows },
  ] as const;
  for (const { name, hashes } of sections) {
    const section: unknown = raw[name] ?? {};
    if (!isObject(section)) {
      errors.push(`${name} must be an object`);
      continue;
    }
    for (const [id, entry] of Object.entries(section)) {
      const hash = hashes.get(id);
      if (!isObject(entry) || typeof entry.hash !== "string") errors.push(`${name}["${id}"] must be an object with a hash and a summary`);
      else if (hash === undefined) notInScan.push(id);
      else if (entry.hash !== hash) stale.push(id);
      else if (checkText(`${name}["${id}"]`, entry.summary, errors)) clean[name][id] = { hash, summary: entry.summary };
    }
  }
  const todo = buildTodo(graph, clean);
  return { errors, stale, notInScan, missing: todo.files.length + todo.modules.length + todo.flows.length, clean };
}
