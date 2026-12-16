import type { FileKind, Layer, ModuleNode } from "../types.js";

export function layerFor(kind: FileKind, path: string, isDatabaseClient: boolean): Layer {
  // A seed script creates a client too, but visitors never reach it.
  if (kind === "tooling" || kind === "test" || kind === "config") return "tooling";
  if (isDatabaseClient || kind === "schema") return "data";
  switch (kind) {
    case "page":
    case "layout":
    case "metadata":
    case "special":
    case "component":
      return "interface";
    case "route":
    case "middleware":
      return "api";
    case "logic":
      return /(^|\/)(lib|utils?|helpers?|services?|hooks?|server|actions?)\//.test(path) ? "logic" : "unclassified";
    default:
      return "unclassified";
  }
}

const GENERIC_FOLDERS = new Set(["validations", "validation", "schemas", "schema", "services", "service", "utils", "helpers", "types", "hooks", "actions", "api", "queries"]);

interface Candidate {
  key: string;
  label: string;
  basis: ModuleNode["basis"];
}

/** First URL segment that is not a parameter, e.g. `/blog/[slug]` -> `blog`. */
function featureFromUrlSegments(segments: string[]): string | null {
  for (const segment of segments) {
    if (segment === "api" || segment.startsWith("(") || segment.startsWith("[") || segment.startsWith("@")) continue;
    return segment;
  }
  return null;
}

/**
 * Groups files with deterministic rules only. A file that matches no rule stays
 * "unclassified": a visible gap is more honest than a confident wrong guess.
 */
export function buildModules(files: { path: string; kind: FileKind; layer: Layer }[], appDir: string | null, pagesDir: string | null = null): { modules: ModuleNode[]; moduleOf: Map<string, string> } {
  const stripSrc = (path: string) => path.replace(/^src\//, "");
  const pending: { path: string; layer: Layer; candidate: Candidate | { generic: string; name: string } }[] = [];

  for (const file of files) {
    const path = stripSrc(file.path);
    const parts = path.split("/");
    if (file.layer === "data") {
      pending.push({ path: file.path, layer: file.layer, candidate: { key: "database", label: "Database", basis: "database-client" } });
    } else if (file.kind === "config") {
      pending.push({ path: file.path, layer: file.layer, candidate: { key: "config", label: "Project config", basis: "folder" } });
    } else if (file.kind === "test") {
      pending.push({ path: file.path, layer: file.layer, candidate: { key: "tests", label: "Tests", basis: "folder" } });
    } else if (file.kind === "tooling") {
      pending.push({ path: file.path, layer: file.layer, candidate: { key: "tooling", label: "Scripts & seed", basis: "folder" } });
    } else if (appDir && file.path.startsWith(`${appDir}/`)) {
      const segments = file.path.slice(appDir.length + 1).split("/").slice(0, -1);
      const feature = featureFromUrlSegments(segments);
      if (feature) pending.push({ path: file.path, layer: file.layer, candidate: { key: feature, label: feature, basis: "route" } });
      else if (["page", "layout", "special", "metadata"].includes(file.kind)) pending.push({ path: file.path, layer: file.layer, candidate: { key: "app-shell", label: "App shell", basis: "route" } });
      else pending.push({ path: file.path, layer: file.layer, candidate: { key: "unclassified", label: "Unclassified", basis: "unclassified" } });
    } else if (pagesDir && file.path.startsWith(`${pagesDir}/`)) {
      // In `pages/` the file name is part of the address too: `pages/blog/[slug].tsx`, `pages/about.tsx`.
      const segments = file.path.slice(pagesDir.length + 1).replace(/\.[^./]+$/, "").split("/");
      const feature = featureFromUrlSegments(segments.filter((segment) => segment !== "index" && !segment.startsWith("_")));
      pending.push({ path: file.path, layer: file.layer, candidate: feature ? { key: feature, label: feature, basis: "route" } : { key: "app-shell", label: "App shell", basis: "route" } });
    } else if ((parts[0] === "components" || parts[0] === "lib") && parts.length > 2) {
      const folder = parts[1] as string;
      if (parts[0] === "lib" && GENERIC_FOLDERS.has(folder)) {
        pending.push({ path: file.path, layer: file.layer, candidate: { generic: folder, name: (parts[parts.length - 1] as string).replace(/\.[^.]+$/, "") } });
      } else {
        pending.push({ path: file.path, layer: file.layer, candidate: { key: folder, label: folder, basis: "folder" } });
      }
    } else if (parts[0] === "lib") {
      pending.push({ path: file.path, layer: file.layer, candidate: { generic: "shared-lib", name: (parts[parts.length - 1] as string).replace(/\.[^.]+$/, "") } });
    } else {
      pending.push({ path: file.path, layer: file.layer, candidate: { key: "unclassified", label: "Unclassified", basis: "unclassified" } });
    }
  }

  const concreteKeys = new Set(pending.flatMap((item) => ("key" in item.candidate ? [item.candidate.key] : [])));
  const buckets = new Map<string, ModuleNode & { layers: Layer[] }>();
  const moduleOf = new Map<string, string>();
  for (const item of pending) {
    let candidate: Candidate;
    if ("key" in item.candidate) {
      candidate = item.candidate;
    } else if (concreteKeys.has(item.candidate.name)) {
      // lib/validations/contact.ts joins the `contact` feature because a route of that name exists.
      candidate = { key: item.candidate.name, label: item.candidate.name, basis: "filename" };
    } else {
      candidate = { key: item.candidate.generic, label: item.candidate.generic === "shared-lib" ? "Shared helpers" : item.candidate.generic, basis: "folder" };
    }
    const id = `module:${candidate.key}`;
    const bucket = buckets.get(id) ?? { id, label: candidate.label, layer: "unclassified", files: [], basis: candidate.basis, layers: [] };
    bucket.files.push(item.path);
    bucket.layers.push(item.layer);
    buckets.set(id, bucket);
    moduleOf.set(item.path, id);
  }

  const priority: Layer[] = ["api", "interface", "data", "logic", "tooling", "unclassified"];
  const modules: ModuleNode[] = [...buckets.values()].map(({ layers, ...module }) => ({
    ...module,
    layer: priority.find((layer) => layers.includes(layer)) ?? "unclassified",
    files: module.files.sort(),
  }));
  return { modules: modules.sort((a, b) => a.label.localeCompare(b.label)), moduleOf };
}
