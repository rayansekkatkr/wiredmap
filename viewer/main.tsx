import dagre from "@dagrejs/dagre";
import { Background, BackgroundVariant, BaseEdge, Controls, EdgeLabelRenderer, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge as FlowEdge, type EdgeProps, type Node as FlowNode, type NodeProps } from "@xyflow/react";
import { StrictMode, useEffect, useMemo, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { unpackGraph, type PackedGraph } from "../src/pack";
import type { Edge, Evidence, Explanations, FileNode, Flow, FlowStep, Graph, Layer, ModuleNode, RouteNode, UnknownNote } from "../src/types";

const graph = unpackGraph(JSON.parse(document.getElementById("wiredmap-graph")?.textContent ?? "{}") as PackedGraph);
const explanations = JSON.parse(document.getElementById("wiredmap-explanations")?.textContent ?? "{}") as Explanations;

const fileByPath = new Map(graph.files.map((file) => [file.path, file]));
const moduleById = new Map(graph.modules.map((module) => [module.id, module]));
const routeById = new Map(graph.routes.map((route) => [route.id, route]));
const modelById = new Map(graph.models.map((model) => [model.id, model]));
const serviceById = new Map(graph.services.map((service) => [service.id, service]));
const flowById = new Map(graph.flows.map((flow) => [flow.id, flow]));

const LAYER_ORDER: Layer[] = ["interface", "api", "logic", "data", "external", "tooling", "unclassified"];
const LAYER_LABEL: Record<Layer, string> = {
  interface: "Screens",
  api: "API routes",
  logic: "App logic",
  data: "Database",
  external: "Outside services",
  tooling: "Scripts & config",
  unclassified: "Unclassified",
};
const LAYER_MEANING: Record<Layer, string> = {
  interface: "What people see: pages, layouts and components.",
  api: "Addresses your app answers on the server.",
  logic: "Shared code that screens and API routes call.",
  data: "The database client, its schema and its tables.",
  external: "Companies and systems your code talks to.",
  tooling: "Code that runs while building or maintaining the app. Visitors never reach it.",
  unclassified: "Files that matched no grouping rule. They are left here on purpose.",
};

const MAP_KINDS = new Set(["calls", "renders", "references", "instantiates", "dynamic-import", "side-effect-import", "reads-model", "writes-model", "raw-sql", "uses-service", "fetches-route", "links-to-route", "fetches-external", "wrapped-by"]);

function fileOfEndpoint(id: string): string | null {
  if (id.startsWith("route:")) return routeById.get(id)?.file ?? null;
  const hash = id.lastIndexOf("#");
  return hash === -1 ? null : id.slice(0, hash);
}

function layerOfEndpoint(id: string): Layer | null {
  if (id.startsWith("model:") || id === "database:raw") return "data";
  if (id.startsWith("service:") || id.startsWith("external:")) return "external";
  const file = fileOfEndpoint(id);
  return file ? (fileByPath.get(file)?.layer ?? null) : null;
}

function terminalLabel(id: string): string {
  if (id.startsWith("model:")) return modelById.get(id)?.name ?? id.slice(6);
  if (id.startsWith("service:")) return serviceById.get(id)?.label ?? id.slice(8);
  if (id === "database:raw") return "Raw SQL";
  if (id.startsWith("external:")) return id.slice(9);
  return id;
}

const changedFiles = new Set(graph.project.changedFiles);

function sourceLink(file: string, line?: number): string | null {
  const { repoUrl, commit } = graph.project;
  // A link to the commit would show other code than what was scanned.
  if (!repoUrl || !commit || changedFiles.has(file)) return null;
  const path = file.split("/").map(encodeURIComponent).join("/");
  return `${repoUrl}/blob/${commit}/${path}${line ? `#L${line}` : ""}`;
}

function SourceRef({ evidence }: { evidence: Evidence }) {
  const text = `${evidence.file}:${evidence.line}`;
  const href = sourceLink(evidence.file, evidence.line);
  return href ? (
    <a className="code" href={href} target="_blank" rel="noreferrer noopener">
      {text}
    </a>
  ) : (
    <code>{text}</code>
  );
}

function shortFile(path: string): string {
  const parts = path.split("/");
  const name = parts.pop() ?? path;
  return /^(page|route|layout)\.[jt]sx?$/.test(name) && parts.length > 0 ? `${parts.slice(-1)[0]}/${name}` : name;
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function kindVerb(edge: Pick<Edge, "kind" | "detail">): string {
  switch (edge.kind) {
    case "calls":
      return edge.detail ? `calls ${edge.detail}` : "calls";
    case "renders":
      return "renders";
    case "reads-model":
      return `reads with ${edge.detail}`;
    case "writes-model":
      return `writes with ${edge.detail}`;
    case "raw-sql":
      return `runs ${edge.detail}`;
    case "uses-service":
      return "uses";
    case "uses-validation":
      return "validates with";
    case "fetches-route":
      return "requests";
    case "links-to-route":
      return "links to";
    case "fetches-external":
      return "requests";
    case "wrapped-by":
      return "wrapped by";
    case "instantiates":
      return "creates";
    case "dynamic-import":
      return "loads on demand";
    default:
      return "uses";
  }
}

// ---------- Drawing ----------

interface BlockData extends Record<string, unknown> {
  title: string;
  sub?: string;
  wire: string;
  code?: boolean;
  ghost?: boolean;
  selected?: boolean;
  vertical?: boolean;
  onOpen: () => void;
}

function BlockNode({ data }: NodeProps<FlowNode<BlockData>>) {
  return (
    <div className={`block wire-${data.wire}${data.ghost ? " is-ghost" : ""}${data.selected ? " is-selected" : ""}`}>
      <Handle className="pin-hidden" type="target" position={data.vertical ? Position.Top : Position.Left} isConnectable={false} />
      <div className={`title${data.code ? " is-code" : ""}`}>{data.title}</div>
      {data.sub ? <div className="sub">{data.sub}</div> : null}
      <Handle className="pin-hidden" type="source" position={data.vertical ? Position.Bottom : Position.Right} isConnectable={false} />
    </div>
  );
}
const nodeTypes = { block: BlockNode };

interface WireData extends Record<string, unknown> {
  points: { x: number; y: number }[];
  label?: string;
  labelAt?: { x: number; y: number };
  wire: string;
}

/** Follows the route the layout computed, so a wire goes around blocks instead of behind them. */
function roundedPath(points: { x: number; y: number }[]): string {
  const [first, ...rest] = points;
  if (!first) return "";
  let path = `M ${first.x} ${first.y}`;
  for (let index = 0; index < rest.length; index++) {
    const point = rest[index] as { x: number; y: number };
    const next = rest[index + 1];
    if (!next) {
      path += ` L ${point.x} ${point.y}`;
    } else {
      // Curve through each waypoint, using midpoints as the ends of each curve.
      path += ` Q ${point.x} ${point.y} ${(point.x + next.x) / 2} ${(point.y + next.y) / 2}`;
    }
  }
  return path;
}

function WireEdge({ data, style, markerEnd }: EdgeProps<FlowEdge<WireData>>) {
  if (!data) return null;
  return (
    <>
      <BaseEdge path={roundedPath(data.points)} style={style} markerEnd={markerEnd} />
      {data.label && data.labelAt ? (
        <EdgeLabelRenderer>
          <div className={`wire-tag wire-${data.wire}`} style={{ transform: `translate(-50%, -50%) translate(${data.labelAt.x}px, ${data.labelAt.y}px)` }}>
            {data.label}
          </div>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
}
const edgeTypes = { wire: WireEdge };

const tagWidth = (label?: string) => (label ? label.length * 6.6 + 14 : 0);

interface Sketch {
  nodes: { id: string; title: string; sub?: string; wire: string; code?: boolean; ghost?: boolean; onOpen: () => void; selected?: boolean; width?: number; height?: number }[];
  edges: { id: string; from: string; to: string; label?: string; unknown?: boolean; wire: string; layoutReversed?: boolean }[];
  /** Set when weaker connections were left out of the drawing. */
  omitted?: { shown: number; total: number };
}

function runLayout(sketch: Sketch, vertical: boolean) {
  const layout = new dagre.graphlib.Graph();
  layout.setGraph({ rankdir: vertical ? "TB" : "LR", nodesep: vertical ? 24 : 18, ranksep: vertical ? 56 : 92, marginx: 8, marginy: 8 });
  layout.setDefaultEdgeLabel(() => ({}));
  for (const node of sketch.nodes) layout.setNode(node.id, { width: node.width ?? 210, height: node.height ?? (node.sub ? 62 : 44) });
  for (const edge of sketch.edges) {
    const size = { width: tagWidth(edge.label), height: edge.label ? 20 : 0, labelpos: "c" };
    if (edge.layoutReversed) layout.setEdge(edge.to, edge.from, size);
    else layout.setEdge(edge.from, edge.to, size);
  }
  dagre.layout(layout);
  return layout;
}

function layOut(sketch: Sketch, room: { width: number; height: number }): { nodes: FlowNode<BlockData>[]; edges: FlowEdge[] } {
  // Draw in whichever direction leaves the text largest in the space available.
  const scaleOf = (candidate: ReturnType<typeof runLayout>) => {
    const box = candidate.graph();
    return Math.min(room.width / (box.width ?? 1), room.height / (box.height ?? 1));
  };
  const down = runLayout(sketch, true);
  const across = runLayout(sketch, false);
  const vertical = scaleOf(down) >= scaleOf(across);
  const layout = vertical ? down : across;
  return {
    nodes: sketch.nodes.map((node) => {
      const box = layout.node(node.id);
      const width = node.width ?? 210;
      const height = node.height ?? (node.sub ? 62 : 44);
      return {
        id: node.id,
        type: "block",
        position: { x: box.x - width / 2, y: box.y - height / 2 },
        style: { width, height },
        draggable: false,
        connectable: false,
        data: { title: node.title, sub: node.sub, wire: node.wire, code: node.code, ghost: node.ghost, selected: node.selected, vertical, onOpen: node.onOpen },
      };
    }),
    edges: sketch.edges.map((edge) => {
      const stroke = `var(--wire-${edge.wire})`;
      const route = edge.layoutReversed ? layout.edge(edge.to, edge.from) : layout.edge(edge.from, edge.to);
      const points = edge.layoutReversed ? [...(route?.points ?? [])].reverse() : (route?.points ?? []);
      return {
        id: edge.id,
        source: edge.from,
        target: edge.to,
        type: "wire",
        data: { points, label: edge.label, labelAt: route?.x !== undefined ? { x: route.x, y: route.y as number } : undefined, wire: edge.wire },
        style: { stroke, strokeWidth: 1.6, ...(edge.unknown ? { strokeDasharray: "5 4" } : {}) },
        markerEnd: { type: MarkerType.ArrowClosed, color: stroke, width: 16, height: 16 },
      };
    }),
  };
}

function FitOnChange({ token }: { token: string }) {
  const flow = useReactFlow();
  useEffect(() => {
    const timer = window.setTimeout(() => void flow.fitView({ padding: 0.08, maxZoom: 1.05, duration: 0 }), 20);
    return () => window.clearTimeout(timer);
  }, [token, flow]);
  return null;
}

function measureRoom() {
  const width = window.innerWidth;
  if (width < 760) return { width: width - 34, height: window.innerHeight * 0.5 };
  if (width < 1180) return { width: width - 270, height: window.innerHeight * 0.55 };
  return { width: width - 660, height: window.innerHeight - 170 };
}

function Board({ sketch, token }: { sketch: Sketch; token: string }) {
  const [room, setRoom] = useState(measureRoom);
  useEffect(() => {
    const onResize = () => setRoom(measureRoom());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const drawn = useMemo(() => layOut(sketch, room), [sketch, room]);
  return (
    <ReactFlowProvider>
      <ReactFlow
        nodes={drawn.nodes}
        edges={drawn.edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        onNodeClick={(_, node) => (node.data as BlockData).onOpen()}
        fitView
        fitViewOptions={{ padding: 0.08, maxZoom: 1.05 }}
        minZoom={0.15}
        maxZoom={1.6}
        nodesConnectable={false}
        proOptions={{ hideAttribution: true }}
        aria-label="Architecture drawing"
      >
        <Background variant={BackgroundVariant.Dots} gap={18} size={1.2} color="var(--grid)" />
        <Controls showInteractive={false} />
        <FitOnChange token={`${token}:${room.width}:${room.height}`} />
      </ReactFlow>
    </ReactFlowProvider>
  );
}

// ---------- Aggregation ----------

interface Bundle {
  from: string;
  to: string;
  count: number;
  proven: boolean;
  edges: Edge[];
}

function aggregate(keyOf: (endpoint: string) => string | null): Bundle[] {
  const bundles = new Map<string, Bundle>();
  for (const edge of graph.edges) {
    if (!MAP_KINDS.has(edge.kind)) continue;
    const from = keyOf(edge.from);
    const to = keyOf(edge.to);
    if (!from || !to || from === to) continue;
    const key = `${from}\u0000${to}`;
    const bundle = bundles.get(key) ?? { from, to, count: 0, proven: false, edges: [] };
    bundle.count++;
    bundle.proven = bundle.proven || edge.state === "proven";
    bundle.edges.push(edge);
    bundles.set(key, bundle);
  }
  return [...bundles.values()];
}

type View = { type: "map"; layer?: Layer; module?: string } | { type: "flow"; id: string };
type Selection = { type: "file"; path: string } | { type: "terminal"; id: string } | { type: "step"; id: string } | null;

function bundleLabel(bundle: Bundle): string {
  const [first] = bundle.edges;
  if (bundle.edges.length === 1 && first) return kindVerb(first);
  return plural(bundle.count, "link");
}

function terminalWire(id: string): string {
  return id.startsWith("model:") || id === "database:raw" ? "data" : "external";
}

/** As many names as fit in a block, and how many are left. */
function namesThatFit(names: string[], room: number): string {
  let shown = 0;
  for (let length = 0; shown < names.length; shown++) {
    length += (names[shown] as string).length + 2;
    if (length > room && shown > 0) break;
  }
  return shown === names.length ? names.join(", ") : `${names.slice(0, shown).join(", ")} and ${names.length - shown} more`;
}

function applicationSketch(go: (view: View) => void): Sketch {
  const bundles = aggregate(layerOfEndpoint);
  const used = new Set(LAYER_ORDER.filter((layer) => {
    if (layer === "external") return graph.services.length > 0 || bundles.some((b) => b.to === "external");
    if (layer === "data") return graph.models.length > 0 || graph.modules.some((m) => m.layer === "data");
    return graph.modules.some((module) => module.layer === layer);
  }));
  return {
    nodes: [...used].map((layer) => {
      const modules = graph.modules.filter((module) => module.layer === layer);
      const fileCount = graph.files.filter((file) => file.layer === layer).length;
      let sub = plural(fileCount, "file");
      if (layer === "external") sub = namesThatFit(graph.services.map((service) => service.label), 48) || "None found";
      if (layer === "data" && graph.models.length) sub = `${plural(graph.models.length, "table")}: ${namesThatFit(graph.models.map((model) => model.name), 38)}`;
      else if (modules.length) sub = `${plural(fileCount, "file")} in ${plural(modules.length, "group")}`;
      return { id: layer, title: LAYER_LABEL[layer], sub, wire: layer, width: 230, height: 72, onOpen: () => go({ type: "map", layer }) };
    }),
    edges: bundles
      .filter((bundle) => used.has(bundle.from as Layer) && used.has(bundle.to as Layer))
      // Scripts mention routes constantly. At this zoom only what they prove is worth a wire.
      .filter((bundle) => bundle.from !== "tooling" || bundle.proven)
      .map((bundle) => ({
        id: `${bundle.from}>${bundle.to}`,
        from: bundle.from,
        to: bundle.to,
        label: plural(bundle.edges.filter((edge) => edge.state === "proven").length || bundle.count, "link"),
        unknown: !bundle.proven,
        wire: bundle.from,
        layoutReversed: bundle.from === "tooling",
      })),
  };
}

const MAX_BLOCKS = 10;

const isTerminal = (id: string) => id.startsWith("model:") || id === "database:raw" || id.startsWith("service:") || id.startsWith("external:");

/** Tags name what touches data or a service. Elsewhere a count is enough, and one link needs no tag. */
function quietLabel(bundle: Bundle): string | undefined {
  if (isTerminal(bundle.to)) return bundleLabel(bundle);
  return bundle.count > 1 ? plural(bundle.count, "link") : undefined;
}

/**
 * A drawing with every connection is unreadable past a few blocks. Keep each block's
 * strongest wires, and tell the reader how many were left out so nothing looks absent.
 */
function strongest(bundles: Bundle[], blockCount: number): { kept: Bundle[]; total: number } {
  const limit = Math.ceil(blockCount * 1.4);
  const kept: Bundle[] = [];
  const out = new Map<string, number>();
  const into = new Map<string, number>();
  const accept = (bundle: Bundle) => {
    kept.push(bundle);
    out.set(bundle.from, (out.get(bundle.from) ?? 0) + 1);
    into.set(bundle.to, (into.get(bundle.to) ?? 0) + 1);
  };
  const ordered = [...bundles].sort((a, b) => b.count - a.count);
  for (const bundle of ordered) if (isTerminal(bundle.to)) accept(bundle);
  for (const bundle of ordered) {
    if (isTerminal(bundle.to) || kept.length >= limit) continue;
    if ((out.get(bundle.from) ?? 0) < 2 && (into.get(bundle.to) ?? 0) < 3) accept(bundle);
  }
  // Every block keeps at least one wire, so nothing looks disconnected when it is not.
  const connected = new Set(kept.flatMap((bundle) => [bundle.from, bundle.to]));
  for (const bundle of ordered) {
    if (kept.includes(bundle) || (connected.has(bundle.from) && connected.has(bundle.to))) continue;
    kept.push(bundle);
    connected.add(bundle.from);
    connected.add(bundle.to);
  }
  return { kept, total: bundles.length };
}

function degreeOf(key: (endpoint: string) => string | null): Map<string, number> {
  const degree = new Map<string, number>();
  for (const bundle of aggregate(key)) {
    if (!bundle.proven) continue;
    degree.set(bundle.from, (degree.get(bundle.from) ?? 0) + bundle.count);
    degree.set(bundle.to, (degree.get(bundle.to) ?? 0) + bundle.count);
  }
  return degree;
}

function wireOfKey(key: string): string {
  if (key.startsWith("layer:")) return key.slice(6);
  if (isTerminal(key)) return terminalWire(key);
  return moduleById.get(key)?.layer ?? fileByPath.get(key)?.layer ?? "unclassified";
}

function layerSketch(layer: Layer, go: (view: View) => void, select: (selection: Selection) => void, selection: Selection): Sketch {
  const modules = graph.modules.filter((module) => module.layer === layer);
  const moduleKey = (endpoint: string) => {
    const file = fileOfEndpoint(endpoint);
    return file ? (fileByPath.get(file)?.moduleId ?? null) : null;
  };
  const degree = degreeOf(moduleKey);
  const ranked = [...modules].sort((a, b) => b.files.length + (degree.get(b.id) ?? 0) - (a.files.length + (degree.get(a.id) ?? 0)));
  const shown = new Set((ranked.length > MAX_BLOCKS ? ranked.slice(0, MAX_BLOCKS - 1) : ranked).map((module) => module.id));
  const hiddenCount = ranked.length - shown.size;
  const moreKey = `more:${layer}`;
  const keyOf = (endpoint: string): string | null => {
    if (isTerminal(endpoint)) return layer === "data" || layer === "external" ? endpoint : `layer:${terminalWire(endpoint)}`;
    const id = moduleKey(endpoint);
    const module = id ? moduleById.get(id) : undefined;
    if (!module) return null;
    if (module.layer !== layer) return `layer:${module.layer}`;
    return shown.has(module.id) ? module.id : moreKey;
  };
  const focus = new Set<string>(shown);
  if (hiddenCount > 0) focus.add(moreKey);
  if (layer === "data") {
    for (const model of graph.models) focus.add(model.id);
    if (graph.edges.some((edge) => edge.to === "database:raw")) focus.add("database:raw");
  }
  if (layer === "external") {
    for (const service of graph.services) focus.add(service.id);
    for (const edge of graph.edges) if (edge.to.startsWith("external:")) focus.add(edge.to);
  }
  const allBundles = aggregate(keyOf).filter((bundle) => bundle.proven && (focus.has(bundle.from) || focus.has(bundle.to)));
  const ids = new Set(focus);
  for (const bundle of allBundles) {
    ids.add(bundle.from);
    ids.add(bundle.to);
  }
  const { kept: bundles, total } = strongest(allBundles, ids.size);
  return {
    omitted: bundles.length < total ? { shown: bundles.length, total } : undefined,
    nodes: [...ids].map((id) => {
      if (id === moreKey) return { id, title: `${hiddenCount} smaller groups`, sub: "Listed on the right", wire: layer, onOpen: () => undefined };
      if (id.startsWith("layer:")) {
        const other = id.slice(6) as Layer;
        return { id, title: LAYER_LABEL[other], wire: other, ghost: true, onOpen: () => go({ type: "map", layer: other }) };
      }
      const module = moduleById.get(id);
      if (module) return { id, title: module.label, sub: plural(module.files.length, "file"), wire: module.layer, onOpen: () => go({ type: "map", layer: module.layer, module: id }) };
      return { id, title: terminalLabel(id), sub: id.startsWith("model:") ? "Table" : id.startsWith("service:") ? serviceById.get(id)?.category : undefined, wire: terminalWire(id), selected: selection?.type === "terminal" && selection.id === id, onOpen: () => select({ type: "terminal", id }) };
    }),
    edges: bundles.map((bundle) => ({ id: `${bundle.from}>${bundle.to}`, from: bundle.from, to: bundle.to, label: quietLabel(bundle), wire: bundle.from === moreKey ? layer : wireOfKey(bundle.from) })),
  };
}

function moduleSketch(moduleId: string, go: (view: View) => void, select: (selection: Selection) => void, selection: Selection): Sketch {
  const module = moduleById.get(moduleId);
  const members = new Set(module?.files ?? []);
  const fileKey = (endpoint: string) => fileOfEndpoint(endpoint);
  const degree = degreeOf(fileKey);
  const ranked = [...members].sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0));
  const shownFiles = new Set(ranked.length > MAX_BLOCKS + 2 ? ranked.slice(0, MAX_BLOCKS + 1) : ranked);
  const hiddenFiles = members.size - shownFiles.size;
  const moreFiles = "more:files";

  // Neighbours appear as whole groups: the question here is what this group connects to.
  const neighbourKey = (endpoint: string): string | null => {
    if (isTerminal(endpoint)) return endpoint;
    const file = fileOfEndpoint(endpoint);
    if (!file) return null;
    if (members.has(file)) return shownFiles.has(file) ? file : moreFiles;
    return fileByPath.get(file)?.moduleId ?? null;
  };
  const bundles = aggregate(neighbourKey).filter((bundle) => {
    const memberEnds = [bundle.from, bundle.to].filter((key) => shownFiles.has(key) || key === moreFiles).length;
    return memberEnds === 2 || (memberEnds === 1 && bundle.proven);
  });
  const neighbours = new Map<string, number>();
  for (const bundle of bundles) {
    for (const key of [bundle.from, bundle.to]) {
      if (key.startsWith("module:")) neighbours.set(key, (neighbours.get(key) ?? 0) + bundle.count);
    }
  }
  const shownNeighbours = new Set([...neighbours].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([key]) => key));
  const moreNeighbours = "more:neighbours";
  const hiddenNeighbours = neighbours.size - shownNeighbours.size;
  const remap = (key: string) => (key.startsWith("module:") && !shownNeighbours.has(key) ? moreNeighbours : key);
  const merged = new Map<string, Bundle>();
  for (const bundle of bundles) {
    const from = remap(bundle.from);
    const to = remap(bundle.to);
    const key = `${from}>${to}`;
    const existing = merged.get(key);
    if (existing) {
      existing.count += bundle.count;
      existing.proven = existing.proven || bundle.proven;
      existing.edges.push(...bundle.edges);
    } else {
      merged.set(key, { ...bundle, from, to, edges: [...bundle.edges] });
    }
  }
  const ids = new Set<string>(shownFiles);
  if (hiddenFiles > 0) ids.add(moreFiles);
  for (const bundle of merged.values()) {
    ids.add(bundle.from);
    ids.add(bundle.to);
  }
  const { kept, total } = strongest([...merged.values()], ids.size);
  return {
    omitted: kept.length < total ? { shown: kept.length, total } : undefined,
    nodes: [...ids].map((id) => {
      if (id === moreFiles) return { id, title: `${hiddenFiles} more files`, sub: "Listed on the right", wire: module?.layer ?? "unclassified", onOpen: () => undefined };
      if (id === moreNeighbours) return { id, title: `${hiddenNeighbours} other groups`, wire: "unclassified", ghost: true, onOpen: () => undefined };
      const file = fileByPath.get(id);
      if (file) return { id, title: shortFile(id), sub: file.isClient ? "Runs in the browser" : undefined, code: true, wire: file.layer, selected: selection?.type === "file" && selection.path === id, onOpen: () => select({ type: "file", path: id }) };
      const neighbour = moduleById.get(id);
      if (neighbour) return { id, title: neighbour.label, sub: `Group, ${plural(neighbour.files.length, "file")}`, wire: neighbour.layer, ghost: true, onOpen: () => go({ type: "map", layer: neighbour.layer, module: id }) };
      return { id, title: terminalLabel(id), wire: terminalWire(id), selected: selection?.type === "terminal" && selection.id === id, onOpen: () => select({ type: "terminal", id }) };
    }),
    edges: kept.map((bundle) => ({ id: `${bundle.from}>${bundle.to}`, from: bundle.from, to: bundle.to, label: quietLabel(bundle), unknown: !bundle.proven, wire: wireOfKey(bundle.from) })),
  };
}

function stepWire(step: FlowStep): string {
  if (step.type === "model" || step.type === "database-raw") return "data";
  if (step.type === "service" || step.type === "external") return "external";
  if (step.type === "validation") return "logic";
  return step.file ? (fileByPath.get(step.file)?.layer ?? "logic") : "logic";
}

function flowSketch(flow: Flow, select: (selection: Selection) => void, selection: Selection): Sketch {
  const stepIds = new Set(flow.steps.map((step) => step.id));
  const links = flow.links.filter((link) => stepIds.has(link.from) && stepIds.has(link.to));
  const seen = new Set<string>();
  return {
    nodes: flow.steps.map((step) => ({
      id: step.id,
      title: step.label,
      sub: step.type === "symbol" && step.file ? shortFile(step.file) : step.type === "model" ? "Table" : step.type === "service" ? "Outside service" : step.type === "validation" ? "Validation library" : undefined,
      wire: stepWire(step),
      selected: selection?.type === "step" && selection.id === step.id,
      width: 200,
      height: step.type === "database-raw" || step.type === "external" ? 44 : 62,
      onOpen: () => select({ type: "step", id: step.id }),
    })),
    edges: [...links].sort((a, b) => a.evidence.line - b.evidence.line).flatMap((link) => {
      const id = `${link.from}>${link.to}`;
      if (seen.has(id)) return [];
      seen.add(id);
      const step = flow.steps.find((candidate) => candidate.id === link.from);
      const text = link.kind === "calls" || link.kind === "references" || link.kind === "uses-service" ? "" : link.kind === "uses-validation" ? "validates" : kindVerb(link);
      return [{ id, from: link.from, to: link.to, label: `${text ? `${text} ` : ""}L${link.evidence.line}`, unknown: link.state !== "proven", wire: step ? stepWire(step) : "logic" }];
    }),
  };
}

// ---------- Spec sheet ----------

function Explained({ text }: { text?: string }) {
  if (!text) return <p className="empty-note">No explanation written yet. Run the wiredmap skill with your coding agent to add one.</p>;
  return (
    <div className="ai">
      <span className="who">Written by an AI agent. Check it against the code.</span>
      <p>{text}</p>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function LegacyTag({ route }: { route?: RouteNode }) {
  if (!route?.groups.length) return null;
  return <span className="tag">{route.groups.join(", ")}</span>;
}

function evidenceSentence(from: string, to: string, link: Pick<Edge, "kind" | "detail">): string {
  switch (link.kind) {
    case "reads-model":
      return `${from} reads ${to} with ${link.detail}`;
    case "writes-model":
      return `${from} writes to ${to} with ${link.detail}`;
    case "raw-sql":
      return `${from} runs ${link.detail}`;
    case "calls":
      return `${from} calls ${to}`;
    case "renders":
      return `${from} shows ${to}`;
    case "uses-validation":
      return `${from} validates with ${to}`;
    case "fetches-external":
      return `${from} calls ${to}`;
    case "instantiates":
      return `${from} creates ${to}`;
    case "dynamic-import":
      return `${from} loads ${to} on demand`;
    default:
      return `${from} uses ${to}`;
  }
}

const ROLE_NAMES = { middleware: "Middleware", layout: "Layout", guard: "Guard", dependency: "Dependency", interceptor: "Interceptor", pipe: "Pipe" } as const;

const databaseLabels = new Set(graph.services.filter((service) => service.category === "database").map((service) => service.label));

/** A back end on its own is called from elsewhere, so a missing caller says nothing. */
const hasPages = graph.routes.some((route) => route.kind === "page");

function FlowSheet({ flow, select }: { flow: Flow; select: (selection: Selection) => void }) {
  const route = routeById.get(flow.routeId);
  const ordered = [...flow.links].sort((a, b) => (a.evidence.file === b.evidence.file ? a.evidence.line - b.evidence.line : 0));
  const stepLabel = (id: string) => flow.steps.find((step) => step.id === id)?.label ?? id;
  const touchesDatabase = flow.touches.models.length > 0 || flow.touches.rawSql || graph.services.some((service) => service.category === "database" && flow.touches.services.includes(service.label));
  const databases = new Set(graph.services.filter((service) => service.category === "database").map((service) => service.label));
  const aroundDatabase = flow.around.some((item) => item.models.length > 0 || item.rawSql || item.services.some((label) => databases.has(label)));
  const around = flow.around
    .map((item) => ({ ...item, reaches: [...item.models.map((model) => `the ${model} table`), ...(item.rawSql ? ["raw SQL"] : []), ...item.services] }))
    // Most layouts only draw. What can refuse or change a request is always shown.
    .filter((item) => item.role !== "layout" || item.reaches.length > 0 || item.hasUnknowns);
  return (
    <>
      <div>
        <h2 className="is-code">
          {shownLabel(flow)}
          <LegacyTag route={route} />
        </h2>
        {flow.allSteps ? <p className="kicker">This request can go through {flow.allSteps.toLocaleString("en")} functions. The shortest way to each table and service is shown.</p> : null}
        {route?.prefixUnknown ? <p className="kicker">The start of this address could not be read, so the real one may be longer.</p> : null}
        {route?.groups.length ? <p className="kicker">Sits in the folder group ({route.groups.join(", ")}). Next.js still serves this address.</p> : null}
      </div>
      <Explained text={explanations.flows?.[flow.id]?.summary} />
      <Section title="What the scan proved">
        <ul className="facts">
          {flow.touches.models.map((model, index) => (
            <li key={index}>
              Uses the <strong>{model.name}</strong> table with <code>{model.ops.join(", ")}</code>
            </li>
          ))}
          {flow.touches.rawSql ? <li>Runs raw SQL. The tables it touches are not analysed.</li> : null}
          {flow.touches.services.map((service, index) => (
            <li key={index}>
              {databaseLabels.has(service) ? "Reaches a database through" : "Sends work to"} <strong>{service}</strong>
            </li>
          ))}
          {flow.touches.externalHosts.map((host, index) => (
            <li key={index}>
              Calls <strong>{host}</strong>
            </li>
          ))}
          {flow.databaseFreeConfirmed ? <li>No known database library is reached on this path, and nothing on it was left unknown.</li> : null}
          {!touchesDatabase && flow.unknowns.length > 0 ? <li>No database access found, but part of this path could not be analysed.</li> : null}
          {!touchesDatabase && !flow.databaseFreeConfirmed && flow.unknowns.length === 0 ? <li>No database access found in its own code. {aroundDatabase ? "Something that runs around it uses one." : "What runs around it could not be read in full."}</li> : null}
        </ul>
      </Section>
      {around.length > 0 ? (
        <Section title={around.every((item) => item.role === "layout") ? "Layouts around it" : "Runs around it"}>
          <p className="kicker">In the order the framework runs them. They can refuse a request before the code above runs.</p>
          <ul className="facts">
            {around.map((item, index) => (
              <li key={index}>
                <strong>{ROLE_NAMES[item.role]}</strong>{" "}
                <button type="button" className="link-button" onClick={() => select({ type: "file", path: item.file })}>
                  {item.role === "layout" ? shortFile(item.file) : item.label}
                </button>{" "}
                {item.sometimes ? "runs for some requests, and " : ""}
                {item.reaches.length > 0 ? `reaches ${item.reaches.join(", ")}` : item.hasUnknowns ? "could not be fully analysed" : "reaches no table or service"}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {flow.links.length > 0 ? (
        <Section title="Evidence for each link">
          <p className="kicker">Every way the code can go. One side of a condition may not run, and calls made together have no order.</p>
          <ul className="facts">
            {ordered.map((link, index) => (
              <li key={index}>
                {evidenceSentence(stepLabel(link.from), stepLabel(link.to), link)}
                <span className="note">
                  <SourceRef evidence={link.evidence} />
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <Section title="Who reaches it">
        {flow.callers.length > 0 ? (
          <ul className="facts">
            {flow.callers.map((caller, index) => (
              <li key={index}>
                <SourceRef evidence={caller} />
              </li>
            ))}
          </ul>
        ) : hasPages ? (
          <p>
            <span className="status warn">No proven caller</span>
          </p>
        ) : (
          <p>This project has no pages, so its callers are outside the scan.</p>
        )}
        {flow.possibleCallers.length > 0 ? (
          <ul className="facts" style={{ marginTop: 6 }}>
            {flow.possibleCallers.map((caller, index) => (
              <li key={index}>
                <span className="note">Possible, not proven:</span>
                <SourceRef evidence={caller} />
              </li>
            ))}
          </ul>
        ) : null}
        {flow.callers.length === 0 && hasPages ? <p className="kicker">Outside clients and links built at runtime are invisible to this scan.</p> : null}
      </Section>
      {flow.alsoRenders.length > 0 ? (
        <Section title="Also shows">
          <ul className="facts">
            {flow.alsoRenders.map((id, index) => {
              const path = id.slice(0, id.lastIndexOf("#"));
              return (
                <li key={index}>
                  <button type="button" className="link-button" onClick={() => select({ type: "file", path })}>
                    {id.slice(id.lastIndexOf("#") + 1)}
                  </button>
                </li>
              );
            })}
          </ul>
        </Section>
      ) : null}
      {flow.envVars.length > 0 ? (
        <Section title="Settings it reads">
          <p>
            <code>{flow.envVars.join(", ")}</code>
          </p>
          <p className="kicker">Names only. Values are never read.</p>
        </Section>
      ) : null}
      {flow.unknowns.length > 0 ? (
        <Section title="What could not be determined">
          <ul className="facts">
            {flow.unknowns.map((note, index) => (
              <li key={index}>
                {noteText(note)}
                <span className="note">
                  <SourceRef evidence={note} />
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </>
  );
}

const REASON_TEXT: Record<UnknownNote["reason"], string> = {
  "dynamic-import": "The code loaded here is chosen at runtime",
  "dynamic-url": "The address is computed at runtime",
  "unresolved-import": "This import could not be found",
  "dynamic-model-access": "Possibly a database call that could not be read",
  "unknown-model": "This table is not in the schema",
  "client-passed": "The database client is handed to other code",
  "injected-dependency": "What is used here is chosen elsewhere",
  "shared-state": "A value kept elsewhere is used here",
  "unreadable-code": "Part of this code could not be read",
  "raw-sql": "Raw SQL is not analysed",
  "dynamic-navigation": "The page it goes to is computed at runtime",
  "unsupported-router": "This kind of route is not read",
  "path-mention": "An address is mentioned without a proven request",
};
/** Some reasons come with a sentence, others with only a name such as a package. */
function noteText(note: UnknownNote): string {
  if (!note.detail) return REASON_TEXT[note.reason];
  return /\s/.test(note.detail) ? note.detail : `${REASON_TEXT[note.reason]}: ${note.detail}`;
}

const REACH_TEXT: Record<FileNode["reach"], { label: string; tone: string; note?: string }> = {
  entry: { label: "Entry point", tone: "ok", note: "The framework loads this file." },
  reachable: { label: "In use", tone: "ok", note: "An entry point leads here through proven links." },
  referenced: { label: "Referenced only", tone: "warn", note: "Something imports it, but no entry point was traced to it." },
  none: { label: "No reference found", tone: "warn", note: "Nothing in the scanned code refers to it. Dynamic loading could still use it, so check before deleting." },
  "not-applicable": { label: "Tooling", tone: "none" },
};

function FileSheet({ file, select }: { file: FileNode; select: (selection: Selection) => void }) {
  const isFrom = (edge: Edge) => fileOfEndpoint(edge.from) === file.path;
  const isTo = (edge: Edge) => fileOfEndpoint(edge.to) === file.path;
  const relevant = graph.edges.filter((edge) => MAP_KINDS.has(edge.kind) && edge.state === "proven");
  const uses = relevant.filter((edge) => isFrom(edge) && !isTo(edge));
  const usedBy = relevant.filter((edge) => isTo(edge) && !isFrom(edge));
  const reach = REACH_TEXT[file.reach];
  const href = sourceLink(file.path);
  const openEndpoint = (id: string) => {
    const path = fileOfEndpoint(id);
    if (path && fileByPath.has(path)) select({ type: "file", path });
    else select({ type: "terminal", id });
  };
  const endpointLabel = (id: string) => {
    const path = fileOfEndpoint(id);
    return path ? shortFile(path) : terminalLabel(id);
  };
  return (
    <>
      <div>
        <h2 className="is-code">{file.path}</h2>
        <p className="kicker">
          {file.loc} lines{file.isClient ? ", runs in the browser" : ""}
          {href ? (
            <>
              {", "}
              <a href={href} target="_blank" rel="noreferrer noopener">
                open source
              </a>
            </>
          ) : null}
        </p>
      </div>
      <Explained text={explanations.files?.[file.path]?.summary} />
      <Section title="Status">
        <p>
          <span className={`status ${reach.tone}`}>{reach.label}</span>
        </p>
        {reach.note ? <p className="kicker">{reach.note}</p> : null}
      </Section>
      {uses.length > 0 ? (
        <Section title={`Uses (${uses.length})`}>
          <ul className="facts">
            {uses.slice(0, 40).map((edge, index) => (
              <li key={index}>
                <button type="button" className="link-button" onClick={() => openEndpoint(edge.to)}>
                  {endpointLabel(edge.to)}
                </button>{" "}
                <span className="note">
                  {kindVerb(edge)}, <SourceRef evidence={edge.evidence} />
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      {usedBy.length > 0 ? (
        <Section title={`Used by (${usedBy.length})`}>
          <ul className="facts">
            {usedBy.slice(0, 40).map((edge, index) => (
              <li key={index}>
                <button type="button" className="link-button" onClick={() => openEndpoint(edge.from)}>
                  {endpointLabel(edge.from)}
                </button>{" "}
                <span className="note">
                  <SourceRef evidence={edge.evidence} />
                </span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </>
  );
}

function TerminalSheet({ id, select }: { id: string; select: (selection: Selection) => void }) {
  const users = graph.edges.filter((edge) => edge.to === id && edge.state === "proven");
  const model = modelById.get(id);
  const service = serviceById.get(id);
  return (
    <>
      <div>
        <h2>{terminalLabel(id)}</h2>
        {model ? (
          <p className="kicker">
            Table <code>{model.table}</code>, {plural(model.fieldCount, "field")}, defined at <SourceRef evidence={{ file: model.file, line: model.line }} />
          </p>
        ) : null}
        {service ? (
          <p className="kicker">
            {service.category} service, package <code>{service.pkg}</code>
          </p>
        ) : null}
      </div>
      <Section title={`Used by (${users.length})`}>
        {users.length === 0 ? <p className="empty-note">Nothing in the scanned code uses this directly.</p> : null}
        <ul className="facts">
          {users.map((edge, index) => {
            const path = fileOfEndpoint(edge.from);
            return (
              <li key={index}>
                <button type="button" className="link-button" onClick={() => path && select({ type: "file", path })}>
                  {path ? shortFile(path) : edge.from}
                </button>{" "}
                <span className="note">
                  {kindVerb(edge)}, <SourceRef evidence={edge.evidence} />
                </span>
              </li>
            );
          })}
        </ul>
      </Section>
    </>
  );
}

function Overview({ select, openFlowForRoute }: { select: (selection: Selection) => void; openFlowForRoute: (url: string) => void }) {
  const { facts, project } = graph;
  return (
    <>
      <div>
        <h2>How {project.name} is wired</h2>
        <p className="kicker">Every solid wire points to a line of code. Dashed wires are possibilities the scan could not prove.</p>
      </div>
      <Explained text={explanations.overview} />
      <Section title="Worth checking">
        <ul className="facts">
          {facts.modelsNotUsedByApp.map((item, index) => (
            <li key={index}>
              <button type="button" className="link-button" onClick={() => select({ type: "terminal", id: `model:${item.model}` })}>
                {item.model}
              </button>{" "}
              is not reached by any page or API route.
              <span className="note">{item.usedBy.length ? `Only used by ${item.usedBy.join(", ")}` : "Nothing in the code uses it."}</span>
            </li>
          ))}
          {facts.apiRoutesWithoutCaller.map((item, index) => (
            <li key={index}>
              <button type="button" className="link-button" onClick={() => openFlowForRoute(item.route)}>
                <code>{item.route}</code>
              </button>{" "}
              has no proven caller in this repository.
              <span className="note">{item.possibleCallers.length ? `Possible: ${item.possibleCallers.map((c) => `${c.file}:${c.line}`).join(", ")}` : "No possible caller found either. An outside client may still use it."}</span>
            </li>
          ))}
          {facts.filesWithoutReference.map((path, index) => (
            <li key={index}>
              <button type="button" className="link-button" onClick={() => select({ type: "file", path })}>
                <code>{path}</code>
              </button>{" "}
              has no reference in the scanned code.
            </li>
          ))}
        </ul>
        <p className="kicker" style={{ marginTop: 6 }}>These are leads to review. A missing link does not prove code is unused.</p>
      </Section>
      {facts.pagesWithoutInboundLink.length > 0 ? (
        <Section title="Pages with no proven link to them">
          <ul className="facts">
            {facts.pagesWithoutInboundLink.map((item, index) => (
              <li key={index}>
                <button type="button" className="link-button" onClick={() => openFlowForRoute(item.route)}>
                  <code>{item.route}</code>
                </button>
                {item.possibleLinks.length ? <span className="note">{plural(item.possibleLinks.length, "possible link")} that could not be proven</span> : <span className="note">No possible link found</span>}
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
      <Section title="What this scan cannot see">
        <ul className="facts">
          {project.limits.map((limit, index) => (
            <li key={index}>{limit}</li>
          ))}
        </ul>
      </Section>
    </>
  );
}

function LayerSheet({ layer, go }: { layer: Layer; go: (view: View) => void }) {
  const modules = graph.modules.filter((module: ModuleNode) => module.layer === layer);
  return (
    <>
      <div>
        <h2>{LAYER_LABEL[layer]}</h2>
        <p className="kicker">{LAYER_MEANING[layer]}</p>
      </div>
      {modules.length > 0 ? (
        <Section title="Groups">
          <ul className="facts">
            {modules.map((module, index) => (
              <li key={index}>
                <button type="button" className="link-button" onClick={() => go({ type: "map", layer, module: module.id })}>
                  {module.label}
                </button>
                <span className="note">{explanations.modules?.[module.id]?.summary ?? plural(module.files.length, "file")}</span>
              </li>
            ))}
          </ul>
        </Section>
      ) : null}
    </>
  );
}

const BASIS_TEXT: Record<ModuleNode["basis"], string> = {
  route: "Grouped by the URL these files serve.",
  folder: "Grouped by folder.",
  filename: "Grouped because a file name matches a route.",
  "database-client": "Grouped because these files define or create the database client.",
  unclassified: "These files matched no grouping rule.",
};

function ModuleSheet({ module, select }: { module: ModuleNode; select: (selection: Selection) => void }) {
  return (
    <>
      <div>
        <h2>{module.label}</h2>
        <p className="kicker">{BASIS_TEXT[module.basis]}</p>
      </div>
      <Explained text={explanations.modules?.[module.id]?.summary} />
      <Section title={`Files (${module.files.length})`}>
        <ul className="facts">
          {module.files.map((path, index) => (
            <li key={index}>
              <button type="button" className="link-button" onClick={() => select({ type: "file", path })}>
                <code>{path}</code>
              </button>
              {explanations.files?.[path] ? <span className="note">{explanations.files[path]?.summary}</span> : null}
            </li>
          ))}
        </ul>
      </Section>
    </>
  );
}

// ---------- App ----------

function hasOutcome(flow: Flow): boolean {
  return flow.touches.models.length > 0 || flow.touches.services.length > 0 || flow.touches.externalHosts.length > 0 || flow.touches.rawSql;
}

/** `GET …/{id}` when the start of the address is missing, with the file when that would fit several routes. */
function shownLabel(flow: Flow): string {
  if (!routeById.get(flow.routeId)?.prefixUnknown) return flow.label;
  const label = flow.label.replace(/\/|$/, (found) => `…${found}`);
  const twin = graph.flows.some((other) => other !== flow && other.label === flow.label);
  return twin ? `${label} (${(routeById.get(flow.routeId)?.file ?? "").split("/").slice(-2).join("/")})` : label;
}

function outcomeText(flow: Flow): string {
  const items = [...flow.touches.models.map((model) => model.name), ...flow.touches.services, ...flow.touches.externalHosts, ...(flow.touches.rawSql ? ["Raw SQL"] : [])];
  return items.join(", ");
}

function FlowButton({ flow, current, onOpen }: { flow: Flow; current: boolean; onOpen: () => void }) {
  return (
    <li>
      <button type="button" className="rail-item" aria-current={current} onClick={onOpen}>
        <span className="route">
          {shownLabel(flow)}
          <LegacyTag route={routeById.get(flow.routeId)} />
        </span>
        {hasOutcome(flow) ? <span className="touches">{outcomeText(flow)}</span> : null}
      </button>
    </li>
  );
}

/** The live demo puts a title of its own above the map. */
const Title = document.querySelector("h1") ? "h2" : "h1";

function App() {
  const [view, setView] = useState<View>({ type: "map" });
  const [selection, setSelection] = useState<Selection>(null);
  const go = (next: View) => {
    setView(next);
    setSelection(null);
  };
  const flow = view.type === "flow" ? flowById.get(view.id) : undefined;
  const sketch = useMemo<Sketch>(() => {
    if (flow) return flowSketch(flow, setSelection, selection);
    if (view.type === "map" && view.module) return moduleSketch(view.module, go, setSelection, selection);
    if (view.type === "map" && view.layer) return layerSketch(view.layer, go, setSelection, selection);
    return applicationSketch(go);
  }, [view, selection, flow]);
  const token = view.type === "flow" ? `flow:${view.id}` : `map:${view.layer ?? ""}:${view.module ?? ""}`;
  const withOutcome = graph.flows.filter(hasOutcome);
  const others = graph.flows.filter((candidate) => !hasOutcome(candidate));
  const openFlowForRoute = (url: string) => {
    const target = graph.flows.find((candidate) => candidate.routeId === `route:${url}` && (hasOutcome(candidate) || candidate.method !== "GET")) ?? graph.flows.find((candidate) => candidate.routeId === `route:${url}`);
    if (target) go({ type: "flow", id: target.id });
  };

  let sheet: ReactNode;
  if (selection?.type === "file") {
    const file = fileByPath.get(selection.path);
    sheet = file ? <FileSheet key={file.path} file={file} select={setSelection} /> : null;
  } else if (selection?.type === "terminal") {
    sheet = <TerminalSheet key={selection.id} id={selection.id} select={setSelection} />;
  } else if (selection?.type === "step") {
    const step = flow?.steps.find((candidate) => candidate.id === selection.id);
    if (step?.file && step.type === "symbol") sheet = <FileSheet key={step.file} file={fileByPath.get(step.file) as FileNode} select={setSelection} />;
    else sheet = <TerminalSheet key={selection.id} id={selection.id} select={setSelection} />;
  } else if (flow) {
    sheet = <FlowSheet key={flow.id} flow={flow} select={setSelection} />;
  } else if (view.type === "map" && view.module && moduleById.get(view.module)) {
    sheet = <ModuleSheet key={view.module} module={moduleById.get(view.module) as ModuleNode} select={setSelection} />;
  } else if (view.type === "map" && view.layer) {
    sheet = <LayerSheet key={view.layer} layer={view.layer} go={go} />;
  } else {
    sheet = <Overview select={setSelection} openFlowForRoute={openFlowForRoute} />;
  }

  const selectValue = view.type === "flow" ? `flow:${view.id}` : "map";
  const commit = graph.project.commit?.slice(0, 7);

  return (
    <div className="app">
      <header className="head">
        <Title>{graph.project.name}</Title>
        <p>
          {plural(graph.stats.filesAnalysed, "file")}, {plural(graph.stats.edgesProven, "proven link")}, {graph.stats.unknowns} unknown
          {commit ? `, commit ${commit}` : ""}
          {changedFiles.size > 0 ? ` with ${plural(changedFiles.size, "uncommitted file")}` : ""}
        </p>
      </header>
      <nav className="rail" aria-label="Views">
        <div className="view-select-wrap">
          <label htmlFor="view-select">View</label>
          <select id="view-select" className="view-select" value={selectValue} onChange={(event) => (event.target.value === "map" ? go({ type: "map" }) : go({ type: "flow", id: event.target.value.slice(5) }))}>
            <option value="map">Application map</option>
            {graph.flows.map((candidate) => (
              <option key={candidate.id} value={`flow:${candidate.id}`}>
                {shownLabel(candidate)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <button type="button" className="rail-item" aria-current={view.type === "map" && !view.layer} onClick={() => go({ type: "map" })}>
            Application map
          </button>
        </div>
        <div>
          <h2>Follow a request</h2>
          <ul className="rail-list">
            {withOutcome.map((candidate) => (
              <FlowButton key={candidate.id} flow={candidate} current={view.type === "flow" && view.id === candidate.id} onOpen={() => go({ type: "flow", id: candidate.id })} />
            ))}
          </ul>
          {withOutcome.length === 0 ? <p className="empty-note">{graph.flows.every((candidate) => candidate.databaseFreeConfirmed) ? "No request reaches a known database or outside service." : "No request is proven to reach a database or an outside service, but some paths could not be read in full."}</p> : null}
        </div>
        {others.length > 0 ? (
          <details>
            <summary>Other routes ({others.length})</summary>
            <ul className="rail-list">
              {others.map((candidate) => (
                <FlowButton key={candidate.id} flow={candidate} current={view.type === "flow" && view.id === candidate.id} onOpen={() => go({ type: "flow", id: candidate.id })} />
              ))}
            </ul>
          </details>
        ) : null}
      </nav>
      <main className="board">
        <div className="crumbs">
          {view.type === "map" && !view.layer ? (
            <span className="here">Application</span>
          ) : (
            <button type="button" onClick={() => go({ type: "map" })}>
              Application
            </button>
          )}
          {view.type === "map" && view.layer ? (
            <>
              <span className="sep">/</span>
              {view.module ? (
                <button type="button" onClick={() => go({ type: "map", layer: view.layer })}>
                  {LAYER_LABEL[view.layer]}
                </button>
              ) : (
                <span className="here">{LAYER_LABEL[view.layer]}</span>
              )}
            </>
          ) : null}
          {view.type === "map" && view.module ? (
            <>
              <span className="sep">/</span>
              <span className="here">{moduleById.get(view.module)?.label}</span>
            </>
          ) : null}
          {flow ? (
            <>
              <span className="sep">/</span>
              <span className="here code">{shownLabel(flow)}</span>
            </>
          ) : null}
        </div>
        <div className="canvas">
          {sketch.nodes.length > 0 ? <Board sketch={sketch} token={token} /> : <p className="empty-note" style={{ padding: 16 }}>Nothing to draw here.</p>}
        </div>
        <div className="legend">
          <span>
            <svg width="30" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="30" y2="4" stroke="var(--ink)" strokeWidth="1.6" />
            </svg>
            Proven in the code
          </span>
          <span>
            <svg width="30" height="8" aria-hidden="true">
              <line x1="0" y1="4" x2="30" y2="4" stroke="var(--ink)" strokeWidth="1.6" strokeDasharray="5 4" />
            </svg>
            Possible, not proven
          </span>
          {flow ? <span>L46 means line 46 of the source file</span> : null}
          {sketch.omitted ? <span>Showing the {sketch.omitted.shown} strongest of {sketch.omitted.total} connections. Open a block to see more.</span> : null}
        </div>
      </main>
      <aside className="sheet" aria-label="Details">
        {sheet}
      </aside>
    </div>
  );
}

const container = document.getElementById("root");
if (container) {
  createRoot(container).render(
    <StrictMode>
      <App />
    </StrictMode>
  );
}
