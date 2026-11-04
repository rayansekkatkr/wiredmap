import { SCHEMA_VERSION, type Explanations, type Graph } from "./types.js";

export interface ExplainTodo {
  instructions: string;
  language: string;
  overview: boolean;
  files: { path: string; hash: string; kind: string; loc: number; exports: string[] }[];
  modules: { id: string; label: string; layer: string; files: string[] }[];
  flows: { id: string; label: string; steps: string[]; touches: Graph["flows"][number]["touches"] }[];
}

export function emptyExplanations(language: string): Explanations {
  return { schemaVersion: SCHEMA_VERSION, language, files: {}, modules: {}, flows: {} };
}

/** Only flows that do something outside their own file need a written walkthrough. */
function flowNeedsText(flow: Graph["flows"][number]): boolean {
  return flow.links.length > 0 || flow.touches.models.length > 0 || flow.touches.services.length > 0 || flow.touches.externalHosts.length > 0 || flow.touches.rawSql;
}

/** Lists what is missing or stale, so an agent only rereads files that changed. */
export function buildTodo(graph: Graph, existing: Explanations): ExplainTodo {
  const explainable = graph.files.filter((file) => file.kind !== "config");
  return {
    instructions:
      "Read each listed file, then write one or two plain sentences saying what it does for the product, for someone who cannot read code. Describe only what the code shows. Never invent links between files: the map's links come from the scanner. Flow steps are listed in the order the code reaches them. Config files are not listed one by one: describe them together in their group's summary.",
    language: existing.language,
    overview: !existing.overview,
    files: explainable
      .filter((file) => existing.files[file.path]?.hash !== file.hash)
      .map(({ path, hash, kind, loc, exports }) => ({ path, hash, kind, loc, exports })),
    modules: graph.modules.filter((module) => !existing.modules[module.id]).map(({ id, label, layer, files }) => ({ id, label, layer, files })),
    flows: graph.flows
      .filter((flow) => flowNeedsText(flow) && !existing.flows[flow.id])
      .map((flow) => ({ id: flow.id, label: flow.label, steps: flow.steps.map((step) => step.id), touches: flow.touches })),
  };
}

export interface ValidationReport {
  errors: string[];
  stale: string[];
  missing: number;
  /** Explanations with stale and unknown entries removed. Safe to embed. */
  clean: Explanations;
}

const MAX_SUMMARY_LENGTH = 800;
// Agent text is embedded in a shareable page, so anything shaped like a credential is refused.
const SECRET_SHAPES = /(sk_(live|test)_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{16,}|re_[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}|postgres(ql)?:\/\/[^\s]+:[^\s]+@)/;

function checkText(where: string, text: unknown, errors: string[]): text is string {
  if (typeof text !== "string" || text.trim().length === 0) {
    errors.push(`${where}: summary must be non-empty text`);
    return false;
  }
  if (text.length > MAX_SUMMARY_LENGTH) {
    errors.push(`${where}: summary is longer than ${MAX_SUMMARY_LENGTH} characters`);
    return false;
  }
  if (SECRET_SHAPES.test(text)) {
    errors.push(`${where}: summary looks like it contains a credential`);
    return false;
  }
  return true;
}

export function validateExplanations(graph: Graph, input: unknown): ValidationReport {
  const errors: string[] = [];
  const stale: string[] = [];
  const raw = (input ?? {}) as Partial<Explanations>;
  const clean = emptyExplanations(typeof raw.language === "string" ? raw.language : "en");
  if (raw.schemaVersion !== SCHEMA_VERSION) errors.push(`schemaVersion must be ${SCHEMA_VERSION}`);
  if (typeof raw.generatedBy === "string") clean.generatedBy = raw.generatedBy.slice(0, 80);
  if (raw.overview !== undefined && checkText("overview", raw.overview, errors)) clean.overview = raw.overview;

  const fileHash = new Map(graph.files.map((file) => [file.path, file.hash]));
  for (const [path, entry] of Object.entries(raw.files ?? {})) {
    const hash = fileHash.get(path);
    if (hash === undefined) {
      errors.push(`files: "${path}" is not in the scan`);
    } else if (entry?.hash !== hash) {
      stale.push(path);
    } else if (checkText(`files["${path}"]`, entry.summary, errors)) {
      clean.files[path] = { hash, summary: entry.summary };
    }
  }
  const moduleIds = new Set(graph.modules.map((module) => module.id));
  for (const [id, entry] of Object.entries(raw.modules ?? {})) {
    if (!moduleIds.has(id)) errors.push(`modules: "${id}" is not in the scan`);
    else if (checkText(`modules["${id}"]`, entry?.summary, errors)) clean.modules[id] = { summary: entry.summary };
  }
  const flowIds = new Set(graph.flows.map((flow) => flow.id));
  for (const [id, entry] of Object.entries(raw.flows ?? {})) {
    if (!flowIds.has(id)) errors.push(`flows: "${id}" is not in the scan`);
    else if (checkText(`flows["${id}"]`, entry?.summary, errors)) clean.flows[id] = { summary: entry.summary };
  }
  const todo = buildTodo(graph, clean);
  return { errors, stale, missing: todo.files.length + todo.modules.length + todo.flows.length, clean };
}
