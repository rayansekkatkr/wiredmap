import { Node, SyntaxKind, type CallExpression, type ClassDeclaration, type Decorator, type Identifier } from "ts-morph";
import type { AroundRef, RouteHandler, RouteNode, UnknownReason } from "../types.js";
import type { ClassInfo, FileInfo } from "./analyze.js";
import { classifyFile, routeMatcher, samplePath } from "./next.js";

/** What the analyser lends to route discovery. */
export interface ServerContext {
  infos: Map<string, FileInfo>;
  classes: Map<string, ClassInfo>;
  packageOf(info: FileInfo, node: Node | undefined): { pkg: string; name: string } | null;
  resolveValue(info: FileInfo, node: Node | undefined): string | null;
  constString(info: FileInfo, node: Node | undefined): string | null;
  instanceClass(info: FileInfo, node: Node | undefined): ClassInfo | null;
  unwrap(node: Node): Node;
  /** Gives nodes their own symbol and returns its id. */
  addRegion(info: FileInfo, name: string, nodes: Node[], line: number): string;
  /** Leaves nodes out of the links, such as the address in `app.get("/users", ...)`. */
  ignore(node: Node): void;
  addUnknown(file: string, owner: string, node: Node, reason: UnknownReason, detail: string): void;
}

export interface ServerRoutes {
  routes: RouteNode[];
  startupFiles: Set<string>;
  backgroundEntries: string[];
  /** Classes a Nest module provides in place of another class or a token. */
  providers: Map<string, Set<string>>;
  limits: string[];
}

