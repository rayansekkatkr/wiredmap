import { Node, SyntaxKind, type CallExpression, type ClassDeclaration, type Decorator, type Identifier } from "ts-morph";
import type { AroundRef, Coverage, RouteHandler, RouteNode, UnknownReason } from "../types.js";
import type { ClassInfo, FileInfo } from "./analyze.js";
import { Addresses } from "./addresses.js";
import { routeMatcher, runsFor, samplePath, startOfRoute } from "./next.js";
import { appFolder } from "./shared.js";

/** What the analyser lends to route discovery. */
export interface ServerContext {
  infos: Map<string, FileInfo>;
  classes: Map<string, ClassInfo>;
  packageOf(info: FileInfo, node: Node | undefined): { pkg: string; name: string } | null;
  resolveValue(info: FileInfo, node: Node | undefined): string | null;
  constString(info: FileInfo, node: Node | undefined): string | null;
  instanceClass(info: FileInfo, node: Node | undefined): ClassInfo | null;
  unwrap(node: Node): Node;
  /** A test builds small apps of its own, and mounts the real routers elsewhere. */
  isTest(path: string): boolean;
  /** Files each file imports. */
  importGraph: Map<string, Set<string>>;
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

const VERBS = new Map([["get", "GET"], ["post", "POST"], ["put", "PUT"], ["patch", "PATCH"], ["delete", "DELETE"], ["head", "HEAD"], ["options", "OPTIONS"], ["all", "ANY"]]);
const fileOf = (symbolId: string) => symbolId.slice(0, symbolId.lastIndexOf("#"));
const nameOf = (symbolId: string) => symbolId.slice(symbolId.lastIndexOf("#") + 1);

/** Joins address pieces, so `/api/` and `users/` give `/api/users`. */
export function joinPath(...pieces: string[]): string {
  return `/${pieces.flatMap((piece) => piece.split("/")).filter(Boolean).join("/")}`;
}

/** An address that `forRoutes` or `exclude` names, for one method or for all. */
interface Rule {
  path: string;
  matcher: RegExp;
  verb: string | undefined;
}

interface Served {
  method: string;
  url: string;
  entry: string;
  file: string;
  around: AroundRef[];
  /** Null when the whole address is known. Otherwise the router where the known part begins. */
  origin: string | null;
  /** The server that answers. Two servers of one monorepo can have the same address. */
  app: { key: string; file: string };
}

/**
 * Gives every route an id of its own. Pages and API routes of Next.js keep the plain `route:/users`, then complete
 * addresses. A second route with the same address names the folder of its server.
 */
export function nameRoutes(routes: RouteNode[]) {
  const ids = new Set<string>();
  const rank = (route: RouteNode) => (route.framework.startsWith("next-") ? 0 : 1) + (route.prefixUnknown ? 2 : 0);
  for (const route of [...routes].sort((a, b) => rank(a) - rank(b))) {
    const plain = `route:${route.url}`;
    const names = [plain, `${plain} (${route.prefixUnknown ? route.file : route.app || route.framework})`, `${plain} (${route.file})`];
    let id = names.find((name) => !ids.has(name));
    for (let count = 2; id === undefined; count++) if (!ids.has(`${names[2]} ${count}`)) id = `${names[2]} ${count}`;
    ids.add(id);
    route.id = id;
  }
}

/** One route per server and address, with one handler per method. The first registration of a method wins, as it does at runtime. */
export function groupRoutes(served: Served[], framework: RouteNode["framework"], limits: string[]): RouteNode[] {
  let repeated = 0;
  const routes = new Map<string, RouteNode>();
  // Complete addresses come first, so that they keep the plain name.
  for (const item of [...served].sort((a, b) => Number(a.origin !== null) - Number(b.origin !== null))) {
    const key = `${item.app.key} ${item.origin ?? ""} ${item.url}`;
    const route: RouteNode = routes.get(key) ?? { id: "", app: appFolder(item.app.file), url: item.url, framework, kind: "api", file: item.file, methods: [], groups: [], layouts: [], entrySymbols: [], handlers: [] };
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
  const limits: string[] = [...nest.limits];
  const routes = groupRoutes(express.served, "express", limits);
  routes.push(...groupRoutes(nest.served, "nestjs", limits));
  const unnamed = express.unnamed + nest.unnamed;
  if (unnamed > 0) limits.push(`${unnamed} route(s) with an address computed at runtime are not shown.`);
  if (express.unplaced > 0) limits.push(`${express.unplaced} call(s) look like routes but are not shown: what they are registered on could not be read, or belongs to a framework the scan does not know.`);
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
  let unplaced = 0;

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
      if (!Node.isPropertyAccessExpression(callee) || !(VERBS.has(callee.getName()) || ["use", "route", "param", "set", "enable", "disable", "engine"].includes(callee.getName()))) break;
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

  /** `args.app.get("/health", (req, res) => ...)`. A client such as axios takes no function after the address. */
  const looksLikeRoute = (info: FileInfo, call: CallExpression, object: Node): boolean => {
    const args = call.getArguments();
    const last = args.length > 1 ? unwrap(args.at(-1) as Node) : undefined;
    if (!args[0] || !last || !constString(info, args[0])?.startsWith("/")) return false;
    let start = unwrap(object);
    while (Node.isPropertyAccessExpression(start) || Node.isCallExpression(start)) start = unwrap(start.getExpression());
    // `http.get("/users", () => ...)` of a library that fakes answers in tests.
    if (packageOf(info, start)) return false;
    // `app.get("/inbox", checks, wrap(handler))`, where the name leaves little doubt.
    const name = unwrap(object);
    if (/(^|\.)(app|router|server|fastify)$/i.test(name.getText()) && !Node.isObjectLiteralExpression(last)) return true;
    const symbol = resolveValue(info, last);
    const home = symbol ? infos.get(fileOf(symbol)) : undefined;
    return Node.isArrowFunction(last) || Node.isFunctionExpression(last) || (symbol !== null && home !== undefined && functionBehind(home, nameOf(symbol)) !== undefined);
  };

  const candidates: { info: FileInfo; call: CallExpression; name: string; object: Node }[] = [];
  const calls: { info: FileInfo; call: CallExpression }[] = [];
  for (const info of infos.values()) {
    if (context.isTest(info.path)) continue;
    for (const call of info.source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (call.getArguments().length > 0) calls.push({ info, call });
      if (Node.isPropertyAccessExpression(callee) && (VERBS.has(callee.getName()) || ["use", "listen", "param"].includes(callee.getName()))) candidates.push({ info, call, name: callee.getName(), object: callee.getExpression() });
    }
  }

  const usesExpress = [...infos.values()].some((info) => [...info.bindings.values()].some((binding) => binding.target.type === "package" && /^express(-promise-router)?$/.test(binding.target.pkg)) || /require\(\s*["']express["']\s*\)/.test(info.source.getFullText()));
  // Fastify or Hono routes are written the same way. They are not read, and the report says so.
  if (!usesExpress) return { served: [] as Served[], startupFiles, unnamed, unplaced: candidates.filter(({ info, call, name, object }) => VERBS.has(name) && looksLikeRoute(info, call, object)).length };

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
    if (!router) {
      if (VERBS.has(name) && looksLikeRoute(info, call, object)) unplaced++;
      continue;
    }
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
  const addresses = new Addresses();
  const decided = new Map<string, AroundRef["only"] | null>();
  /** Null when `app.use(path, ...)` never runs for a route, undefined when it always does. */
  const partOf = (path: string, url: string): AroundRef["only"] | null => {
    const key = `${path} ${url}`;
    const known = decided.get(key);
    if (known !== undefined || decided.has(key)) return known;
    const [start, whole] = [path, url].map((item) => item.split("/").filter(Boolean)) as [string[], string[]];
    const isFree = (segment: string | undefined) => segment !== undefined && /[:*?+(){}[\]]/.test(segment);
    const at = start.findIndex((segment, index) => segment !== whole[index]);
    let only: AroundRef["only"] | null;
    if (at === -1) only = undefined;
    else if (!isFree(start[at]) && !whole.slice(0, at + 1).some(isFree)) only = null;
    else {
      const cut = start.findIndex((segment) => /[*({]/.test(segment));
      // Of a segment such as `ftp(?!/old)`, only how it starts is sure.
      const head = cut === -1 ? "" : ((start[cut] as string).match(/^[^:*?+({]*/) as RegExpMatchArray)[0];
      const rule = { matcher: startOfRoute((cut === -1 ? start : start.slice(0, cut)).join("/"), head), isSure: cut === -1 || (cut === start.length - 1 && head === "") };
      const runs = runsFor(addresses, [rule], url);
      only = runs === "never" ? null : runs === "always" ? undefined : { written: joinPath(path), runs: [{ matches: rule.matcher.source, ...(rule.isSure ? {} : { when: path }) }], except: [] };
    }
    decided.set(key, only);
    return only;
  };
  /** What runs before a route. `path` is the whole start of the addresses it was registered for. */
  type Pending = { entry: string; path: string };
  const aroundFor = (pending: Pending[], url: string): AroundRef[] => {
    const found = new Map<string, AroundRef>();
    for (const { entry, path } of pending) {
      const only = partOf(path, url);
      const before = found.get(entry);
      if (only === null || (before && !before.only)) continue;
      // `app.use(["/a", "/b"], auth)` is one middleware for both.
      if (only && before?.only) found.set(entry, { ...before, only: { ...only, written: `${before.only.written}, ${only.written}`, runs: [...before.only.runs, ...only.runs] } });
      else found.set(entry, { entry, role: "middleware", ...(only ? { sometimes: true, only } : {}) });
    }
    return [...found.values()];
  };
  const visit = (router: RouterInfo, prefix: string, around: Pending[], trail: Set<string>, origin: string | null, app: Served["app"]) => {
    if (trail.has(router.key)) return;
    const next = new Set(trail).add(router.key);
    for (const event of router.events) {
      if (event.type === "use") continue;
      const before = router.events.filter((item): item is RouterEvent & { type: "use" } => item.type === "use" && (item.parameter === undefined ? item.file !== event.file || item.order < event.order : event.type === "route" && event.path.split("/").some((segment) => segment.replace(/[?*+(].*$/, "") === `:${item.parameter}`)));
      const all = [...around, ...before.map((item): Pending => ({ entry: item.entry, path: item.parameter === undefined && !/^\/?$/.test(item.path) ? joinPath(prefix, item.path) : prefix }))];
      if (event.type === "route") {
        const url = joinPath(prefix, event.path);
        served.push({ method: event.method, url, entry: event.entry, file: event.file, around: aroundFor(all, url), origin, app });
      } else {
        const child = routers.get(event.child);
        if (child) visit(child, joinPath(prefix, event.path), all, next, origin, app);
      }
    }
  };
  for (const router of routers.values()) {
    if (mounted.has(router.key)) continue;
    visit(router, "", [], new Set(), router.isApp ? null : router.key, { key: router.key, file: router.file });
  }
  for (const router of routers.values()) if (router.isApp || router.events.length > 0) startupFiles.add(router.file);
  for (const router of routers.values()) for (const event of router.events) startupFiles.add(event.file);
  return { served, startupFiles, unnamed, unplaced };
}

// ---------- NestJS ----------

const NEST_VERBS = new Map([["Get", "GET"], ["Post", "POST"], ["Put", "PUT"], ["Patch", "PATCH"], ["Delete", "DELETE"], ["Head", "HEAD"], ["Options", "OPTIONS"], ["All", "ANY"], ["Sse", "GET"]]);
const NEST_AROUND = new Map<string, AroundRef["role"]>([["UseGuards", "guard"], ["UseInterceptors", "interceptor"], ["UsePipes", "pipe"]]);
const NEST_GLOBAL_TOKENS = new Map<string, AroundRef["role"]>([["APP_GUARD", "guard"], ["APP_INTERCEPTOR", "interceptor"], ["APP_PIPE", "pipe"]]);
const NEST_GLOBAL_CALLS = new Map<string, AroundRef["role"]>([["useGlobalGuards", "guard"], ["useGlobalInterceptors", "interceptor"], ["useGlobalPipes", "pipe"], ["use", "middleware"]]);
/** Decorators of methods that Nest calls without a request to an address. */
const NEST_BACKGROUND = /^(Cron|Interval|Timeout|OnEvent|EventPattern|MessagePattern|GrpcMethod|SubscribeMessage|Process|OnQueueEvent|OnWorkerEvent|Query|Mutation|Subscription|ResolveField|ResolveReference)$/;

/** A server started with `NestFactory.create`, with the settings that only count for it. */
interface NestApp {
  key: string;
  file: string;
  /** Every file that starts it, such as `main.ts` and a script that writes its documentation. */
  files: Set<string>;
  /** Classes of the modules it loads, or null when the code does not settle them. */
  modules: Set<string> | null;
  controllers: Set<string>;
  prefix: string | null;
  excluded: string[];
  versioned: boolean;
  around: AroundRef[];
}

function discoverNest(context: ServerContext) {
  const { infos, classes, packageOf, resolveValue, constString, unwrap } = context;
  const served: (Served & { controller: string; path: string })[] = [];
  const startupFiles = new Set<string>();
  const backgroundEntries: string[] = [];
  const providers = new Map<string, Set<string>>();
  let unnamed = 0;
  /** Controllers with routes that no method declares. */
  let generated = 0;
  const limits: string[] = [];
  const consumers: { file: string; info: FileInfo; call: CallExpression }[] = [];

  const usesNest = [...infos.values()].some((info) => [...info.bindings.values()].some((binding) => binding.target.type === "package" && binding.target.pkg.startsWith("@nestjs/")));
  const none = { served: [] as Served[], startupFiles, backgroundEntries, providers, unnamed, limits };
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

  /** Names the classes or functions given, for the reader, without copying source text. */
  const naming = (nodes: Node[]): string =>
    nodes
      .map((node) => {
        const value = unwrap(node);
        const named = Node.isNewExpression(value) || Node.isCallExpression(value) ? unwrap(value.getExpression()) : value;
        return Node.isIdentifier(named) ? named.getText() : Node.isPropertyAccessExpression(named) ? named.getName() : "inline code";
      })
      .join(", ");

  // ----- Apps: each one has its own prefix, guards and controllers.

  /** Classes named in a list of modules or controllers, through `forwardRef`, `forRoot` and lists kept elsewhere. */
  const classesIn = (info: FileInfo, node: Node | undefined, depth = 0): string[] => {
    if (!node || depth > 4) return [];
    const names = [...(Node.isIdentifier(node) ? [node] : []), ...node.getDescendantsOfKind(SyntaxKind.Identifier)];
    return names.flatMap((name) => {
      const symbol = resolveValue(info, name);
      if (!symbol) return [];
      if (classes.has(symbol)) return [symbol];
      const home = infos.get(fileOf(symbol));
      const held = home?.values.get(nameOf(symbol));
      return home && held && held !== node && !node.getAncestors().includes(held) ? classesIn(home, held, depth + 1) : [];
    });
  };
  /** `imports` and `controllers` of a module, in its decorator or in what `forRoot()` returns. */
  const listed = (id: string, name: string): string[] => {
    const owner = classes.get(id);
    return owner ? owner.node.getDescendantsOfKind(SyntaxKind.ObjectLiteralExpression).flatMap((literal) => classesIn(owner.info, property(literal, name))) : [];
  };
  const isScript = (path: string) => /(^|\/)(bin|scripts?|tools?)\//.test(path);
  const apps: NestApp[] = [];
  for (const info of infos.values()) {
    if (context.isTest(info.path)) continue;
    for (const call of info.source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee) || callee.getName() !== "create" || packageOf(info, callee.getExpression())?.name !== "NestFactory") continue;
      startupFiles.add(info.path);
      const start = classesIn(info, call.getArguments()[0]);
      // The same module started twice is the same server.
      const key = start.length > 0 ? [...start].sort().join() : `${info.path}@${call.getPos()}`;
      const same = apps.find((app) => app.key === key);
      if (same) {
        same.files.add(info.path);
        if (isScript(same.file) && !isScript(info.path)) same.file = info.path;
        continue;
      }
      const modules = new Set(start);
      for (const id of modules) for (const next of listed(id, "imports")) modules.add(next);
      const controllers = new Set([...modules].flatMap((id) => listed(id, "controllers")));
      apps.push({ key, file: info.path, files: new Set([info.path]), modules: start.length > 0 ? modules : null, controllers, prefix: "", excluded: [], versioned: false, around: [] });
    }
  }
  // Without `NestFactory.create`, as in a library of modules, everything counts as one app.
  if (apps.length === 0) apps.push({ key: "nest", file: "", files: new Set(), modules: null, controllers: new Set(), prefix: "", excluded: [], versioned: false, around: [] });
  const shared = (a: string, b: string) => {
    const left = a.split("/");
    const right = b.split("/");
    let count = 0;
    while (count < left.length - 1 && left[count] === right[count]) count++;
    return count;
  };
  /** The app whose file is closest, for code that no module list leads to. */
  const closest = (file: string): NestApp[] => {
    const best = Math.max(...apps.map((app) => shared(app.file, file)));
    const near = apps.filter((app) => shared(app.file, file) === best);
    return near.length > 0 ? near : apps;
  };
  /** Apps set up by this file: its own, or the ones whose start calls a helper written here. */
  const appsOf = (file: string): NestApp[] => {
    if (apps.length === 1) return apps;
    const own = apps.filter((app) => app.files.has(file));
    if (own.length > 0) return own;
    const callers = apps.filter((app) => [...app.files].some((start) => context.importGraph.get(start)?.has(file)));
    return callers.length > 0 ? callers : apps;
  };
  const appsWithModule = (id: string | null, file: string): NestApp[] => {
    if (apps.length === 1) return apps;
    const loaded = id === null ? [] : apps.filter((app) => app.modules?.has(id));
    return loaded.length > 0 ? loaded : closest(file);
  };
  const appsWithController = (id: string, file: string): NestApp[] => {
    if (apps.length === 1) return apps;
    const loaded = apps.filter((app) => app.controllers.has(id));
    return loaded.length > 0 ? loaded : closest(file);
  };
  const classAround = (info: FileInfo, node: Node): string | null => {
    const found = node.getFirstAncestor((item) => Node.isClassDeclaration(item));
    return [...classes.values()].find((item) => item.info === info && item.node === found)?.id ?? null;
  };
  /** `app` in `app.useGlobalGuards(...)`: made by NestFactory, or received as an `INestApplication`. */
  const isNestApp = (info: FileInfo, node: Node): boolean => {
    const value = unwrap(node);
    const declaration = Node.isIdentifier(value) ? value.getSymbol()?.getDeclarations()?.[0] : undefined;
    if (!declaration) return false;
    if (Node.isParameterDeclaration(declaration)) return /^(INestApplication|NestExpressApplication|NestFastifyApplication)\b/.test(declaration.getTypeNode()?.getText() ?? "");
    if (!Node.isVariableDeclaration(declaration)) return false;
    const type = declaration.getTypeNode()?.getText() ?? "";
    return /^(INestApplication|NestExpressApplication|NestFastifyApplication)\b/.test(type) || /\bNestFactory\b/.test(declaration.getInitializer()?.getText() ?? "");
  };

  for (const info of infos.values()) {
    if (context.isTest(info.path)) continue;
    for (const literal of info.source.getDescendantsOfKind(SyntaxKind.ObjectLiteralExpression)) {
      const provide = property(literal, "provide");
      const provided = property(literal, "useClass") ?? property(literal, "useExisting") ?? property(literal, "useFactory") ?? property(literal, "useValue");
      if (!provide || !provided) continue;
      const token = packageOf(info, provide);
      const role = token ? NEST_GLOBAL_TOKENS.get(token.name) : undefined;
      if (token && role) {
        const around: AroundRef = { entry: context.addRegion(info, `${token.name} ${naming([provided])} (line ${literal.getStartLineNumber()})`, [provided], literal.getStartLineNumber()), role };
        for (const app of appsWithModule(classAround(info, literal), info.path)) app.around.push(around);
        continue;
      }
      const implementation = resolveValue(info, provided);
      const key = tokenKey(info, provide);
      if (key && implementation && classes.has(implementation)) (providers.get(key) ?? providers.set(key, new Set()).get(key))?.add(implementation);
    }
    for (const call of info.source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) continue;
      const name = callee.getName();
      const args = call.getArguments();
      if (name === "forRoutes") {
        consumers.push({ file: info.path, info, call });
        continue;
      }
      const role = NEST_GLOBAL_CALLS.get(name);
      if (!role && name !== "setGlobalPrefix" && name !== "enableVersioning") continue;
      if (!isNestApp(info, callee.getExpression()) && (name === "use" || !apps.some((app) => app.files.has(info.path)))) continue;
      if (name === "setGlobalPrefix") {
        for (const app of appsOf(info.path)) {
          app.prefix = constString(info, args[0]);
          app.excluded = pathsOf(info, property(args[1], "exclude")) ?? [];
        }
      } else if (name === "enableVersioning") {
        const type = property(args[0], "type");
        for (const app of appsOf(info.path)) app.versioned = !type || type.getText().endsWith(".URI");
      } else if (role) {
        // `app.use("/docs", handler)` runs for some addresses only, and is not about the routes of a controller.
        if (args.length === 0 || (name === "use" && args.length > 1)) continue;
        const around: AroundRef = { entry: context.addRegion(info, `${name} ${naming(args)} (line ${call.getStartLineNumber()})`, args, call.getStartLineNumber()), role };
        for (const app of appsOf(info.path)) app.around.push(around);
      }
    }
  }

  // ----- Controllers.

  /** Guards, interceptors and pipes of a class or a method, including those inside a decorator of the project's own. */
  const aroundOf = (info: FileInfo, node: { getDecorators(): Decorator[] }, name: string): AroundRef[] => {
    const found: AroundRef[] = [];
    for (const decorator of node.getDecorators()) {
      const role = NEST_AROUND.get(decorator.getName());
      if (role && fromNest(info, decorator)) {
        if (decorator.getArguments().length > 0) found.push({ entry: context.addRegion(info, `${name} @${decorator.getName()}(${naming(decorator.getArguments())})`, decorator.getArguments(), decorator.getStartLineNumber()), role });
        continue;
      }
      found.push(...composed(info, decorator.getNameNode()));
    }
    return found;
  };
  const known = new Map<string, AroundRef[]>();
  const isConditional = (node: Node, inside: Node) => node.getAncestors().some((item) => item !== inside && item.getPos() >= inside.getPos() && (Node.isIfStatement(item) || Node.isConditionalExpression(item) || (Node.isBinaryExpression(item) && ["&&", "||", "??"].includes(item.getOperatorToken().getText()))));
  /** `const Admin = () => applyDecorators(UseGuards(AdminGuard))`, used as `@Admin()`. */
  const composed = (info: FileInfo, node: Node, depth = 0): AroundRef[] => {
    const symbol = depth > 3 ? null : resolveValue(info, node);
    if (!symbol) return [];
    const ready = known.get(symbol);
    if (ready) return ready;
    const found: AroundRef[] = [];
    known.set(symbol, found);
    const home = infos.get(fileOf(symbol));
    const body = home?.values.get(nameOf(symbol)) ?? home?.source.getFunction(nameOf(symbol));
    if (!home || !body) return found;
    for (const call of [...(Node.isCallExpression(body) ? [body] : []), ...body.getDescendantsOfKind(SyntaxKind.CallExpression)]) {
      const from = packageOf(home, call.getExpression());
      const role = from?.pkg.startsWith("@nestjs/") ? NEST_AROUND.get(from.name) : undefined;
      const sometimes = isConditional(call, body);
      if (role && from && call.getArguments().length > 0) found.push({ entry: context.addRegion(home, `${nameOf(symbol)} @${from.name}(${naming(call.getArguments())}) (line ${call.getStartLineNumber()})`, call.getArguments(), call.getStartLineNumber()), role, ...(sometimes ? { sometimes } : {}) });
      else if (!from && Node.isIdentifier(call.getExpression())) found.push(...composed(home, call.getExpression(), depth + 1).map((item) => (sometimes ? { ...item, sometimes } : item)));
    }
    return found;
  };

  /** An argument, with the file it is written in. Undefined when it is left out. */
  type Written = { info: FileInfo; node: Node } | undefined;
  /** `@Controller("users")`, also as `@Api("users")` with `const Api = (name) => applyDecorators(Controller(name), ...)`. */
  const named = (info: FileInfo, node: { getDecorators(): Decorator[] }, names: ReadonlySet<string> | ReadonlyMap<string, unknown>): { name: string; first: Written }[] =>
    node.getDecorators().flatMap((decorator) => {
      const args = decorator.getArguments();
      if (fromNest(info, decorator)) {
        if (!names.has(decorator.getName())) return [];
        if (args[0]) context.ignore(args[0]);
        return [{ name: decorator.getName(), first: args[0] && { info, node: args[0] } }];
      }
      return insideComposed(
        info,
        decorator.getNameNode(),
        args.map((item) => ({ info, node: item })),
        names
      );
    });
  function insideComposed(info: FileInfo, callee: Node, given: Written[], names: ReadonlySet<string> | ReadonlyMap<string, unknown>, depth = 0): { name: string; first: Written }[] {
    const symbol = depth > 3 ? null : resolveValue(info, callee);
    const home = symbol ? infos.get(fileOf(symbol)) : undefined;
    const body = symbol && home ? (home.values.get(nameOf(symbol)) ?? home.source.getFunction(nameOf(symbol))) : undefined;
    if (!home || !body) return [];
    const value = unwrap(body);
    const parameters = Node.isArrowFunction(value) || Node.isFunctionExpression(value) || Node.isFunctionDeclaration(value) ? value.getParameters() : [];
    const placed = (argument: Node | undefined): Written => {
      if (!argument) return undefined;
      const index = Node.isIdentifier(argument) ? parameters.findIndex((parameter) => parameter.getName() === argument.getText()) : -1;
      if (index < 0) return { info: home, node: argument };
      const standard = parameters[index]?.getInitializer();
      return given[index] ?? (standard && { info: home, node: standard });
    };
    return [...(Node.isCallExpression(value) ? [value] : []), ...value.getDescendantsOfKind(SyntaxKind.CallExpression)].flatMap((call) => {
      const from = packageOf(home, call.getExpression());
      if (from) {
        if (from.pkg !== "@nestjs/common" || !names.has(from.name)) return [];
        const argument = call.getArguments()[0];
        // `Controller({ path: name })`: the name inside the object is the one given.
        const path = property(argument, "path");
        return [{ name: from.name, first: path ? placed(path) : placed(argument) }];
      }
      return Node.isIdentifier(call.getExpression()) ? insideComposed(home, call.getExpression(), call.getArguments().map(placed), names, depth + 1) : [];
    });
  }
  /** A class and the ones it extends in the project. NestJS also serves the routes written in a parent. */
  const lineage = (owner: ClassInfo): ClassInfo[] => {
    const found = [owner];
    for (let current = owner; found.length < 10; ) {
      const symbol = resolveValue(current.info, current.node.getExtends()?.getExpression());
      const parent = symbol ? classes.get(symbol) : undefined;
      if (!parent || found.includes(parent)) break;
      found.push(parent);
      current = parent;
    }
    return found;
  };
  const CLASS_KINDS = new Set(["Controller", "WebSocketGateway", "Processor", "Resolver"]);
  const controllers = new Set<ClassInfo>();
  const withRoutes = new Set<ClassInfo>();

  for (const owner of classes.values()) {
    const { info, node } = owner;
    if (context.isTest(info.path)) continue;
    const kinds = named(info, node as ClassDeclaration, CLASS_KINDS);
    const controller = kinds.find((kind) => kind.name === "Controller");
    const background = kinds.some((kind) => kind.name !== "Controller");
    let bases: string[] | null = [""];
    let version: string | null = null;
    let around: AroundRef[] = [];
    if (controller) {
      const argument = controller.first?.node;
      const home = controller.first?.info ?? info;
      const options = argument && Node.isObjectLiteralExpression(unwrap(argument)) ? argument : undefined;
      bases = options ? pathsOf(home, property(options, "path")) : pathsOf(home, argument);
      version = constString(home, property(options, "version"));
      around = aroundOf(info, node as ClassDeclaration, owner.name);
      // What protects a parent class counts, unless this class sets its own.
      for (const parent of lineage(owner).slice(1)) {
        const own = new Set(around.map((item) => item.role));
        around.push(...aroundOf(parent.info, parent.node as ClassDeclaration, parent.name).filter((item) => !own.has(item.role)));
      }
    }
    const written = new Set<string>();
    const methods = (controller ? lineage(owner) : [owner]).flatMap((home) =>
      home.node.getInstanceMethods().flatMap((method) => {
        if (written.has(method.getName())) return [];
        written.add(method.getName());
        return [{ home, method }];
      })
    );
    if (controller) for (const home of lineage(owner)) controllers.add(home);
    // `extends CrudController(User)`, or `@Crud({ model: User })` from a library, on a class that declares no route itself.
    const isBuilt = node.getExtends() && Node.isCallExpression(node.getExtendsOrThrow().getExpression());
    const isDecorated = (node as ClassDeclaration).getDecorators().some((item) => /crud|resource|rest/i.test(item.getName()) && !fromNest(info, item));
    if (controller && (isBuilt || isDecorated)) generated++;
    for (const { home, method } of methods) {
      const { info } = home;
      const own = decorators(info, method);
      const entry = `${home.id}.${method.getName()}`;
      if (background || own.some((decorator) => NEST_BACKGROUND.test(decorator.getName()))) backgroundEntries.push(entry);
      const verbs = named(info, method, NEST_VERBS);
      if (verbs.length > 0) withRoutes.add(home);
      if (!controller) continue;
      const aroundMethod = verbs.length > 0 ? aroundOf(info, method, `${home.name}.${method.getName()}`) : [];
      for (const { name: verb, first } of verbs) {
        const endings = pathsOf(first?.info ?? info, first?.node);
        if (!bases || !endings) {
          unnamed++;
          continue;
        }
        for (const app of appsWithController(owner.id, info.path)) {
          for (const base of bases) {
            for (const ending of endings) {
              const path = joinPath(base, ending);
              const prefixed = !app.excluded.map((item) => joinPath(item)).includes(path);
              const url = joinPath(prefixed ? (app.prefix ?? "") : "", app.versioned && version ? `v${version}` : "", path);
              served.push({ method: NEST_VERBS.get(verb) as string, url, entry, file: info.path, around: [...app.around, ...around, ...aroundMethod], origin: prefixed && app.prefix === null ? "global prefix" : null, app: { key: app.key, file: app.file || info.path }, controller: owner.id, path });
            }
          }
        }
      }
    }
  }

  const orphans = [...withRoutes].filter((item) => !controllers.has(item)).length;
  if (orphans > 0) limits.push(`${orphans} NestJS class(es) have methods that answer requests, but no controller address the scan could read. Their routes are not shown.`);
  if (generated > 0) limits.push(`${generated} NestJS controller(s) get routes from a library or from a class that a function builds. Those routes are not shown.`);

  // `consumer.apply(AuthMiddleware).forRoutes(...)` runs only for the addresses it names.
  const addresses = new Addresses();
  for (const { info, call } of consumers) {
    let current = unwrap(call.getExpressionIfKindOrThrow(SyntaxKind.PropertyAccessExpression).getExpression());
    let applied: Node[] = [];
    const excluded: Rule[] = [];
    const ruleOf = (argument: Node) => {
      const path = constString(info, argument) ?? constString(info, property(argument, "path"));
      const verb = property(argument, "method")?.getText().split(".").pop();
      return path === null ? null : { path, matcher: startMatcher(path), verb: verb === "ALL" ? undefined : verb };
    };
    while (Node.isCallExpression(current)) {
      const callee = current.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) break;
      if (callee.getName() === "apply") applied = current.getArguments();
      if (callee.getName() === "exclude") excluded.push(...current.getArguments().flatMap((argument) => ruleOf(argument) ?? []));
      current = unwrap(callee.getExpression());
    }
    if (applied.length === 0) continue;
    const entry = context.addRegion(info, `middleware ${naming(applied)} (line ${call.getStartLineNumber()})`, applied, call.getStartLineNumber());
    const inApps = new Set(appsWithModule(classAround(info, call), info.path).map((app) => app.key));
    /** `/users/me` is one of the addresses of `/users/:id`, so a rule can count for a part of a route. */
    const forMethod = (route: (typeof served)[number], rules: Rule[]) => rules.filter((rule) => !rule.verb || rule.verb === route.method);
    const covers = (route: (typeof served)[number], rules: Rule[]) => {
      const own = forMethod(route, rules).map((rule) => ({ matcher: rule.matcher, isSure: true }));
      return own.length === 0 ? "never" : runsFor(addresses, own, route.path);
    };
    const given = call.getArguments().map((argument) => {
      context.ignore(argument);
      return { controller: resolveValue(info, argument), rule: ruleOf(argument) };
    });
    for (const route of served) {
      if (!inApps.has(route.app.key)) continue;
      const isNamed = given.some(({ controller }) => controller && route.controller === controller);
      const rules = given.flatMap(({ controller, rule }) => (controller || !rule ? [] : [rule]));
      const runs = isNamed ? "always" : covers(route, rules);
      const left = covers(route, excluded);
      if (runs === "never" || left === "always") continue;
      const [own, except] = [isNamed ? [] : forMethod(route, rules), forMethod(route, excluded)];
      const paths = (list: Rule[]) => list.map(({ path }) => joinPath(path)).join(", ");
      const only: Coverage = { written: `${paths(own) || "its controller"}${except.length > 0 ? ` except ${paths(except)}` : ""}`, runs: isNamed ? [{ matches: "^" }] : own.map(({ matcher }) => ({ matches: matcher.source })), except: except.map(({ matcher }) => matcher.source) };
      route.around = [{ entry, role: "middleware", ...(runs === "sometimes" || left === "sometimes" ? { sometimes: true, only } : {}) }, ...route.around];
    }
  }
  return { ...none, served: served as Served[], unnamed, limits };
}
