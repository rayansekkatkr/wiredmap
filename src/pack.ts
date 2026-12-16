import type { Flow, Graph } from "./types.js";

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

/** Says what is wrong with a `graph.json` that was cut short or edited, or returns null when its shape is right. */
export function graphProblem(value: unknown): string | null {
  const isObject = (item: unknown): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item);
  if (!isObject(value)) return "it does not hold a scan";
  for (const key of ["tool", "project", "stats", "facts", "flowItems"]) if (!isObject(value[key])) return `"${key}" is missing`;
  const items = value.flowItems as Record<string, unknown>;
  // What each list holds, with the text every item needs to be drawn.
  const lists: [Record<string, unknown>, string, string[]][] = [
    [value, "files", ["path", "hash", "kind", "layer", "moduleId"]],
    [value, "symbols", ["id", "file"]],
    [value, "routes", ["id", "url", "kind", "file"]],
    [value, "models", ["id", "name"]],
    [value, "services", ["id", "label", "category"]],
    [value, "edges", ["from", "to", "kind", "state"]],
    [value, "unknowns", ["file", "reason"]],
    [value, "flows", ["id", "label", "routeId", "codeHash"]],
    [value, "modules", ["id", "label", "layer"]],
    [items, "steps", ["id", "type", "label"]],
    [items, "links", ["from", "to", "kind", "state"]],
    [items, "unknowns", ["file", "reason"]],
  ];
  for (const [holder, name, texts] of lists) {
    const list = holder[name];
    if (!Array.isArray(list)) return `"${name}" is missing`;
    const bad = list.findIndex((item) => !isObject(item) || texts.some((key) => typeof item[key] !== "string"));
    if (bad !== -1) return `item ${bad + 1} of "${name}" is incomplete`;
  }
  for (const flow of value.flows as Record<string, unknown>[]) {
    for (const kind of SHARED) {
      const size = (items[kind] as unknown[]).length;
      if (!Array.isArray(flow[kind]) || (flow[kind] as unknown[]).some((index) => !Number.isInteger(index) || (index as number) < 0 || (index as number) >= size)) return `"${String(flow.id)}" points to a missing item`;
    }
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
