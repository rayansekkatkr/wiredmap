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

export function unpackGraph({ flowItems, ...packed }: PackedGraph): Graph {
  const pick = <Item>(items: Item[], indexes: number[]) => indexes.map((index) => items[index] as Item);
  return {
    ...packed,
    flows: packed.flows.map((flow) => ({ ...flow, steps: pick(flowItems.steps, flow.steps), links: pick(flowItems.links, flow.links), unknowns: pick(flowItems.unknowns, flow.unknowns) })),
  };
}