/** The addresses `forRoutes("cats/*splat")` or `forRoutes("cats/(.*)")` covers. */
function startMatcher(path: string): RegExp {
  const wildcard = path.search(/\/?[({]?\.?\*|\/?\{/);
  if (wildcard === -1 && path !== "" && path !== "/") return routeMatcher(joinPath(path));
  const start = joinPath(wildcard === -1 ? "" : path.slice(0, wildcard));
  return new RegExp(`^${start === "/" ? "/" : `${start.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(/|$)`}`);
}

/** A test builds small apps of its own, and mounts the real routers elsewhere. */
const isTest = (path: string) => classifyFile(path, null) === "test";
const VERBS = new Map([["get", "GET"], ["post", "POST"], ["put", "PUT"], ["patch", "PATCH"], ["delete", "DELETE"], ["head", "HEAD"], ["options", "OPTIONS"], ["all", "ANY"]]);
const fileOf = (symbolId: string) => symbolId.slice(0, symbolId.lastIndexOf("#"));
const nameOf = (symbolId: string) => symbolId.slice(symbolId.lastIndexOf("#") + 1);

/** Joins address pieces, so `/api/` and `users/` give `/api/users`. */
export function joinPath(...pieces: string[]): string {
  return `/${pieces.flatMap((piece) => piece.split("/")).filter(Boolean).join("/")}`;
}

interface Served {
  method: string;
  url: string;
  entry: string;
  file: string;
  around: AroundRef[];
  /** Null when the whole address is known. Otherwise the router where the known part begins. */
  origin: string | null;
}

/** One route per address, with one handler per method. The first registration of a method wins, as it does at runtime. */
export function groupRoutes(served: Served[], framework: RouteNode["framework"], limits: string[]): RouteNode[] {
  let repeated = 0;
  const routes = new Map<string, RouteNode>();
  const ids = new Set<string>();
  // Two routers whose start is unknown can both hold `/{id}`. They are told apart by their file.
  const idFor = (item: Served) => {
    const plain = `route:${item.url}`;
    const named = ids.has(plain) ? `${plain} (${item.file})` : plain;
    let id = named;
    for (let count = 2; ids.has(id); count++) id = `${named} ${count}`;
    ids.add(id);
    return id;
  };
  // Complete addresses come first, so that they keep the plain name.
  for (const item of [...served].sort((a, b) => Number(a.origin !== null) - Number(b.origin !== null))) {
    const key = `${item.origin ?? ""} ${item.url}`;
    const route = routes.get(key) ?? { id: idFor(item), url: item.url, framework, kind: "api", file: item.file, methods: [], groups: [], layouts: [], entrySymbols: [], handlers: [] };
    routes.set(key, route);
    if (route.methods.includes(item.method)) {
      if (!route.entrySymbols.includes(item.entry)) repeated++;
      continue;
    }
    const handler: RouteHandler = { method: item.method, entries: [item.entry], file: item.file, around: item.around };
    route.methods.push(item.method);
    route.entrySymbols.push(item.entry);
    route.handlers.push(handler);
    if (item.origin !== null) route.prefixUnknown = true;
  }
  if (repeated > 0) limits.push(`${repeated} function(s) answer the same method and address as another one. Only the first is shown, though versions or settings can decide otherwise at runtime.`);
  return [...routes.values()];
}

export function discoverServerRoutes(context: ServerContext): ServerRoutes {
  const express = discoverExpress(context);
  const nest = discoverNest(context);
  const limits: string[] = [];
  const routes = groupRoutes(express.served, "express", limits);
  const taken = new Set(routes.map((route) => route.url));
  routes.push(...groupRoutes(nest.served, "nestjs", limits).filter((route) => !taken.has(route.url)));
  const unnamed = express.unnamed + nest.unnamed;
  if (unnamed > 0) limits.push(`${unnamed} route(s) with an address computed at runtime are not shown.`);
  const partial = routes.filter((route) => route.prefixUnknown).length;
  if (partial > 0) limits.push(`${partial} route(s) are shown without the start of their address, which the scan could not read.`);
  return { routes, startupFiles: new Set([...express.startupFiles, ...nest.startupFiles]), backgroundEntries: nest.backgroundEntries, providers: nest.providers, limits };
}

// ---------- Express ----------

type RouterEvent =
  | { type: "route"; order: number; file: string; method: string; path: string; entry: string }
  | { type: "use"; order: number; file: string; path: string; entry: string; /** Set for `router.param("id", load)`. */ parameter?: string }
  | { type: "mount"; order: number; file: string; path: string; child: string };

interface RouterInfo {
  key: string;
  isApp: boolean;
  file: string;
  events: RouterEvent[];
}

function discoverExpress(context: ServerContext) {
  const { infos, packageOf, resolveValue, constString, unwrap } = context;
  const routers = new Map<string, RouterInfo>();
  /** `file#function:index` of a parameter that receives a router, to that router. */
  const passed = new Map<string, string>();
  const startupFiles = new Set<string>();
  let unnamed = 0;

  /** What `express()`, `express.Router()` and `Router()` create. */
  const created = (info: FileInfo, node: Node): "app" | "router" | null => {
    if (!Node.isCallExpression(node) && !Node.isNewExpression(node)) return null;
    const from = packageOf(info, node.getExpression());
    if (!from) return null;
    if (from.pkg === "express") return from.name === "default" || from.name === "*" ? "app" : from.name === "Router" ? "router" : null;
    return from.pkg === "express-promise-router" ? "router" : null;
  };

  /** Walks back over `.use(...)`, `.get(...)` and `.route(...)` to where the chain starts. */
  const chainStart = (node: Node): Node => {
    let current = unwrap(node);
    while (Node.isCallExpression(current)) {
      const callee = current.getExpression();
      if (!Node.isPropertyAccessExpression(callee) || !(VERBS.has(callee.getName()) || ["use", "route", "param"].includes(callee.getName()))) break;
      current = unwrap(callee.getExpression());
    }
    return current;
  };

  const register = (key: string, isApp: boolean, file: string) => {
    if (!routers.has(key)) routers.set(key, { key, isApp, file, events: [] });
    return key;
  };

  const isRouterType = (info: FileInfo, type: Node | undefined) => {
    if (!type || !Node.isTypeReference(type)) return null;
    const from = packageOf(info, type.getTypeName());
    if (from?.pkg !== "express" && from?.pkg !== "express-serve-static-core") return null;
    return /^(Application|Express)$/.test(from.name) ? "app" : /^I?Router$/.test(from.name) ? "router" : null;
  };

  /** The symbol that owns a function, for matching its parameters with the calls that fill them. */
  const functionSymbol = (info: FileInfo, fn: Node): string | null => {
    const parent = fn.getParent();
    if (Node.isFunctionDeclaration(fn)) return `${info.path}#${fn.getName() ?? "default"}`;
    if (parent && Node.isVariableDeclaration(parent)) return `${info.path}#${parent.getName()}`;
    if (parent && (Node.isExportAssignment(parent) || Node.isBinaryExpression(parent))) return `${info.path}#default`;
    return null;
  };

  /** The router an expression stands for, or null. */
  function routerKey(info: FileInfo, node: Node | undefined, depth = 0): string | null {
    if (!node || depth > 5) return null;
    const value = chainStart(node);
    const kind = created(info, value);
    if (kind) {
      const holder = value.getFirstAncestor((ancestor) => Node.isVariableDeclaration(ancestor) || Node.isExportAssignment(ancestor) || Node.isPropertyDeclaration(ancestor) || Node.isStatement(ancestor));
      // `const app = express()` and `const api = Router().use(...)` are known by their variable.
      if (holder && Node.isVariableDeclaration(holder) && chainStart(holder.getInitializerOrThrow()) === value && holder.getVariableStatement()?.getParent() === info.source) return register(`${info.path}#${holder.getName()}`, kind === "app", info.path);
      if (holder && Node.isExportAssignment(holder)) return register(`${info.path}#default`, kind === "app", info.path);
      return register(`${info.path}@${value.getPos()}`, kind === "app", info.path);
    }
    if (Node.isPropertyAccessExpression(value)) {
      const owner = context.instanceClass(info, value.getExpression());
      if (owner) return propertyRouter(owner, value.getName());
    }
    const symbol = resolveValue(info, value);
    if (symbol) {
      if (routers.has(symbol)) return symbol;
      const home = infos.get(fileOf(symbol));
      const held = home?.values.get(nameOf(symbol));
      return home && held ? routerKey(home, held, depth + 1) : null;
    }
    if (Node.isCallExpression(value)) {
      // `app.use("/api", routes())`, where the function builds a router and returns it.
      const called = resolveValue(info, value.getExpression());
      const home = called ? infos.get(fileOf(called)) : undefined;
      const fn = called && home ? functionBehind(home, nameOf(called)) : undefined;
      for (const result of fn ? returnsOf(fn) : []) {
        const found = routerKey(home as FileInfo, result, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (!Node.isIdentifier(value)) return null;
    const declaration = value.getSymbol()?.getDeclarations()?.[0];
    if (declaration && Node.isVariableDeclaration(declaration)) return routerKey(info, declaration.getInitializer(), depth + 1);
    if (declaration && Node.isBindingElement(declaration)) {
      // `({ app }: { app: Application }) => ...`, called as `load({ app })`.
      const parameter = declaration.getParent()?.getParent();
      const fn = parameter && Node.isParameterDeclaration(parameter) ? parameter.getParent() : undefined;
      if (!parameter || !Node.isParameterDeclaration(parameter) || !fn) return null;
      const name = declaration.getPropertyNameNode()?.getText() ?? declaration.getName();
      const owner = functionSymbol(info, fn);
      const index = "getParameters" in fn ? (fn as unknown as { getParameters(): Node[] }).getParameters().indexOf(parameter) : -1;
      const filled = owner ? passed.get(`${owner}:${index}.${name}`) : undefined;
      if (filled) return filled;
      const shape = parameter.getTypeNode();
      const member = shape && Node.isTypeLiteral(shape) ? shape.getProperty(name) : undefined;
      const typed = isRouterType(info, member?.getTypeNode());
      return typed ? register(`${info.path}@${declaration.getPos()}`, typed === "app", info.path) : null;
    }
    if (declaration && Node.isParameterDeclaration(declaration)) {
      const fn = declaration.getParent();
      const owner = fn ? functionSymbol(info, fn) : null;
      const index = fn && "getParameters" in fn ? (fn as unknown as { getParameters(): Node[] }).getParameters().indexOf(declaration) : -1;
      const filled = owner ? passed.get(`${owner}:${index}`) : undefined;
      if (filled) return filled;
      const typed = isRouterType(info, declaration.getTypeNode());
      return typed ? register(`${info.path}@${declaration.getPos()}`, false, info.path) : null;
    }
    return null;
  }

  const functionBehind = (home: FileInfo, name: string): Node | undefined => {
    const held = home.values.get(name);
    const value = held ? unwrap(held) : (home.source.getFunction(name) ?? (name === "default" ? home.source.getFunction((item) => item.isDefaultExport()) : undefined));
    return value && (Node.isArrowFunction(value) || Node.isFunctionExpression(value) || Node.isFunctionDeclaration(value)) ? value : undefined;
  };
  const returnsOf = (fn: Node): Node[] => {
    const body = Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isFunctionDeclaration(fn) ? fn.getBody() : undefined;
    if (!body) return [];
    return Node.isBlock(body) ? body.getDescendantsOfKind(SyntaxKind.ReturnStatement).flatMap((item) => item.getExpression() ?? []) : [body];
  };

  function propertyRouter(owner: ClassInfo, name: string): string | null {
    const key = `${owner.id}.${name}`;
    if (routers.has(key)) return key;
    const property = owner.node.getInstanceProperty(name);
    const declared = property && Node.isPropertyDeclaration(property) ? property : undefined;
    const assigned = owner.node
      .getDescendantsOfKind(SyntaxKind.BinaryExpression)
      .find((item) => item.getOperatorToken().getKind() === SyntaxKind.EqualsToken && item.getLeft().getText() === `this.${name}`)
      ?.getRight();
    const value = declared?.getInitializer() ?? assigned;
    const kind = value ? created(owner.info, unwrap(value)) : null;
    return kind ? register(key, kind === "app", owner.info.path) : null;
  }

  /** Object literals a loop goes through, for `routes.forEach((r) => app.use(r.path, r.router))`. */
  function loopItems(info: FileInfo, id: Identifier): Node[] | null {
    const declaration = id.getSymbol()?.getDeclarations()?.[0];
    let list: Node | undefined;
    if (declaration && Node.isParameterDeclaration(declaration)) {
      const call = declaration.getParent()?.getParent();
      const callee = call && Node.isCallExpression(call) ? call.getExpression() : undefined;
      if (callee && Node.isPropertyAccessExpression(callee) && ["forEach", "map"].includes(callee.getName())) list = callee.getExpression();
    } else if (declaration && Node.isVariableDeclaration(declaration)) {
      const loop = declaration.getParent()?.getParent();
      if (loop && Node.isForOfStatement(loop)) list = loop.getExpression();
    }
    if (!list) return null;
    let array: Node | undefined = unwrap(list);
    let home = info;
    if (Node.isIdentifier(array)) {
      const symbol = resolveValue(info, array);
      home = (symbol && infos.get(fileOf(symbol))) || info;
      const local = array.getSymbol()?.getDeclarations()?.[0];
      array = symbol ? home.values.get(nameOf(symbol)) : local && Node.isVariableDeclaration(local) ? local.getInitializer() : undefined;
      array = array && unwrap(array);
    }
    return array && Node.isArrayLiteralExpression(array) && home === info ? array.getElements() : null;
  }

  /** Reads `r.path` for each turn of a loop. Returns the argument itself when there is no loop. */
  function perItem(info: FileInfo, args: Node[]): Node[][] {
    const looped = args.find((argument) => Node.isPropertyAccessExpression(argument) && Node.isIdentifier(argument.getExpression()));
    const id = looped && Node.isPropertyAccessExpression(looped) ? (looped.getExpression() as Identifier) : undefined;
    const items = id ? loopItems(info, id) : null;
    if (!id || !items) return [args];
    return items.map((item) =>
      args.map((argument) => {
        if (!Node.isPropertyAccessExpression(argument) || argument.getExpression().getText() !== id.getText() || !Node.isObjectLiteralExpression(item)) return argument;
        const property = item.getProperty(argument.getName());
        if (property && Node.isPropertyAssignment(property)) return property.getInitializerOrThrow();
        return property && Node.isShorthandPropertyAssignment(property) ? property.getNameNode() : argument;
      })
    );
  }

  /** The addresses a first argument gives, or null when the code does not settle them. */
  function paths(info: FileInfo, node: Node): string[] | null {
    const value = unwrap(node);
    if (Node.isArrayLiteralExpression(value)) {
      const all = value.getElements().map((element) => constString(info, element));
      return all.every((item): item is string => item !== null) ? all : null;
    }
    const text = constString(info, value);
    return text === null ? null : [text];
  }

  /** Names a middleware for the reader without copying source text. */
  const describe = (node: Node): string => {
    const value = unwrap(node);
    if (Node.isIdentifier(value)) return value.getText();
    if (Node.isPropertyAccessExpression(value)) return `${describe(value.getExpression())}.${value.getName()}`;
    if (Node.isCallExpression(value)) return describe(value.getExpression());
    return "inline function";
  };

  /** An error handler takes four parameters, and only runs when something fails. */
  const isErrorHandler = (info: FileInfo, node: Node): boolean => {
    let value: Node | undefined = unwrap(node);
    const symbol = resolveValue(info, value);
    if (symbol) {
      const home = infos.get(fileOf(symbol));
      value = home?.values.get(nameOf(symbol)) ?? home?.source.getFunction(nameOf(symbol));
    }
    return value !== undefined && (Node.isArrowFunction(value) || Node.isFunctionExpression(value) || Node.isFunctionDeclaration(value)) && value.getParameters().length === 4;
  };

  const candidates: { info: FileInfo; call: CallExpression; name: string; object: Node }[] = [];
  const calls: { info: FileInfo; call: CallExpression }[] = [];
  for (const info of infos.values()) {
    if (isTest(info.path)) continue;
    for (const call of info.source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (call.getArguments().length > 0) calls.push({ info, call });
      if (Node.isPropertyAccessExpression(callee) && (VERBS.has(callee.getName()) || ["use", "listen", "param"].includes(callee.getName()))) candidates.push({ info, call, name: callee.getName(), object: callee.getExpression() });
    }
  }

  const usesExpress = [...infos.values()].some((info) => [...info.bindings.values()].some((binding) => binding.target.type === "package" && /^express(-promise-router)?$/.test(binding.target.pkg)) || /require\(\s*["']express["']\s*\)/.test(info.source.getFullText()));
  if (!usesExpress) return { served: [] as Served[], startupFiles, unnamed };

  // `registerRoutes(app)` and `require("./routes")(app)`: the parameter is that app. Twice, for a function that passes it on.
  for (let round = 0; round < 3; round++) {
    for (const { info, call } of calls) {
      const target = resolveValue(info, call.getExpression());
      if (!target) continue;
      call.getArguments().forEach((argument, index) => {
        if (Node.isObjectLiteralExpression(argument)) {
          for (const property of argument.getProperties()) {
            const given = Node.isPropertyAssignment(property) ? property.getInitializer() : Node.isShorthandPropertyAssignment(property) ? property.getNameNode() : undefined;
            if (!given || !Node.isIdentifier(given) || !("getName" in property)) continue;
            const declared = Node.isShorthandPropertyAssignment(property) ? property.getValueSymbol()?.getDeclarations()?.[0] : undefined;
            const key = declared && Node.isVariableDeclaration(declared) ? routerKey(info, declared.getNameNode()) : routerKey(info, given);
            const name = (property as import("ts-morph").PropertyAssignment).getName();
            if (key && !passed.has(`${target}:${index}.${name}`)) passed.set(`${target}:${index}.${name}`, key);
          }
          return;
        }
        if (!Node.isIdentifier(argument) && !Node.isPropertyAccessExpression(argument)) return;
        const key = routerKey(info, argument);
        if (key && !passed.has(`${target}:${index}`)) passed.set(`${target}:${index}`, key);
      });
    }
  }

  const used = new Map<string, number>();
  const uniqueName = (info: FileInfo, name: string) => {
    const key = `${info.path}#${name}`;
    const count = (used.get(key) ?? 0) + 1;
    used.set(key, count);
    return count === 1 ? name : `${name} (${count})`;
  };

  for (const { info, call, name, object } of candidates) {
    const key = routerKey(info, object);
    const router = key ? routers.get(key) : undefined;
    if (!router) continue;
    if (name === "listen") {
      startupFiles.add(info.path);
      continue;
    }
    const args = call.getArguments();
    // In a chain, the source position of the method name gives the order in which calls run.
    const callee = call.getExpression();
    const order = Node.isPropertyAccessExpression(callee) ? callee.getNameNode().getStart() : call.getStart();
    const line = Node.isPropertyAccessExpression(callee) ? callee.getNameNode().getStartLineNumber() : call.getStartLineNumber();
    const method = VERBS.get(name);

    if (name === "param") {
      // `router.param("userId", load)` runs `load` before every route with `:userId`.
      const parameter = args[0] ? constString(info, args[0]) : null;
      if (parameter && args[1]) router.events.push({ type: "use", order, file: info.path, path: "", parameter, entry: context.addRegion(info, uniqueName(info, `param ${parameter}`), args.slice(1), line) });
      continue;
    }

    if (method) {
      // `router.route("/x").get(handler)` takes its address from the start of the chain.
      let base: Node = unwrap(object);
      let routed: Node | undefined;
      while (Node.isCallExpression(base)) {
        const inner = base.getExpression();
        if (!Node.isPropertyAccessExpression(inner)) break;
        if (inner.getName() === "route") {
          routed = base.getArguments()[0];
          break;
        }
        if (!VERBS.has(inner.getName())) break;
        base = unwrap(inner.getExpression());
      }
      const address = routed ?? args[0];
      const handlers = routed ? args : args.slice(1);
      if (!address || handlers.length === 0) continue; // `app.get("setting")` reads a setting.
      const found = paths(info, address);
      context.ignore(address);
      if (!found) {
        unnamed++;
        const entry = context.addRegion(info, uniqueName(info, `${method} (address not read)`), handlers, line);
        context.addUnknown(info.path, entry, address, "dynamic-url", "The address of this route is computed at runtime");
        continue;
      }
      const entry = context.addRegion(info, uniqueName(info, `${method} ${found[0] || "/"}`), handlers, line);
      for (const path of found) router.events.push({ type: "route", order, file: info.path, method, path, entry });
      continue;
    }

    // `use`: each argument is either a router to mount or a middleware.
    const ownAddress = args.length > 1 || (args[0] && constString(info, args[0]) !== null);
    for (const turn of perItem(info, args)) {
      const found = ownAddress && turn[0] ? paths(info, turn[0]) : null;
      const rest = found ? turn.slice(1) : turn;
      const prefixes = found ?? [""];
      if (found && turn[0]) context.ignore(turn[0]);
      const middleware: Node[] = [];
      for (const argument of rest) {
        const child = routerKey(info, argument);
        if (child && child !== key) {
          for (const path of prefixes) router.events.push({ type: "mount", order, file: info.path, path, child });
          // A chain such as `Router().use(a)` still has calls of its own to read.
          if (Node.isIdentifier(argument) || Node.isPropertyAccessExpression(argument)) context.ignore(argument);
        } else if (!isErrorHandler(info, argument)) {
          middleware.push(argument);
        }
      }
      if (middleware.length === 0) continue;
      const entry = context.addRegion(info, uniqueName(info, `use ${describe(middleware[0] as Node)}`), middleware, line);
      for (const path of prefixes) router.events.push({ type: "use", order, file: info.path, path, entry });
    }
  }

  // Follow mounts down from each app, gathering the start of the address and what runs first.
  const served: Served[] = [];
  const mounted = new Set([...routers.values()].flatMap((router) => router.events.flatMap((event) => (event.type === "mount" ? [event.child] : []))));
  const covers = (prefix: string, path: string) => prefix === "" || prefix === "/" || prefix === "*" || `${path}/`.startsWith(`${joinPath(prefix)}/`);
  const visit = (router: RouterInfo, prefix: string, around: AroundRef[], trail: Set<string>, origin: string | null) => {
    if (trail.has(router.key)) return;
    const next = new Set(trail).add(router.key);
    for (const event of router.events) {
      if (event.type === "use") continue;
      const before = router.events.filter((item): item is RouterEvent & { type: "use" } => item.type === "use" && (item.parameter === undefined ? (item.file !== event.file || item.order < event.order) && covers(item.path, joinPath(event.path)) : event.type === "route" && event.path.split("/").some((segment) => segment.replace(/[?*+(].*$/, "") === `:${item.parameter}`)));
      const all = [...around, ...before.map((item): AroundRef => ({ entry: item.entry, role: "middleware" }))];
      if (event.type === "route") {
        served.push({ method: event.method, url: joinPath(prefix, event.path), entry: event.entry, file: event.file, around: all, origin });
      } else {
        const child = routers.get(event.child);
        if (child) visit(child, joinPath(prefix, event.path), all, next, origin);
      }
    }
  };
  for (const router of routers.values()) {
    if (mounted.has(router.key)) continue;
    visit(router, "", [], new Set(), router.isApp ? null : router.key);
  }
  for (const router of routers.values()) if (router.isApp || router.events.length > 0) startupFiles.add(router.file);
  for (const router of routers.values()) for (const event of router.events) startupFiles.add(event.file);
  return { served, startupFiles, unnamed };
}

// ---------- NestJS ----------

const NEST_VERBS = new Map([["Get", "GET"], ["Post", "POST"], ["Put", "PUT"], ["Patch", "PATCH"], ["Delete", "DELETE"], ["Head", "HEAD"], ["Options", "OPTIONS"], ["All", "ANY"], ["Sse", "GET"]]);
const NEST_AROUND = new Set(["UseGuards", "UseInterceptors", "UsePipes"]);
const NEST_GLOBAL_TOKENS = new Set(["APP_GUARD", "APP_INTERCEPTOR", "APP_PIPE"]);
/** Decorators of methods that Nest calls without a request to an address. */
const NEST_BACKGROUND = /^(Cron|Interval|Timeout|OnEvent|EventPattern|MessagePattern|GrpcMethod|SubscribeMessage|Process|OnQueueEvent|OnWorkerEvent|Query|Mutation|Subscription|ResolveField|ResolveReference)$/;

function discoverNest(context: ServerContext) {
  const { infos, classes, packageOf, resolveValue, constString, unwrap } = context;
  const served: (Served & { controller: string; path: string })[] = [];
  const startupFiles = new Set<string>();
  const backgroundEntries: string[] = [];
  const providers = new Map<string, Set<string>>();
  const globals: AroundRef[] = [];
  let unnamed = 0;
  let globalPrefix: string | null = "";
  let prefixExcluded: string[] = [];
  let versioned = false;
  const consumers: { file: string; info: FileInfo; call: CallExpression }[] = [];

  const usesNest = [...infos.values()].some((info) => [...info.bindings.values()].some((binding) => binding.target.type === "package" && binding.target.pkg.startsWith("@nestjs/")));
  const none = { served: [] as Served[], startupFiles, backgroundEntries, providers, unnamed };
  if (!usesNest) return none;

  const fromNest = (info: FileInfo, decorator: Decorator) => packageOf(info, decorator.getNameNode())?.pkg.startsWith("@nestjs/") ?? false;
  const decorators = (info: FileInfo, node: { getDecorators(): Decorator[] }) => node.getDecorators().filter((decorator) => fromNest(info, decorator));
  const property = (node: Node | undefined, name: string): Node | undefined => {
    const value = node ? unwrap(node) : undefined;
    const found = value && Node.isObjectLiteralExpression(value) ? value.getProperty(name) : undefined;
    if (found && Node.isPropertyAssignment(found)) return found.getInitializer();
    return found && Node.isShorthandPropertyAssignment(found) ? found.getNameNode() : undefined;
  };
  /** Null when the code does not settle the address. */
  const pathsOf = (info: FileInfo, node: Node | undefined): string[] | null => {
    if (!node) return [""];
    const value = unwrap(node);
    const items = Node.isArrayLiteralExpression(value) ? value.getElements() : [value];
    const all = items.map((item) => constString(info, item));
    return all.every((item): item is string => item !== null) ? all : null;
  };
  const tokenKey = (info: FileInfo, node: Node | undefined): string | null => {
    const symbol = resolveValue(info, node);
    if (symbol) return symbol;
    const text = constString(info, node);
    return text === null ? null : `token:${text}`;
  };

  for (const info of infos.values()) {
    for (const literal of info.source.getDescendantsOfKind(SyntaxKind.ObjectLiteralExpression)) {
      const provide = property(literal, "provide");
      const provided = property(literal, "useClass") ?? property(literal, "useExisting");
      if (!provide || !provided) continue;
      const implementation = resolveValue(info, provided);
      const token = packageOf(info, provide);
      if (token && NEST_GLOBAL_TOKENS.has(token.name)) {
        globals.push({ entry: context.addRegion(info, `${token.name} (line ${literal.getStartLineNumber()})`, [provided], literal.getStartLineNumber()), role: "middleware" });
        continue;
      }
      const key = tokenKey(info, provide);
      if (key && implementation && classes.has(implementation)) (providers.get(key) ?? providers.set(key, new Set()).get(key))?.add(implementation);
    }
    for (const call of info.source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) continue;
      const name = callee.getName();
      const args = call.getArguments();
      if (name === "create" && packageOf(info, callee.getExpression())?.name === "NestFactory") startupFiles.add(info.path);
      if (!startupFiles.has(info.path) && !["forRoutes"].includes(name)) continue;
      if (name === "setGlobalPrefix") {
        globalPrefix = constString(info, args[0]);
        prefixExcluded = pathsOf(info, property(args[1], "exclude")) ?? [];
      } else if (name === "enableVersioning") {
        const type = property(args[0], "type");
        versioned = !type || type.getText().endsWith(".URI");
      } else if (/^useGlobal(Guards|Interceptors|Pipes)$/.test(name) && args.length > 0) {
        globals.push({ entry: context.addRegion(info, `${name} (line ${call.getStartLineNumber()})`, args, call.getStartLineNumber()), role: "middleware" });
      } else if (name === "forRoutes") {
        consumers.push({ file: info.path, info, call });
      }
    }
  }

  for (const owner of classes.values()) {
    const { info, node } = owner;
    if (isTest(info.path)) continue;
    const classDecorators = decorators(info, node as ClassDeclaration);
    const controller = classDecorators.find((decorator) => decorator.getName() === "Controller");
    const background = classDecorators.some((decorator) => ["WebSocketGateway", "Processor", "Resolver"].includes(decorator.getName()));
    let bases: string[] | null = [""];
    let version: string | null = null;
    const around: AroundRef[] = [];
    if (controller) {
      const argument = controller.getArguments()[0];
      const options = argument && Node.isObjectLiteralExpression(unwrap(argument)) ? argument : undefined;
      bases = options ? pathsOf(info, property(options, "path")) : pathsOf(info, argument);
      version = constString(info, property(options, "version"));
      if (argument) context.ignore(argument);
      for (const decorator of classDecorators.filter((item) => NEST_AROUND.has(item.getName()) && item.getArguments().length > 0)) {
        around.push({ entry: context.addRegion(info, `${owner.name} @${decorator.getName()}`, decorator.getArguments(), decorator.getStartLineNumber()), role: "middleware" });
      }
    }
    for (const method of node.getInstanceMethods()) {
      const own = decorators(info, method);
      const entry = `${owner.id}.${method.getName()}`;
      if (background || own.some((decorator) => NEST_BACKGROUND.test(decorator.getName()))) backgroundEntries.push(entry);
      if (!controller) continue;
      for (const decorator of own) {
        const verb = NEST_VERBS.get(decorator.getName());
        if (!verb || packageOf(info, decorator.getNameNode())?.pkg !== "@nestjs/common") continue;
        const argument = decorator.getArguments()[0];
        const endings = pathsOf(info, argument);
        if (argument) context.ignore(argument);
        if (!bases || !endings) {
          unnamed++;
          continue;
        }
        for (const base of bases) {
          for (const ending of endings) {
            const path = joinPath(base, ending);
            const prefixed = !prefixExcluded.map((item) => joinPath(item)).includes(path);
            const url = joinPath(prefixed ? (globalPrefix ?? "") : "", versioned && version ? `v${version}` : "", path);
            served.push({ method: verb, url, entry, file: info.path, around: [...globals, ...around], origin: prefixed && globalPrefix === null ? "global prefix" : null, controller: owner.id, path });
          }
        }
      }
    }
  }

  // `consumer.apply(AuthMiddleware).forRoutes(...)` runs only for the addresses it names.
  for (const { info, call } of consumers) {
    let current = unwrap(call.getExpressionIfKindOrThrow(SyntaxKind.PropertyAccessExpression).getExpression());
    let applied: Node[] = [];
    while (Node.isCallExpression(current)) {
      const callee = current.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) break;
      if (callee.getName() === "apply") applied = current.getArguments();
      current = unwrap(callee.getExpression());
    }
    if (applied.length === 0) continue;
    const entry = context.addRegion(info, `middleware (line ${call.getStartLineNumber()})`, applied, call.getStartLineNumber());
    for (const argument of call.getArguments()) {
      context.ignore(argument);
      const controller = resolveValue(info, argument);
      const path = constString(info, argument) ?? constString(info, property(argument, "path"));
      const verb = property(argument, "method")?.getText().split(".").pop();
      const pattern = path === null ? null : startMatcher(path);
      for (const route of served) {
        const matches = controller ? route.controller === controller : pattern !== null && pattern.test(samplePath(route.path)) && (!verb || verb === "ALL" || verb === route.method);
        if (matches) route.around = [{ entry, role: "middleware" }, ...route.around];
      }
    }
  }
  return { ...none, served: served as Served[], unnamed };
}
