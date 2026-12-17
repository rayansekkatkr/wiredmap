import type { SyntaxNode } from "@lezer/common";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import type { AroundRef, Edge, EdgeKind, EdgeState, ModelNode, RouteNode, ServiceNode, SymbolNode, UnknownNote, UnknownReason } from "../types.js";
import { MODULE_SYMBOL } from "./trace.js";
import { pythonServiceFor } from "./packages.js";
import { annotation, childOf, children, descendants, dotted, parsePython, readArguments, readAssignment, readImport, readParameters, stringValue, unwrap, type Arguments, type Parameter } from "./pythonTree.js";
import { groupRoutes, joinPath } from "./server.js";
import { DATABASE_HANDLE, DATABASE_NAME, isRegistry, REGISTRY_NOTE, SHARED_STATE, testsUsedByApp, withoutLogin } from "./shared.js";
import type { TableNames } from "./tables.js";

/** Standard library modules, so that a project file with the same name is not mistaken for them. */
const STANDARD = new Set("abc argparse array ast asyncio base64 binascii bisect builtins calendar collections concurrent contextlib contextvars copy csv ctypes dataclasses datetime decimal difflib email enum errno fnmatch functools gc getpass glob gzip hashlib heapq hmac html http importlib inspect io ipaddress itertools json keyword logging math mimetypes multiprocessing numbers operator os pathlib pickle pkgutil platform pprint queue random re secrets select shlex shutil signal smtplib socket sqlite3 ssl stat statistics string struct subprocess sys tempfile textwrap threading time timeit tomllib traceback types typing unicodedata unittest urllib uuid warnings weakref xml zipfile zlib zoneinfo __future__".split(" "));

const VERBS = new Map([["get", "GET"], ["post", "POST"], ["put", "PUT"], ["patch", "PATCH"], ["delete", "DELETE"], ["head", "HEAD"], ["options", "OPTIONS"], ["trace", "TRACE"], ["websocket", "WS"]]);
const HTTP_CLIENTS = /^(requests|httpx|aiohttp|urllib3|urllib\.request)(\.|$)/;
/** One library for storage, queues and a database, told apart by a name in the code. */
const AWS_PACKAGE = /^(boto3|aioboto3|aiobotocore|botocore)(\.|$)/;
/** Libraries whose records save and delete themselves. */
const RECORD_PACKAGE = /^(beanie|odmantic|mongoengine|tortoise|peewee|ormar|redis_om|aredis_om|piccolo|gino|django\.(db|contrib\.auth))(\.|$)/;
const SESSION_PACKAGE = /^(sqlalchemy|sqlmodel)(\.|$)/;
const SESSION_NAMES = /^(Session|AsyncSession|scoped_session|async_scoped_session|sessionmaker|async_sessionmaker|Connection|AsyncConnection)$/;
/** What FastAPI and Starlette put on an app themselves. Any other attribute is the project's own. */
const APP_MEMBERS = new Set("router routes state title version description debug openapi openapi_url openapi_schema docs_url redoc_url root_path url_path_for middleware_stack user_middleware exception_handlers dependency_overrides extra servers webhooks middleware on_event exception_handler host mount setup build_middleware_stack".split(" "));
/** Method names that hardly anything but a database has. */
const DATABASE_CALLS = /^(find_one|find_one_and_(update|replace|delete)|insert_one|insert_many|update_one|update_many|replace_one|delete_one|delete_many|count_documents|bulk_write|execute|executemany|execute_many|fetchone|fetchall|fetchmany|fetchrow|fetchval|fetch_one|fetch_all|fetch_val|scalars)$/;
/** Methods that turn a query into rows of the same table. */
const ROW_METHODS = new Set(["first", "one", "one_or_none", "scalar", "scalar_one", "scalar_one_or_none", "get", "get_one"]);

type Binding = { type: "module"; dotted: string; file: string | null } | { type: "member"; file: string; name: string } | { type: "package"; pkg: string; name: string | null } | { type: "unresolved"; module: string };

interface ClassNode {
  id: string;
  name: string;
  file: PythonFile;
  node: SyntaxNode;
  bases: SyntaxNode[];
  decorators: SyntaxNode[];
  options: Map<string, SyntaxNode>;
  methods: Map<string, FunctionNode>;
  /** Class attributes, such as `name: str = "x"`. */
  fields: Map<string, { type?: SyntaxNode; value?: SyntaxNode; node: SyntaxNode }>;
}

interface FunctionNode {
  id: string;
  name: string;
  file: PythonFile;
  node: SyntaxNode;
  parameters: Parameter[];
  returns?: SyntaxNode;
  body: SyntaxNode;
  decorators: SyntaxNode[];
  owner?: ClassNode;
}

interface PythonFile {
  path: string;
  text: string;
  top: SyntaxNode;
  lineStarts: number[];
  imports: Map<string, Binding>;
  stars: string[];
  functions: Map<string, FunctionNode>;
  classes: Map<string, ClassNode>;
  values: Map<string, { value?: SyntaxNode; type?: SyntaxNode; node: SyntaxNode }>;
  symbols: Map<string, SymbolNode>;
}

/** What a piece of code can see: its file, and the local names of the functions around it. */
interface Scope {
  file: PythonFile;
  locals: Map<string, Local>;
  parent?: Scope;
}
/** `more` holds what the name is set to after its first value. */
type Local = { kind: "value"; value?: SyntaxNode; more?: SyntaxNode[]; type?: SyntaxNode; item?: boolean; scope: Scope } | { kind: "definition"; node: SyntaxNode; scope: Scope } | { kind: "parameter"; parameter: Parameter; fn?: FunctionNode; scope: Scope } | { kind: "import"; binding: Binding } | { kind: "opaque" };

type Found = { kind: "symbol"; id: string; rest: string[] } | { kind: "package"; pkg: string; name: string | null; rest: string[] } | { kind: "module"; file: string } | { kind: "local"; name: string; local: Local; rest: string[] } | { kind: "self"; owner: ClassNode; rest: string[] } | { kind: "unresolved"; module: string };

type Type = { kind: "instance"; id: string } | { kind: "package"; pkg: string; name: string } | { kind: "rows"; id: string };

export interface PythonAnalysis {
  files: string[];
  edges: Edge[];
  unknowns: UnknownNote[];
  symbols: SymbolNode[];
  routes: RouteNode[];
  services: ServiceNode[];
  models: ModelNode[];
  importGraph: Map<string, Set<string>>;
  exportsByFile: Map<string, string[]>;
  startupFiles: Set<string>;
  backgroundEntries: string[];
  /** Files in a folder called `test` that the app itself uses. */
  usedTests: Set<string>;
  /** `__init__.py` files, which count as reached when something in their package is. */
  packageFiles: Set<string>;
  /** Files meant to be run by hand, with `if __name__ == "__main__"`. */
  scriptFiles: Set<string>;
  limits: string[];
  /** Where the code of each symbol is written in its file. */
  code: Map<string, [number, number][]>;
}

export function analyzePython(root: string, paths: string[], tableNames: TableNames): PythonAnalysis {
  const files = new Map<string, PythonFile>();
  const known = new Set(paths);
  const importGraph = new Map<string, Set<string>>();
  const edges = new Map<string, Edge>();
  const unknowns: UnknownNote[] = [];
  const services = new Map<string, ServiceNode>();
  const limits: string[] = [];
  const startupFiles = new Set<string>();
  const backgroundEntries: string[] = [];
  /** Nodes that belong to a route or a middleware rather than to the code around them. */
  const claimed = new Set<string>();
  const regions: { scope: Scope; owner: string; nodes: SyntaxNode[]; parameters?: Parameter[] }[] = [];
  const keyOf = (file: PythonFile, node: SyntaxNode) => `${file.path}@${node.from}:${node.to}`;

  // ---------- Modules ----------

  const directories = new Set(paths.flatMap((path) => path.split("/").slice(0, -1).map((_, index, parts) => parts.slice(0, index + 1).join("/"))));
  const isPackage = (directory: string) => known.has(posix.join(directory, "__init__.py"));

  /** Folders Python could search for a file's absolute imports. */
  const searchPaths = (from: string): string[] => {
    const found: string[] = [];
    let directory = posix.dirname(from);
    while (directory !== "." && isPackage(directory)) directory = posix.dirname(directory);
    found.push(directory);
    while (directory !== "." && directory !== "") {
      directory = posix.dirname(directory);
      found.push(directory);
    }
    return [...new Set([...found, ".", "src"])];
  };
  const moduleFile = (base: string): string | null => {
    const clean = base === "." ? "" : base.replace(/^\.\//, "");
    if (known.has(`${clean}.py`)) return `${clean}.py`;
    const init = posix.join(clean, "__init__.py");
    return known.has(init) ? init : null;
  };

  interface ModuleHit {
    file: string | null;
    /** Folder of a package without `__init__.py`, which can still hold modules. */
    directory: string | null;
    internal: boolean;
  }
  const moduleCache = new Map<string, ModuleHit>();
  function findModule(from: string, module: string): ModuleHit {
    const key = `${posix.dirname(from)}|${module}`;
    const cached = moduleCache.get(key);
    if (cached) return cached;
    let result: ModuleHit = { file: null, directory: null, internal: false };
    const dots = module.match(/^\.+/)?.[0].length ?? 0;
    const segments = module.slice(dots).split(".").filter(Boolean);
    if (dots > 0) {
      let base = posix.dirname(from);
      for (let index = 1; index < dots; index++) base = posix.dirname(base);
      const path = posix.join(base, ...segments);
      result = { file: moduleFile(path), directory: directories.has(path) || path === "." ? path : null, internal: true };
    } else if (!STANDARD.has(segments[0] as string)) {
      for (const place of searchPaths(from)) {
        const path = posix.join(place, ...segments);
        const file = moduleFile(path);
        const directory = directories.has(path) ? path : null;
        if (file === from) continue;
        if (file || directory) {
          result = { file, directory, internal: true };
          break;
        }
        const first = posix.join(place, segments[0] as string);
        if (segments.length > 1 && (known.has(`${first}.py`) || isPackage(first))) result = { file: null, directory: null, internal: true };
      }
    }
    moduleCache.set(key, result);
    return result;
  }

  function noteImport(from: string, file: string | null) {
    if (!file || file === from) return;
    importGraph.get(from)?.add(file);
  }

  function bind(from: string, imported: ReturnType<typeof readImport>[number]): Binding {
    const hit = findModule(from, imported.module);
    noteImport(from, hit.file);
    if (!hit.internal) return { type: "package", pkg: imported.module, name: imported.name };
    if (imported.name === null) return hit.file || hit.directory ? { type: "module", dotted: imported.module, file: hit.file } : { type: "unresolved", module: imported.module };
    // `from app.api import users` takes a module when the package does not define that name.
    const nested = hit.file && !hit.file.endsWith("__init__.py") ? null : findModule(from, imported.module.endsWith(".") ? `${imported.module}${imported.name}` : `${imported.module}.${imported.name}`);
    if (nested?.file) {
      noteImport(from, nested.file);
      const defined = hit.file ? files.get(hit.file) : undefined;
      if (!defined || !(defined.functions.has(imported.name) || defined.classes.has(imported.name) || defined.values.has(imported.name))) return { type: "module", dotted: `${imported.module}.${imported.name}`, file: nested.file };
    }
    if (hit.file) return { type: "member", file: hit.file, name: imported.name };
    return nested?.directory ? { type: "module", dotted: `${imported.module}.${imported.name}`, file: null } : { type: "unresolved", module: imported.module };
  }

  // ---------- Phase A: declarations ----------

  const lineOf = (file: PythonFile, node: SyntaxNode) => {
    let low = 0;
    let high = file.lineStarts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if ((file.lineStarts[middle] as number) <= node.from) low = middle;
      else high = middle - 1;
    }
    return low + 1;
  };
  const word = (file: PythonFile, node: SyntaxNode) => file.text.slice(node.from, node.to);

  function addSymbol(file: PythonFile, name: string, line: number) {
    if (!file.symbols.has(name)) file.symbols.set(name, { id: `${file.path}#${name}`, file: file.path, name, line, exported: !name.startsWith("_") && !name.includes(".") && !name.includes(" ") });
    return `${file.path}#${name}`;
  }

  function readFunction(file: PythonFile, node: SyntaxNode, decorators: SyntaxNode[], owner?: ClassNode): FunctionNode | null {
    const nameNode = childOf(node, "VariableName");
    const body = childOf(node, "Body");
    if (!nameNode || !body) return null;
    const name = word(file, nameNode);
    const returns = annotation(children(node).find((child) => child.name === "TypeDef"));
    const id = addSymbol(file, owner ? `${owner.name}.${name}` : name, lineOf(file, nameNode));
    return { id, name, file, node, parameters: readParameters(childOf(node, "ParamList"), file.text), ...(returns ? { returns } : {}), body, decorators, ...(owner ? { owner } : {}) };
  }

  function readClass(file: PythonFile, node: SyntaxNode, decorators: SyntaxNode[]): ClassNode | null {
    const nameNode = childOf(node, "VariableName");
    const body = childOf(node, "Body");
    if (!nameNode || !body) return null;
    const name = word(file, nameNode);
    const args = readArguments(childOf(node, "ArgList"), file.text);
    const found: ClassNode = { id: addSymbol(file, name, lineOf(file, nameNode)), name, file, node, bases: args.positional, decorators, options: args.named, methods: new Map(), fields: new Map() };
    const read = (statements: SyntaxNode[]) => {
      for (const statement of statements) {
        const definition = statement.name === "DecoratedStatement" ? childOf(statement, "FunctionDefinition") : statement.name === "FunctionDefinition" ? statement : undefined;
        if (definition) {
          const method = readFunction(file, definition, statement === definition ? [] : children(statement).filter((child) => child.name === "Decorator"), found);
          if (method) found.methods.set(method.name, method);
        } else if (statement.name === "AssignStatement") {
          const assignment = readAssignment(statement);
          const target = assignment.targets[0];
          if (target?.name === "VariableName") found.fields.set(word(file, target), { ...(assignment.type ? { type: assignment.type } : {}), ...(assignment.values[0] ? { value: assignment.values[0] } : {}), node: target });
        } else if (statement.name === "IfStatement") {
          for (const inner of children(statement)) if (inner.name === "Body") read(children(inner));
        }
      }
    };
    read(children(body));
    return found;
  }

  for (const path of paths) {
    const text = readFileSync(join(root, path), "utf8");
    const { top, hasErrors } = parsePython(text);
    const lineStarts = [0];
    for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) lineStarts.push(index + 1);
    const file: PythonFile = { path, text, top, lineStarts, imports: new Map(), stars: [], functions: new Map(), classes: new Map(), values: new Map(), symbols: new Map() };
    files.set(path, file);
    importGraph.set(path, new Set());
    addSymbol(file, MODULE_SYMBOL, 1);
    if (hasErrors) unknowns.push({ file: path, line: 1, owner: `${path}#${MODULE_SYMBOL}`, reason: "unreadable-code", detail: "Part of this file could not be read" });
    const read = (statements: SyntaxNode[]) => {
      for (const statement of statements) {
        if (statement.name === "FunctionDefinition" || statement.name === "ClassDefinition" || statement.name === "DecoratedStatement") {
          const definition = statement.name === "DecoratedStatement" ? childOf(statement, "FunctionDefinition", "ClassDefinition") : statement;
          const decorators = children(statement).filter((child) => child.name === "Decorator");
          const fn = definition?.name === "FunctionDefinition" ? readFunction(file, definition, decorators) : null;
          const item = definition?.name === "ClassDefinition" ? readClass(file, definition, decorators) : null;
          // `@overload` and fallbacks in `except ImportError` repeat a name: the first one with a body wins.
          if (fn && !file.functions.has(fn.name)) file.functions.set(fn.name, fn);
          if (item && !file.classes.has(item.name)) file.classes.set(item.name, item);
        } else if (statement.name === "AssignStatement") {
          const assignment = readAssignment(statement);
          assignment.targets.forEach((target, index) => {
            if (target.name !== "VariableName") return;
            const value = assignment.values.length === assignment.targets.length ? assignment.values[index] : assignment.values[0];
            addSymbol(file, word(file, target), lineOf(file, target));
            if (!file.values.has(word(file, target))) file.values.set(word(file, target), { ...(value ? { value } : {}), ...(assignment.type ? { type: assignment.type } : {}), node: target });
          });
        } else if (["IfStatement", "TryStatement", "WithStatement"].includes(statement.name)) {
          for (const inner of children(statement)) if (inner.name === "Body") read(children(inner));
        }
      }
    };
    read(children(top));
  }

  const moduleLevel = (file: PythonFile, name: string): SyntaxNode[] => {
    const found: SyntaxNode[] = [];
    const visit = (statements: SyntaxNode[]) => {
      for (const statement of statements) {
        if (statement.name === name) found.push(statement);
        else if (["IfStatement", "TryStatement", "WithStatement"].includes(statement.name)) for (const inner of children(statement)) if (inner.name === "Body") visit(children(inner));
      }
    };
    visit(children(file.top));
    return found;
  };
  // Imports come second: whether a name is a module depends on what the package defines.
  for (const file of files.values()) {
    for (const statement of moduleLevel(file, "ImportStatement")) {
      for (const imported of readImport(statement, file.text)) {
        const binding = bind(file.path, imported);
        if (imported.name === "*") {
          if (binding.type === "member") file.stars.push(binding.file);
          continue;
        }
        if (binding.type === "unresolved") unknowns.push({ file: file.path, line: lineOf(file, statement), owner: `${file.path}#${MODULE_SYMBOL}`, reason: "unresolved-import", detail: binding.module });
        if (!file.imports.has(imported.as)) file.imports.set(imported.as, binding);
      }
    }
  }

  const usedTests = testsUsedByApp(importGraph, (path, isUsed) => classifyPython(path, isUsed) === "test");

  // ---------- Names ----------

  /** Follows re-exports to the symbol, module or package a name in a file stands for. */
  function nameInFile(path: string, name: string, seen = new Set<string>()): Found | null {
    const key = `${path}#${name}`;
    const file = files.get(path);
    if (!file || seen.has(key)) return null;
    seen.add(key);
    if (file.functions.has(name) || file.classes.has(name) || file.values.has(name)) return { kind: "symbol", id: key, rest: [] };
    const binding = file.imports.get(name);
    if (binding) return fromBinding(binding, file.path, seen);
    for (const star of file.stars) {
      const hit = nameInFile(star, name, seen);
      if (hit) return hit;
    }
    return null;
  }

  function fromBinding(binding: Binding, from: string, seen = new Set<string>()): Found | null {
    if (binding.type === "member") return nameInFile(binding.file, binding.name, seen) ?? { kind: "unresolved", module: `${binding.file}: ${binding.name}` };
    if (binding.type === "module") return binding.file ? { kind: "module", file: binding.file } : null;
    if (binding.type === "package") return { kind: "package", pkg: binding.pkg, name: binding.name, rest: [] };
    return { kind: "unresolved", module: binding.module };
  }

  function lookupLocal(scope: Scope, name: string): Local | null {
    for (let current: Scope | undefined = scope; current; current = current.parent) {
      const local = current.locals.get(name);
      if (local) return local;
    }
    return null;
  }

  /** Resolves `a.b.c` as far as the code settles it. `rest` holds what is left after the last known part. */
  function resolveNames(scope: Scope, names: string[]): Found | null {
    const first = names[0];
    if (!first) return null;
    let rest = names.slice(1);
    let found: Found | null = null;
    const local = lookupLocal(scope, first);
    if (local?.kind === "import") found = fromBinding(local.binding, scope.file.path);
    else if (local) {
      const owner = enclosingSelf(scope, first);
      return owner ? { kind: "self", owner, rest } : { kind: "local", name: first, local, rest };
    } else {
      found = nameInFile(scope.file.path, first);
      if (!found) {
        // `import app.core.config` binds the dotted name as the code writes it.
        for (let length = names.length; length > 1 && !found; length--) {
          const binding = scope.file.imports.get(names.slice(0, length).join("."));
          if (!binding) continue;
          found = fromBinding(binding, scope.file.path);
          rest = names.slice(length);
        }
      }
    }
    while (found?.kind === "module" && rest.length > 0) {
      const next = nameInFile(found.file, rest[0] as string) ?? submodule(found.file, rest[0] as string);
      if (!next) return /^__\w+__$/.test(rest[0] as string) ? null : { kind: "unresolved", module: `${found.file}: ${rest[0]}` };
      found = next;
      rest = rest.slice(1);
    }
    if (found?.kind === "symbol") return { ...found, rest };
    if (found?.kind === "package") return { ...found, rest };
    return found;
  }

  function submodule(file: string, name: string): Found | null {
    if (!file.endsWith("__init__.py")) return null;
    const nested = moduleFile(posix.join(posix.dirname(file), name));
    return nested ? { kind: "module", file: nested } : null;
  }

  function enclosingSelf(scope: Scope, name: string): ClassNode | null {
    for (let current: Scope | undefined = scope; current; current = current.parent) {
      const local = current.locals.get(name);
      if (!local) continue;
      return local.kind === "parameter" && local.fn?.owner && local.fn.parameters[0] === local.parameter && !isStatic(local.fn) ? local.fn.owner : null;
    }
    return null;
  }

  const decoratorNames = (file: PythonFile, decorator: SyntaxNode): string[] => {
    const parts = children(decorator).filter((child) => child.name === "VariableName" || child.name === "PropertyName");
    if (parts.length > 0) return parts.map((part) => word(file, part));
    const expression = children(decorator).find((child) => child.name !== "At" && child.name !== "Comment");
    const value = expression?.name === "CallExpression" ? (expression.firstChild as SyntaxNode) : expression;
    return value ? dotted(value, file.text).names : [];
  };
  const decoratorArguments = (decorator: SyntaxNode): SyntaxNode | undefined => childOf(decorator, "ArgList") ?? childOf(childOf(decorator, "CallExpression") ?? decorator, "ArgList");
  const isStatic = (fn: FunctionNode) => fn.decorators.some((decorator) => decoratorNames(fn.file, decorator).at(-1) === "staticmethod");

  const fileScope = (file: PythonFile): Scope => ({ file, locals: new Map() });
  const homeOf = (id: string) => files.get(id.slice(0, id.lastIndexOf("#"))) as PythonFile;
  const shortName = (id: string) => id.slice(id.lastIndexOf("#") + 1);
  const classOf = (id: string) => homeOf(id)?.classes.get(shortName(id));
  const functionOf = (id: string) => homeOf(id)?.functions.get(shortName(id));
  const valueOf = (id: string) => homeOf(id)?.values.get(shortName(id));

  const scopes = new Map<string, Scope>();
  /** The local names of a function, with what each is first set to. */
  function scopeOf(fn: { file: PythonFile; node: SyntaxNode; parameters: Parameter[]; body: SyntaxNode }, parent?: Scope, declared?: FunctionNode): Scope {
    const key = keyOf(fn.file, fn.node);
    const cached = scopes.get(key);
    if (cached) return cached;
    const scope: Scope = { file: fn.file, locals: new Map(), ...(parent ? { parent } : {}) };
    scopes.set(key, scope);
    for (const parameter of fn.parameters) scope.locals.set(parameter.name, { kind: "parameter", parameter, ...(declared ? { fn: declared } : {}), scope });
    const set = (target: SyntaxNode, local: Local) => {
      const value = unwrap(target);
      if (value.name === "VariableName") {
        const name = word(fn.file, value);
        const known = scope.locals.get(name);
        if (!known) scope.locals.set(name, local);
        else if (known.kind === "value" && local.kind === "value" && local.value) (known.more ??= []).push(local.value);
      } else if (value.name === "TupleExpression" || value.name === "ArrayExpression") {
        for (const part of children(value)) if (part.name === "VariableName") set(part, { kind: "opaque" });
      }
    };
    const globals = new Set<string>();
    const visit = (node: SyntaxNode) => {
      if (node.name === "ScopeStatement") for (const name of children(node).filter((child) => child.name === "VariableName")) globals.add(word(fn.file, name));
      if (node.name === "ImportStatement") {
        for (const imported of readImport(node, fn.file.text)) if (imported.name !== "*") scope.locals.set(imported.as.split(".")[0] as string, { kind: "import", binding: bind(fn.file.path, imported) });
        return;
      }
      if (node.name === "AssignStatement" || node.name === "NamedExpression") {
        const assignment = readAssignment(node);
        assignment.targets.forEach((target, index) => {
          const value = assignment.values.length === assignment.targets.length ? assignment.values[index] : assignment.targets.length === 1 ? assignment.values[0] : undefined;
          set(target, value || assignment.type ? { kind: "value", ...(value ? { value } : {}), ...(assignment.type ? { type: assignment.type } : {}), scope } : { kind: "opaque" });
        });
      } else if (node.name === "ForStatement") {
        const parts = children(node);
        const split = parts.findIndex((part) => part.name === "in");
        const targets = parts.slice(0, split).filter((part) => !["for", "async", ","].includes(part.name));
        const source = parts[split + 1];
        for (const target of targets) set(target, source && targets.length === 1 ? { kind: "value", value: source, item: true, scope } : { kind: "opaque" });
      } else if (node.name === "WithStatement" || node.name === "TryStatement") {
        const parts = children(node);
        parts.forEach((part, index) => {
          if (part.name !== "as" || !parts[index + 1]) return;
          const source = parts[index - 1];
          set(parts[index + 1] as SyntaxNode, node.name === "WithStatement" && source ? { kind: "value", value: source, scope } : { kind: "opaque" });
        });
      } else if (node.name === "FunctionDefinition" || node.name === "ClassDefinition") {
        const name = childOf(node, "VariableName");
        if (name) set(name, { kind: "definition", node, scope });
        return; // Its own names are its own.
      } else if (node.name === "LambdaExpression") {
        return;
      } else if (node.name.endsWith("ComprehensionExpression")) {
        const parts = children(node);
        parts.forEach((part, index) => {
          if (part.name !== "for") return;
          const split = parts.findIndex((other, at) => at > index && other.name === "in");
          const targets = parts.slice(index + 1, split).filter((other) => other.name !== ",");
          const source = parts[split + 1];
          for (const target of targets) set(target, source && targets.length === 1 ? { kind: "value", value: source, item: true, scope } : { kind: "opaque" });
        });
      }
      for (const child of children(node)) visit(child);
    };
    visit(fn.body);
    for (const name of globals) scope.locals.delete(name);
    return scope;
  }
  const functionScope = (fn: FunctionNode) => scopeOf(fn, undefined, fn);

  // ---------- Classes and types ----------

  function lineage(id: string): ClassNode[] {
    const found: ClassNode[] = [];
    const visit = (current: ClassNode | undefined) => {
      if (!current || found.includes(current)) return;
      found.push(current);
      for (const base of current.bases) {
        const names = dotted(base.name === "MemberExpression" && childOf(base, "Subscript", "[") ? (base.firstChild as SyntaxNode) : base, current.file.text).names;
        const hit = resolveNames(fileScope(current.file), names);
        if (hit?.kind === "symbol" && hit.rest.length === 0) visit(classOf(hit.id));
      }
    };
    visit(classOf(id));
    return found;
  }

  /** Package classes anywhere above a class, such as `pydantic.BaseModel`. */
  const packageBases = (id: string): { pkg: string; name: string }[] =>
    lineage(id).flatMap((item) => [
      // `@as_declarative()` makes the class below it a parent of tables, and `@registry.mapped` a table.
      ...item.decorators.flatMap((decorator) => {
        const hit = resolveNames(fileScope(item.file), decoratorNames(item.file, decorator));
        const name = decoratorNames(item.file, decorator).at(-1) ?? "";
        if (hit?.kind === "package" && SESSION_PACKAGE.test(hit.pkg) && name === "as_declarative") return [{ pkg: hit.pkg, name: "declarative_base" }];
        const made = hit?.kind === "symbol" && /^mapped/.test(name) ? typeOf(fileScope(homeOf(hit.id)), valueOf(hit.id)?.value) : null;
        return made?.kind === "package" && SESSION_PACKAGE.test(made.pkg) ? [{ pkg: made.pkg, name: "declarative_base" }] : [];
      }),
      ...item.bases.flatMap((base) => {
        const target = base.name === "MemberExpression" && childOf(base, "Subscript", "[") ? (base.firstChild as SyntaxNode) : base;
        const hit = resolveNames(fileScope(item.file), dotted(target, item.file.text).names);
        if (hit?.kind === "package") return [{ pkg: hit.pkg, name: hit.rest.at(-1) ?? hit.name ?? "" }];
        // `Base = declarative_base()` is a class too, though it is written as a value.
        const made = hit?.kind === "symbol" ? typeOf(fileScope(homeOf(hit.id)), valueOf(hit.id)?.value) : null;
        return made?.kind === "package" ? [{ pkg: made.pkg, name: made.name }] : [];
      }),
    ]);

  const isPydantic = (id: string) => packageBases(id).some((base) => (/^pydantic/.test(base.pkg) && base.name === "BaseModel") || (base.pkg.startsWith("sqlmodel") && base.name === "SQLModel"));
  const isSettings = (id: string) => packageBases(id).some((base) => /^pydantic/.test(base.pkg) && base.name === "BaseSettings");

  const code: PythonAnalysis["code"] = new Map();
  const tables = new Map<string, ModelNode>();
  function findTables() {
    for (const file of files.values()) {
      // Migrations and tests redeclare tables for their own use.
      if (classifyPython(file.path, usedTests.has(file.path)) !== "logic") continue;
      for (const item of file.classes.values()) {
        const literal = (name: string) => {
          const value = item.fields.get(name)?.value;
          return value ? stringValue(value, file.text) : null;
        };
        const bases = packageBases(item.id);
        const isSqlModel = item.options.has("table") && word(file, item.options.get("table") as SyntaxNode) === "True" && bases.some((base) => base.name === "SQLModel");
        const isAbstract = item.fields.get("__abstract__")?.value !== undefined;
        const declarative = bases.some((base) => SESSION_PACKAGE.test(base.pkg) && /^(DeclarativeBase|DeclarativeBaseNoMeta|declarative_base|automap_base)$/.test(base.name));
        // The class that extends `DeclarativeBase` itself is the shared parent, not a table.
        const isParent = item.decorators.some((decorator) => decoratorNames(file, decorator).at(-1) === "as_declarative") || item.bases.some((base) => {
          const hit = resolveNames(fileScope(file), dotted(base, file.text).names);
          return hit?.kind === "package" && /^DeclarativeBase/.test(hit.rest.at(-1) ?? hit.name ?? "");
        });
        const columns = [...item.fields.values()].filter((field) => /\b(Column|mapped_column|Field|relationship|Relationship)\s*\(/.test(field.value ? word(file, field.value) : "") || /^Mapped\b/.test(field.type ? word(file, field.type) : ""));
        if (!isSqlModel && !(declarative && !isAbstract && !isParent && (literal("__tablename__") !== null || columns.length > 0)) && !(literal("__tablename__") !== null && columns.length > 0)) continue;
        tables.set(item.id, tableNames.add({ id: "", name: item.name, table: literal("__tablename__") ?? (isSqlModel ? item.name.toLowerCase() : item.name), fieldCount: isSqlModel ? item.fields.size : columns.length, file: file.path, line: lineOf(file, childOf(item.node, "VariableName") as SyntaxNode) }));
      }
    }
  }

  /** The type an annotation names, looking through `Optional[X]`, `X | None`, `Annotated[X, ...]` and aliases. */
  function typeOfAnnotation(scope: Scope, node: SyntaxNode | undefined, depth = 0): Type | null {
    if (!node || depth > 24) return null;
    const value = unwrap(node);
    if (value.name === "String") {
      const text = stringValue(value, scope.file.text);
      return text && /^[\w.]+$/.test(text) ? typeOfNames(scope, text.split("."), depth + 1) : null;
    }
    if (value.name === "BinaryExpression") {
      const sides = children(value).filter((child) => child.name !== "BitOp" && child.name !== "None");
      const types = sides.map((side) => typeOfAnnotation(scope, side, depth + 1));
      // `Session | ReadSession`: either way, a session.
      return types.length > 0 && types.every((type) => (types.length === 1 && type) || (isSession(type) && isSession(types[0] ?? null))) ? (types[0] ?? null) : null;
    }
    if (value.name === "CallExpression") {
      // `ReadSession = NewType("ReadSession", Session)`
      const hit = resolveNames(fileScope(scope.file), dotted(value.firstChild as SyntaxNode, scope.file.text).names);
      return hit?.kind === "package" && (hit.rest.at(-1) ?? hit.name) === "NewType" ? typeOfAnnotation(scope, readArguments(childOf(value, "ArgList"), scope.file.text).positional[1], depth + 1) : null;
    }
    const index = value.name === "MemberExpression" ? childOf(value, "Subscript") : undefined;
    if (index) {
      const outer = dotted(value.firstChild as SyntaxNode, scope.file.text).names.at(-1) ?? "";
      const parts = children(index).filter((child) => !["[", "]", ",", "None", "Comment"].includes(child.name));
      const first = parts[0];
      if (outer === "Union") {
        const types = parts.map((part) => typeOfAnnotation(scope, part, depth + 1));
        return types.length === 1 || (types.length > 1 && types.every(isSession)) ? (types[0] ?? null) : null;
      }
      if (/^(Annotated|Optional|Type|type|Generator|AsyncGenerator|Iterator|AsyncIterator|Iterable|AsyncIterable|Awaitable)$/.test(outer)) return typeOfAnnotation(scope, first, depth + 1);
      return typeOfAnnotation(scope, value.firstChild as SyntaxNode, depth + 1);
    }
    return typeOfNames(scope, dotted(value, scope.file.text).names, depth + 1);
  }

  function typeOfNames(scope: Scope, names: string[], depth: number): Type | null {
    const hit = resolveNames(fileScope(scope.file), names);
    if (hit?.kind === "package") return { kind: "package", pkg: hit.pkg, name: hit.rest.at(-1) ?? hit.name ?? "" };
    if (hit?.kind !== "symbol" || hit.rest.length > 0) return null;
    if (classOf(hit.id)) {
      // `class AsyncSession(sqlalchemy.AsyncSession)` is still a session.
      const session = packageBases(hit.id).map((base): Type => ({ kind: "package", ...base })).find(isSession);
      return session ?? { kind: "instance", id: hit.id };
    }
    // `SessionDep = Annotated[Session, Depends(get_db)]`
    const alias = valueOf(hit.id);
    return alias?.value ? typeOfAnnotation(fileScope(homeOf(hit.id)), alias.value, depth + 1) : null;
  }

  const functionTypes = new Map<string, Type | null>();
  const readingFunctions = new Set<string>();
  /**
   * Functions that return each other's results would be read again and again without this memory.
   * One met inside its own reading gives nothing new, so it stops there.
   */
  function typeOfFunction(fn: FunctionNode, depth: number): Type | null {
    const known = functionTypes.get(fn.id);
    if (known !== undefined) return known;
    if (readingFunctions.has(fn.id) || readingFunctions.size > 60) return null;
    readingFunctions.add(fn.id);
    const type = readFunctionType(fn, depth > 12 ? 12 : depth);
    readingFunctions.delete(fn.id);
    // What was found inside a cycle can be incomplete, so a miss is only kept once the outer function is done.
    if (type || readingFunctions.size === 0 || sharedValuesKnown) functionTypes.set(fn.id, type);
    return type;
  }

  function readFunctionType(fn: FunctionNode, depth: number): Type | null {
    const annotated = typeOfAnnotation(functionScope(fn), fn.returns, depth + 1);
    if (annotated) return annotated;
    const scope = functionScope(fn);
    for (const name of ["YieldStatement", "YieldExpression", "ReturnStatement"]) {
      for (const statement of descendants(fn.body, name)) {
        const value = children(statement).find((child) => child.name !== "yield" && child.name !== "return");
        const type = value ? typeOf(scope, value, depth + 1) : null;
        if (type) return type;
      }
    }
    return null;
  }

  function typeOfLocal(local: Local, depth: number): Type | null {
    if (local.kind === "value") return typeOfAnnotation(local.scope, local.type, depth + 1) ?? typeOf(local.scope, local.value, depth + 1);
    if (local.kind !== "parameter") return null;
    const typed = typeOfAnnotation(local.scope, local.parameter.type, depth + 1);
    if (typed) return typed;
    // `db = Depends(get_db)` without an annotation takes what `get_db` gives.
    const provider = dependency(local.scope, local.parameter.value);
    const hit = provider ? resolveNames(local.scope, dotted(provider, local.scope.file.text).names) : null;
    const fn = hit?.kind === "symbol" ? functionOf(hit.id) : undefined;
    if (fn) return typeOfFunction(fn, depth + 1);
    if (hit?.kind === "symbol" && classOf(hit.id)) return { kind: "instance", id: hit.id };
    return local.fn ? (sessionParameters.get(`${local.fn.id}:${local.parameter.name}`) ?? null) : null;
  }

  /**
   * Parameters without a type that receive a database session: `def create(db, item)` called as `create(db, ...)`
   * from a place where `db` is known. Several rounds, since such functions call each other.
   */
  const sessionParameters = new Map<string, Type>();
  function findSessionParameters(calls: { scope: Scope; call: SyntaxNode }[]) {
    const open: { key: string; scope: Scope; node: SyntaxNode }[] = [];
    for (const { scope, call } of calls) {
      const hit = resolveNames(scope, dotted(call.firstChild as SyntaxNode, scope.file.text).names);
      if (hit?.kind !== "symbol") continue;
      const fn = hit.rest.length === 0 ? functionOf(hit.id) : hit.rest.length === 1 && classOf(hit.id) ? methodOf(hit.id, hit.rest[0] as string) : undefined;
      const target = fn ?? (hit.rest.length === 0 && classOf(hit.id) ? methodOf(hit.id, "__init__") : undefined);
      if (!target) continue;
      const args = readArguments(childOf(call, "ArgList"), scope.file.text);
      const offset = target.owner && !isStatic(target) ? 1 : 0;
      for (const [name, node] of [...args.positional.map((item, index) => [target.parameters[index + offset]?.name, item] as const), ...args.named]) {
        const parameter = target.parameters.find((item) => item.name === name);
        if (parameter && !parameter.type && !dependency(functionScope(target), parameter.value) && ["VariableName", "MemberExpression"].includes(unwrap(node).name)) open.push({ key: `${target.id}:${name}`, scope, node });
      }
    }
    for (let round = 0; round < 8; round++) {
      const before = sessionParameters.size;
      for (const { key, scope, node } of open) {
        if (sessionParameters.has(key)) continue;
        const type = typeOf(scope, node);
        if (type && isSession(type)) sessionParameters.set(key, type);
      }
      if (sessionParameters.size === before) break;
    }
  }

  /** The `x` of `Depends(x)` or `Security(x)`. */
  function dependency(scope: Scope, node: SyntaxNode | undefined): SyntaxNode | null {
    const value = node ? unwrap(node) : undefined;
    if (value?.name !== "CallExpression") return null;
    const hit = resolveNames(scope, dotted(value.firstChild as SyntaxNode, scope.file.text).names);
    if (hit?.kind !== "package" || !/^(Depends|Security)$/.test(hit.rest.at(-1) ?? hit.name ?? "")) return null;
    const args = readArguments(childOf(value, "ArgList"), scope.file.text);
    return args.positional[0] ?? args.named.get("dependency") ?? null;
  }

  /** Values given after the declaration: `db.client = connect()`, `Database.pool = ...`, or `global client; client = ...`. */
  const givenLater = new Map<string, { scope: Scope; value: SyntaxNode }[]>();
  function findLaterValues(places: { scope: Scope; nodes: SyntaxNode[] }[]) {
    for (const { scope, nodes } of places) {
      for (const statement of nodes.flatMap((node) => descendants(node, "AssignStatement"))) {
        const assignment = readAssignment(statement);
        assignment.targets.forEach((target, index) => {
          const value = assignment.values.length === assignment.targets.length ? assignment.values[index] : assignment.values[0];
          const { base, names } = dotted(target, scope.file.text);
          if (!value || value.name === "None" || base.name !== "VariableName") return;
          const key = names.length === 1 ? (inFunction(target) && !lookupLocal(scope, names[0] as string) && scope.file.values.has(names[0] as string) ? `${scope.file.path}#${names[0]}` : null) : holderOf(scope, names);
          if (key) givenLater.set(key, [...(givenLater.get(key) ?? []), { scope, value }]);
        });
      }
    }
  }
  const inFunction = (node: SyntaxNode) => {
    let around: SyntaxNode | null = node.parent;
    while (around && around.name !== "FunctionDefinition") around = around.parent;
    return around !== null;
  };
  /** Where `a.b` is kept: on a class when `a` is one of its objects, or on the name itself. */
  function holderOf(scope: Scope, names: string[]): string | null {
    const hit = resolveNames(scope, names);
    if (hit?.kind !== "symbol") return null;
    if (hit.rest.length === 0) return hit.id;
    if (hit.rest.length > 1) return null;
    if (classOf(hit.id)) return `${hit.id}.${hit.rest[0]}`;
    const type = typeOf(fileScope(homeOf(hit.id)), valueOf(hit.id)?.value);
    return type?.kind === "instance" ? `${type.id}.${hit.rest[0]}` : `${hit.id}.${hit.rest[0]}`;
  }
  const laterType = (key: string, depth: number): Type | null => {
    if (depth > 24) return null;
    const types = (givenLater.get(key) ?? []).map(({ scope, value }) => typeOf(scope, value, depth + 2)).filter((type) => type !== null);
    return types[0] ?? null;
  };

  /** Every `self.name = value` of a class, read once. */
  const ownAttributes = new Map<string, Map<string, { scope: Scope; assignment: ReturnType<typeof readAssignment> }[]>>();
  function attributesOf(item: ClassNode) {
    const known = ownAttributes.get(item.id);
    if (known) return known;
    const found = new Map<string, { scope: Scope; assignment: ReturnType<typeof readAssignment> }[]>();
    for (const method of item.methods.values()) {
      const self = method.parameters[0]?.name;
      for (const statement of descendants(method.body, "AssignStatement")) {
        const assignment = readAssignment(statement);
        const names = assignment.targets.length === 1 ? dotted(assignment.targets[0] as SyntaxNode, item.file.text).names : [];
        if (names.length !== 2 || names[0] !== self) continue;
        (found.get(names[1] as string) ?? found.set(names[1] as string, []).get(names[1] as string))?.push({ scope: functionScope(method), assignment });
      }
    }
    ownAttributes.set(item.id, found);
    return found;
  }

  const attributeTypes = new Map<string, Type | null>();
  const readingAttributes = new Set<string>();
  function attributeType(owner: ClassNode, name: string, depth: number): Type | null {
    const key = `${owner.id}.${name}`;
    const known = attributeTypes.get(key);
    if (known !== undefined) return known;
    if (readingAttributes.has(key)) return null;
    readingAttributes.add(key);
    const type = readAttributeType(owner, name, Math.min(depth, 12));
    readingAttributes.delete(key);
    if (sharedValuesKnown && (type || readingAttributes.size === 0)) attributeTypes.set(key, type);
    return type;
  }

  function readAttributeType(owner: ClassNode, name: string, depth: number): Type | null {
    for (const item of lineage(owner.id)) {
      const field = item.fields.get(name);
      if (field) return typeOfAnnotation(fileScope(item.file), field.type, depth + 1) ?? typeOf(fileScope(item.file), field.value, depth + 1) ?? laterType(`${item.id}.${name}`, depth);
      const property = item.methods.get(name);
      if (property) return property.decorators.some((decorator) => /property$/.test(decoratorNames(item.file, decorator).at(-1) ?? "")) ? typeOfFunction(property, depth + 1) : null;
      for (const { scope, assignment } of attributesOf(item).get(name) ?? []) {
        const type = typeOfAnnotation(scope, assignment.type, depth + 1) ?? typeOf(scope, assignment.values[0], depth + 1);
        if (type) return type;
      }
      const later = laterType(`${item.id}.${name}`, depth);
      if (later) return later;
    }
    return null;
  }

  /**
   * Values kept on the app or the request: `app.state.db = client`, read later as `request.app.state.db`.
   * Nothing in the handler names the database, so this is where a missing link would look like no link at all.
   */
  const sharedValues = new Map<string, { scope: Scope; value: SyntaxNode }[]>();
  function sharedName(scope: Scope, names: string[]): { key: string; rest: string[] } | null {
    if (names.length < 2) return null;
    const first = names[0] as string;
    const type = typeOfRoot(scope, first);
    let rest = names.slice(1);
    const isWeb = type?.kind === "package" && /^(fastapi|starlette)(\.|$)/.test(type.pkg);
    let holder = isWeb && /^(Request|WebSocket|HTTPConnection)$/.test(type.name) ? "request" : isWeb && /^(FastAPI|Starlette)$/.test(type.name) ? "app" : null;
    if (!holder && !type && lookupLocal(scope, first)?.kind === "parameter" && /^(request|app)$/.test(first)) holder = first;
    if (!holder && type?.kind === "instance" && packageBases(type.id).some((base) => /^(fastapi|starlette)(\.|$)/.test(base.pkg) && /^(FastAPI|Starlette)$/.test(base.name))) holder = "app";
    if (!holder) return null;
    if (holder === "request" && rest[0] === "app") {
      holder = "app";
      rest = rest.slice(1);
    }
    if (rest[0] === "state" && rest[1]) return { key: `${holder}.state.${rest[1]}`, rest: rest.slice(2) };
    if (holder === "app" && rest[0] && !APP_MEMBERS.has(rest[0]) && !VERBS.has(rest[0]) && !/^(add|include)_/.test(rest[0])) return { key: `app.${rest[0]}`, rest: rest.slice(1) };
    return null;
  }

  /** The type of a single name, without looking at what hangs off it. */
  function typeOfRoot(scope: Scope, name: string): Type | null {
    const local = lookupLocal(scope, name);
    if (local) {
      if (local.kind === "opaque" || local.kind === "import" || readingLocals.has(local)) return null;
      readingLocals.add(local);
      const type = typeOfLocal(local, 1);
      readingLocals.delete(local);
      return type;
    }
    const key = `${scope.file.path}#${name}`;
    const cached = rootTypes.get(key);
    if (cached !== undefined) return cached;
    if (readingRoots.has(key)) return null;
    readingRoots.add(key);
    const type = readRootType(scope, name);
    readingRoots.delete(key);
    if (sharedValuesKnown) rootTypes.set(key, type);
    return type;
  }
  const readingRoots = new Set<string>();
  const readingLocals = new Set<Local>();

  function readRootType(scope: Scope, name: string): Type | null {
    const hit = nameInFile(scope.file.path, name);
    const held = hit?.kind === "symbol" ? valueOf(hit.id) : undefined;
    return held && hit?.kind === "symbol" ? (typeOfAnnotation(fileScope(homeOf(hit.id)), held.type) ?? typeOf(fileScope(homeOf(hit.id)), held.value, 1)) : null;
  }
  /** Types of top-level names, kept once everything they can depend on has been read. */
  const rootTypes = new Map<string, Type | null>();
  let sharedValuesKnown = false;

  function findSharedValues(places: { scope: Scope; nodes: SyntaxNode[] }[]) {
    for (const { scope, nodes } of places) {
      for (const statement of nodes.flatMap((node) => descendants(node, "AssignStatement"))) {
        const assignment = readAssignment(statement);
        assignment.targets.forEach((target, index) => {
          if (target.name !== "MemberExpression") return;
          const { base, names } = dotted(target, scope.file.text);
          const shared = base.name === "VariableName" ? sharedName(scope, names) : null;
          const value = assignment.values.length === assignment.targets.length ? assignment.values[index] : assignment.values[0];
          if (!shared || shared.rest.length > 0 || !value || value.name === "None") return;
          sharedValues.set(shared.key, [...(sharedValues.get(shared.key) ?? []), { scope, value }]);
        });
      }
    }
  }

  /** What is kept under a name: one type when every assignment agrees, `plain` for text and numbers, or null. */
  function sharedType(key: string, depth: number): Type | "plain" | null {
    const values = sharedValues.get(key) ?? [];
    if (values.length === 0) return null;
    if (values.every(({ value }) => ["String", "FormatString", "ContinuedString", "Number", "Boolean"].includes(unwrap(value).name))) return "plain";
    const types = values.map(({ scope, value }) => typeOf(scope, value, depth + 1));
    const first = types[0];
    if (!first) return null;
    const same = types.every((type) => type && type.kind === first.kind && (type.kind === "package" ? type.pkg.split(".")[0] === (first as { pkg: string }).pkg.split(".")[0] : type.id === (first as { id: string }).id));
    return same ? first : null;
  }

  /** What an expression gives, as far as it matters here: an object of a class, a library object, or rows of a table. */
  function typeOf(scope: Scope, node: SyntaxNode | undefined, depth = 0): Type | null {
    if (!node || depth > 24) return null;
    const value = unwrap(node);
    if (value.name === "BinaryExpression" || value.name === "ConditionalExpression") {
      for (const part of children(value)) {
        const type = ["VariableName", "CallExpression", "MemberExpression"].includes(part.name) ? typeOf(scope, part, depth + 1) : null;
        if (type) return type;
      }
      return null;
    }
    if (value.name === "CallExpression") {
      const callee = value.firstChild as SyntaxNode;
      const args = readArguments(childOf(value, "ArgList"), scope.file.text);
      const queried = queriedTable(scope, callee, args);
      if (queried) return queried.single ? { kind: "instance", id: queried.id } : { kind: "rows", id: queried.id };
      const { base, names } = dotted(callee, scope.file.text);
      if (base.name === "VariableName") {
        const hit = resolveNames(scope, names);
        if (hit?.kind === "symbol") {
          if (hit.rest.length === 0) {
            if (classOf(hit.id)) return { kind: "instance", id: hit.id };
            const fn = functionOf(hit.id);
            if (fn) return typeOfFunction(fn, depth + 1);
            // `SessionLocal = sessionmaker(...)`, then `SessionLocal()`.
            return typeOf(fileScope(homeOf(hit.id)), valueOf(hit.id)?.value, depth + 1);
          }
          const item = classOf(hit.id);
          // `User.model_validate(data)` and other class methods that build an object.
          if (item && hit.rest.length === 1) {
            const method = lineage(hit.id).map((parent) => parent.methods.get(hit.rest[0] as string)).find((found) => found !== undefined);
            if (method?.returns) return typeOfFunction(method, depth + 1);
            if (/^(model_validate|model_construct|parse_obj|from_orm|construct)$/.test(hit.rest[0] as string)) return { kind: "instance", id: hit.id };
          }
        }
        if (hit?.kind === "package") return { kind: "package", pkg: hit.pkg, name: hit.rest.at(-1) ?? hit.name ?? "" };
      }
      // A method of an object: rows keep their table, a library session stays one, and a typed method tells its result.
      const method = names.at(-1) ?? "";
      const holder = callee.name === "MemberExpression" ? typeOf(scope, callee.firstChild as SyntaxNode, depth + 1) : null;
      if (holder?.kind === "rows") return ROW_METHODS.has(method) ? { kind: "instance", id: holder.id } : holder;
      if (holder?.kind === "instance") {
        const found = lineage(holder.id).map((item) => item.methods.get(method)).find((item) => item !== undefined);
        return found ? typeOfFunction(found, depth + 1) : null;
      }
      if (holder?.kind === "package") {
        const argument = args.positional[0] ? typeOf(scope, args.positional[0], depth + 1) : null;
        if (isSession(holder) && /^(exec|execute|scalars|scalar|stream)$/.test(method) && argument?.kind === "rows") return method === "scalar" ? { kind: "instance", id: argument.id } : argument;
        return holder;
      }
      return null;
    }
    const { base, names } = dotted(value, scope.file.text);
    if (base.name !== "VariableName") {
      // `client["shop"]` is still an object of the same library.
      if (base === value && childOf(value, "Subscript", "[")) {
        const indexed = typeOf(scope, value.firstChild as SyntaxNode, depth + 1);
        return indexed?.kind === "package" ? indexed : null;
      }
      const holder = value.name === "MemberExpression" && base !== value ? typeOf(scope, base, depth + 1) : null;
      return holder?.kind === "package" ? holder : null;
    }
    const shared = sharedName(scope, names);
    const hit = resolveNames(scope, names);
    let type: Type | null = null;
    let rest: string[] = [];
    if (shared) {
      const kept = sharedType(shared.key, depth);
      type = kept === "plain" ? null : kept;
      rest = shared.rest;
    } else if (hit?.kind === "local") {
      type = typeOfLocal(hit.local, depth + 1);
      if (hit.local.kind === "value" && hit.local.item && type?.kind === "rows") type = { kind: "instance", id: type.id };
      rest = hit.rest;
    } else if (hit?.kind === "self") {
      type = { kind: "instance", id: hit.owner.id };
      rest = hit.rest;
    } else if (hit?.kind === "symbol") {
      const held = valueOf(hit.id);
      const owner = classOf(hit.id);
      if (owner && hit.rest[0] && !methodOf(owner.id, hit.rest[0])) {
        // `Database.client`, kept on the class itself.
        type = attributeType(owner, hit.rest[0], depth + 1);
        rest = hit.rest.slice(1);
      } else if (!held) {
        return null;
      } else {
        type = typeOfAnnotation(fileScope(homeOf(hit.id)), held.type, depth + 1) ?? typeOf(fileScope(homeOf(hit.id)), held.value, depth + 1) ?? laterType(hit.id, depth);
        rest = hit.rest;
        if (!type && rest[0]) {
          type = laterType(`${hit.id}.${rest[0]}`, depth);
          rest = rest.slice(1);
        }
      }
    } else if (hit?.kind === "package") {
      return { kind: "package", pkg: hit.pkg, name: hit.rest.at(-1) ?? hit.name ?? "" };
    }
    for (const name of rest) {
      if (type?.kind === "instance") {
        const owner = classOf(type.id);
        type = owner ? attributeType(owner, name, depth + 1) : null;
      } else if (type?.kind !== "package") {
        return null;
      } else if (/^(fastapi|starlette)(\.|$)/.test(type.pkg)) {
        // `app.routes` is not an app.
        type = { ...type, name };
      }
    }
    return type;
  }

  const isSession = (type: Type | null) => type?.kind === "package" && SESSION_PACKAGE.test(type.pkg) && SESSION_NAMES.test(type.name);

  const tableOf = (scope: Scope, node: SyntaxNode | undefined): string | null => {
    if (!node) return null;
    // `select(User.id)` reads the same table as `select(User)`.
    const hit = resolveNames(scope, dotted(node, scope.file.text).names);
    return hit?.kind === "symbol" && tables.has(hit.id) ? hit.id : null;
  };

  /** The table in `select(User)`, `session.query(User)`, `session.get(User, id)`, `insert(User)` and the like. */
  function queriedTable(scope: Scope, callee: SyntaxNode, args: Arguments): { id: string; ids: string[]; name: string; kind: "read" | "write"; single: boolean } | null {
    if (tables.size === 0) return null;
    const { names } = dotted(callee, scope.file.text);
    const last = callee.name === "MemberExpression" ? word(scope.file, childOf(callee, "PropertyName") ?? callee) : names.at(-1);
    if (!last || !/^(select|query|get|get_one|insert|update|delete|select_from|join|outerjoin|exists)$/.test(last)) return null;
    const ids = args.positional.map((argument) => tableOf(scope, argument)).filter((id) => id !== null);
    const first = ids[0];
    if (!first) return null;
    if (callee.name !== "MemberExpression") {
      const hit = resolveNames(scope, names);
      if (hit?.kind !== "package" || !SESSION_PACKAGE.test(hit.pkg)) return null;
    }
    const kind = ["insert", "update", "delete"].includes(last) ? "write" : "read";
    // `.delete(User)` and `.update(User)` on an unknown object could be anything. The functions are certain.
    if (kind === "write" && callee.name === "MemberExpression" && resolveNames(scope, names)?.kind !== "package") return null;
    return { id: first, ids, name: last, kind, single: last === "get" || last === "get_one" };
  }

  /** Addresses that start with a setting, read from the default the code gives it. */
  const defaultsUsed = new Set<string>();
  function constString(scope: Scope, node: SyntaxNode | undefined, depth = 0): string | null {
    if (!node || depth > 6) return null;
    const value = unwrap(node);
    const fixed = stringValue(value, scope.file.text);
    if (fixed !== null) return fixed;
    if (value.name === "FormatString") {
      const raw = word(scope.file, value);
      const open = raw.match(/^[rRfF]{1,2}("""|'''|"|')/);
      if (!open) return null;
      let text = "";
      let at = value.from + open[0].length;
      for (const part of children(value).filter((child) => child.name === "FormatReplacement")) {
        const inner = children(part).find((child) => !PART.has(child.name));
        const piece = constString(scope, inner, depth + 1);
        if (piece === null) return null;
        text += scope.file.text.slice(at, part.from) + piece;
        at = part.to;
      }
      return text + scope.file.text.slice(at, value.to - (open[1] as string).length);
    }
    if (value.name === "BinaryExpression") {
      const parts = children(value);
      if (parts.length !== 3 || word(scope.file, parts[1] as SyntaxNode) !== "+") return null;
      const left = constString(scope, parts[0], depth + 1);
      const right = constString(scope, parts[2], depth + 1);
      return left === null || right === null ? null : left + right;
    }
    if (value.name === "CallExpression") {
      // `Field(default="/api")`, `config("API_PREFIX", default="/api")` and `os.getenv("API_PREFIX", "/api")`.
      const called = dotted(value.firstChild as SyntaxNode, scope.file.text).names.at(-1) ?? "";
      const args = readArguments(childOf(value, "ArgList"), scope.file.text);
      const setting = args.positional[0] ? stringValue(args.positional[0], scope.file.text) : null;
      const isEnvironment = /^(getenv|get|config|env|str)$/.test(called) && setting !== null && /^[A-Z][A-Z0-9_]*$/.test(setting);
      const fallback = args.named.get("default") ?? (isEnvironment ? args.positional[1] : called === "Field" ? args.positional[0] : undefined);
      if (!fallback || !(isEnvironment || called === "Field")) return null;
      const text = constString(scope, fallback, depth + 1);
      if (text !== null && isEnvironment) defaultsUsed.add(setting);
      return text;
    }
    const { base, names } = dotted(value, scope.file.text);
    if (base.name !== "VariableName") return null;
    const hit = resolveNames(scope, names);
    if (hit?.kind === "symbol" && hit.rest.length === 0) return constString(fileScope(homeOf(hit.id)), valueOf(hit.id)?.value, depth + 1);
    if (hit?.kind === "local" && hit.rest.length === 0) return hit.local.kind === "value" && !hit.local.item ? constString(hit.local.scope, hit.local.value, depth + 1) : null;
    // `settings.API_PREFIX`, where `settings = Settings()`.
    const name = names.at(-1) as string;
    const asClass = hit?.kind === "symbol" && classOf(hit.id) ? hit.id : null;
    const holder = asClass ? ({ kind: "instance", id: asClass } as Type) : names.length > 1 ? typeOf(scope, value.firstChild as SyntaxNode, depth + 1) : null;
    if (holder?.kind !== "instance") return null;
    for (const item of lineage(holder.id)) {
      const field = item.fields.get(name);
      if (!field) continue;
      const text = constString(fileScope(item.file), field.value, depth + 1);
      if (text !== null && isSettings(holder.id)) defaultsUsed.add(`${item.name}.${name}`);
      return text;
    }
    return null;
  }

  // ---------- FastAPI ----------

  type RouterEvent = { type: "route"; methods: string[]; path: string; entry: string; file: string } | { type: "mount"; prefix: string | null; child: string; around: AroundRef[] };
  interface RouterInfo {
    key: string;
    isApp: boolean;
    prefix: string | null;
    around: AroundRef[];
    events: RouterEvent[];
  }
  const routers = new Map<string, RouterInfo>();
  const passed = new Map<string, string>();
  const routerAt = new Map<string, string>();
  const regionNames = new Map<string, number>();
  /** `service = Service(client)`: what is passed in matters too, so it is kept apart under a name of its own. */
  const builtWith = new Map<string, string>();

  function addRegion(scope: Scope, name: string, nodes: SyntaxNode[], parameters?: Parameter[]): string {
    const count = (regionNames.get(`${scope.file.path}#${name}`) ?? 0) + 1;
    regionNames.set(`${scope.file.path}#${name}`, count);
    const owner = addSymbol(scope.file, count === 1 ? name : `${name} (${count})`, lineOf(scope.file, nodes[0] as SyntaxNode));
    regions.push({ scope, owner, nodes, ...(parameters ? { parameters } : {}) });
    for (const node of nodes) claimed.add(keyOf(scope.file, node));
    return owner;
  }

  /** The FastAPI class behind a class of the project's own, behind another name for it, or behind a function that makes one. */
  function routerClass(scope: Scope, node: SyntaxNode, depth = 0): string | null {
    if (depth > 6) return null;
    const value = unwrap(node);
    const fromBases = (inside: Scope, definition: SyntaxNode): string | null => {
      for (const base of readArguments(childOf(definition, "ArgList"), inside.file.text).positional) {
        const found = routerClass(inside, base, depth + 1);
        if (found) return found;
      }
      return null;
    };
    const { base, names } = dotted(value.name === "CallExpression" ? (value.firstChild as SyntaxNode) : value, scope.file.text);
    if (base.name !== "VariableName") return null;
    const hit = resolveNames(scope, names);
    if (value.name === "CallExpression") {
      // `APIRouter = make_router_class(...)`, where the function returns a class it defines.
      const fn = hit?.kind === "symbol" && hit.rest.length === 0 ? functionOf(hit.id) : undefined;
      if (!fn) return null;
      for (const statement of descendants(fn.body, "ReturnStatement")) {
        const result = children(statement)[1];
        const name = result && unwrap(result).name === "VariableName" ? word(fn.file, unwrap(result)) : null;
        const inner = name ? descendants(fn.body, "ClassDefinition").find((item) => word(fn.file, childOf(item, "VariableName") ?? item) === name) : undefined;
        const found = inner ? fromBases(functionScope(fn), inner) : result ? routerClass(functionScope(fn), result, depth + 1) : null;
        if (found) return found;
      }
      return null;
    }
    if (hit?.kind === "package") {
      const name = hit.rest.at(-1) ?? hit.name ?? "";
      return /^(fastapi|starlette)(\.|$)/.test(hit.pkg) && /^(FastAPI|APIRouter|Starlette|Router)$/.test(name) ? name : null;
    }
    if (hit?.kind !== "symbol" || hit.rest.length > 0) return null;
    const own = classOf(hit.id);
    if (own) return fromBases(fileScope(own.file), own.node);
    const held = valueOf(hit.id)?.value;
    return held ? routerClass(fileScope(homeOf(hit.id)), held, depth + 1) : null;
  }

  function createRouter(scope: Scope, call: SyntaxNode, key: string): string | null {
    const value = unwrap(call);
    if (value.name !== "CallExpression") return null;
    const made = routerClass(scope, value.firstChild as SyntaxNode);
    if (!made) return null;
    // `users_router = r = APIRouter()` gives one router two names.
    const place = keyOf(scope.file, value);
    const known = routerAt.get(place);
    if (known) return known;
    if (routers.has(key)) return key;
    routerAt.set(place, key);
    const args = readArguments(childOf(value, "ArgList"), scope.file.text);
    const prefix = args.named.get("prefix");
    const router: RouterInfo = { key, isApp: /^(FastAPI|Starlette)$/.test(made), prefix: prefix ? constString(scope, prefix) : "", around: [], events: [] };
    routers.set(key, router);
    const shared = args.named.get("dependencies");
    if (shared) router.around.push({ entry: addRegion(scope, `${key.slice(key.search(/[#@]/) + 1).replace(/^\d.*/, "router")} dependencies`, [shared]), role: "dependency" });
    if (router.isApp) startupFiles.add(scope.file.path);
    return key;
  }

  function routerKey(scope: Scope, node: SyntaxNode | undefined, depth = 0): string | null {
    if (!node || depth > 8) return null;
    const value = unwrap(node);
    if (value.name === "CallExpression") {
      const made = createRouter(scope, value, `${scope.file.path}@${value.from}`);
      if (made) return made;
      const hit = resolveNames(scope, dotted(value.firstChild as SyntaxNode, scope.file.text).names);
      const fn = hit?.kind === "symbol" && hit.rest.length === 0 ? functionOf(hit.id) : undefined;
      for (const statement of fn ? descendants(fn.body, "ReturnStatement") : []) {
        const result = children(statement)[1];
        const found = fn && result ? routerKey(functionScope(fn), result, depth + 1) : null;
        if (found) return found;
      }
      return null;
    }
    return routerOfNames(scope, dotted(value, scope.file.text).names, depth);
  }

  function routerOfNames(scope: Scope, names: string[], depth = 0): string | null {
    const hit = resolveNames(scope, names);
    if (hit?.kind === "symbol" && hit.rest.length === 0) {
      if (routers.has(hit.id)) return hit.id;
      const home = homeOf(hit.id);
      const value = valueOf(hit.id)?.value;
      return value ? (createRouter(fileScope(home), value, hit.id) ?? routerKey(fileScope(home), value, depth + 1)) : null;
    }
    if (hit?.kind === "local" && hit.rest.length === 0) {
      const { local } = hit;
      if (local.kind === "value" && !local.item) return routerKey(local.scope, local.value, depth + 1);
      if (local.kind !== "parameter" || !local.fn) return null;
      const filled = passed.get(`${local.fn.id}:${local.parameter.name}`);
      if (filled) return filled;
      const type = typeOfAnnotation(local.scope, local.parameter.type);
      if (type?.kind !== "package" || !/^(FastAPI|APIRouter)$/.test(type.name)) return null;
      const key = `${local.fn.id}:${local.parameter.name}`;
      if (!routers.has(key)) routers.set(key, { key, isApp: false, prefix: "", around: [], events: [] });
      return key;
    }
    return null;
  }

  /** Every function in the project, with the scope its body sees. */
  function everyFunction(): { fn: FunctionNode; scope: Scope }[] {
    return [...files.values()].flatMap((file) => [...file.functions.values(), ...[...file.classes.values()].flatMap((item) => [...item.methods.values()])].map((fn) => ({ fn, scope: functionScope(fn) })));
  }

  /** All code in the project, with what it can see. */
  function everyPlace(functions: ReturnType<typeof everyFunction>): { scope: Scope; nodes: SyntaxNode[] }[] {
    return [
      ...[...files.values()].map((file) => ({ scope: fileScope(file), nodes: children(file.top).filter((node) => !["FunctionDefinition", "ClassDefinition", "DecoratedStatement"].includes(node.name)) })),
      ...functions.map(({ fn, scope }) => ({ scope, nodes: [fn.body] })),
    ];
  }
  function everyCall(places: ReturnType<typeof everyPlace>) {
    return places.flatMap(({ scope, nodes }) => nodes.flatMap((node) => descendants(node, "CallExpression").map((call) => ({ scope, call }))));
  }

  let unnamed = 0;
  let unplaced = 0;
  let unread = 0;
  /** Decorators that hand a function to a router. The function does not call the router back. */
  const registrations = new Set<string>();
  function discoverRoutes(everyFunctionFound: ReturnType<typeof everyFunction>, everyCallFound: ReturnType<typeof everyCall>) {
    // A test builds small apps of its own, and mounts the real routers elsewhere.
    const functions = everyFunctionFound.filter(({ fn }) => classifyPython(fn.file.path, usedTests.has(fn.file.path)) !== "test");
    const calls = everyCallFound.filter(({ scope }) => classifyPython(scope.file.path, usedTests.has(scope.file.path)) !== "test");
    const usesFastApi = [...files.values()].some((file) => [...file.imports.values()].some((binding) => binding.type === "package" && /^fastapi(\.|$)/.test(binding.pkg)));
    if (!usesFastApi) return;

    // `register_routers(app)`: the parameter is that app.
    for (let round = 0; round < 2; round++) {
      for (const { scope, call } of calls) {
        const hit = resolveNames(scope, dotted(call.firstChild as SyntaxNode, scope.file.text).names);
        const fn = hit?.kind === "symbol" && hit.rest.length === 0 ? functionOf(hit.id) : undefined;
        if (!fn) continue;
        const args = readArguments(childOf(call, "ArgList"), scope.file.text);
        const pairs = [...args.positional.map((node, index) => [fn.parameters[index]?.name, node] as const), ...args.named];
        for (const [name, node] of pairs) {
          const key = name && ["VariableName", "MemberExpression"].includes(unwrap(node).name) ? routerKey(scope, node) : null;
          if (key && !passed.has(`${fn.id}:${name}`)) passed.set(`${fn.id}:${name}`, key);
        }
      }
    }

    const methodsIn = (scope: Scope, node: SyntaxNode | undefined) => (node ? descendants(node, "String").map((item) => stringValue(item, scope.file.text)?.toUpperCase()).filter((item) => item !== undefined) : ["GET"]);
    const register = (scope: Scope, router: RouterInfo, methods: string[], address: SyntaxNode | undefined, entry: string) => {
      const path = constString(scope, address);
      if (address) claimed.add(keyOf(scope.file, address));
      if (path === null) {
        unnamed++;
        return;
      }
      router.events.push({ type: "route", methods, path, entry, file: scope.file.path });
    };

    /** Reads `@router.get("/users")` and its kind. `entry` gives the symbol of the function below it. */
    const readDecorators = (scope: Scope, decorators: SyntaxNode[], entry: () => string) => {
      const { file } = scope;
      for (const decorator of decorators) {
        const names = decoratorNames(file, decorator);
        const verb = names.at(-1) ?? "";
        const args = readArguments(decoratorArguments(decorator), file.text);
        const address = args.positional[0] ?? args.named.get("path");
        const key = names.length > 1 ? routerOfNames(scope, names.slice(0, -1)) : null;
        const router = key ? routers.get(key) : undefined;
        if (!router) {
          if (/^(task|shared_task|periodic_task)$/.test(verb)) backgroundEntries.push(entry());
          const text = names.length > 1 && VERBS.has(verb) ? constString(scope, address) : null;
          if (text !== null && (text === "" || text.startsWith("/"))) unplaced++;
          continue;
        }
        registrations.add(keyOf(file, decorator));
        if (verb === "middleware") router.around.push({ entry: entry(), role: "middleware" });
        else if (verb === "on_event" || verb === "exception_handler") backgroundEntries.push(entry());
        else if (VERBS.has(verb)) register(scope, router, [VERBS.get(verb) as string], address, entry());
        else if (verb === "api_route") register(scope, router, methodsIn(scope, args.named.get("methods")), address, entry());
      }
    };

    for (const { fn, scope } of functions) {
      readDecorators(fileScope(fn.file), fn.decorators, () => fn.id);
      // `def create_app():` often holds the routes themselves. Each is its own piece of code, not part of the factory.
      for (const statement of descendants(fn.body, "DecoratedStatement")) {
        const node = childOf(statement, "FunctionDefinition");
        const body = node ? childOf(node, "Body") : undefined;
        const nameNode = node ? childOf(node, "VariableName") : undefined;
        let around = statement.parent;
        while (around && around.name !== "FunctionDefinition" && around.name !== "ClassDefinition") around = around.parent;
        if (!node || !body || !nameNode || around?.from !== fn.node.from) continue;
        const parameters = readParameters(childOf(node, "ParamList"), fn.file.text);
        let symbol: string | null = null;
        readDecorators(scope, children(statement).filter((child) => child.name === "Decorator"), () => {
          claimed.add(keyOf(fn.file, statement));
          symbol ??= addRegion(scopeOf({ file: fn.file, node, parameters, body }, scope), `${shortName(fn.id)}.${word(fn.file, nameNode)}`, [body], parameters);
          return symbol;
        });
      }
    }

    for (const { scope, call } of calls) {
      const callee = call.firstChild as SyntaxNode;
      if (callee.name !== "MemberExpression") continue;
      const name = word(scope.file, childOf(callee, "PropertyName") ?? callee);
      if (!["include_router", "add_api_route", "add_middleware", "mount"].includes(name)) continue;
      const key = routerKey(scope, callee.firstChild as SyntaxNode);
      const router = key ? routers.get(key) : undefined;
      if (!router) continue;
      const args = readArguments(childOf(call, "ArgList"), scope.file.text);
      if (name === "add_middleware") {
        if (args.positional[0]) router.around.push({ entry: addRegion(scope, `middleware ${dotted(args.positional[0], scope.file.text).names.at(-1) ?? ""}`.trim(), [args.positional[0]]), role: "middleware" });
      } else if (name === "add_api_route") {
        const endpoint = args.positional[1] ?? args.named.get("endpoint");
        const hit = endpoint ? resolveNames(scope, dotted(endpoint, scope.file.text).names) : null;
        if (!endpoint) continue;
        const methods = methodsIn(scope, args.named.get("methods"));
        const address = args.positional[0] ?? args.named.get("path");
        // `users.list`, where `users` is an object: the route is the line that names it.
        const isPlain = hit?.kind === "symbol" && (hit.rest.length === 0 || classOf(hit.id) !== undefined);
        const entry = isPlain ? hit.id : addRegion(scope, `${methods[0] ?? "GET"} ${constString(scope, address) ?? "route"}`, [endpoint]);
        if (isPlain) claimed.add(keyOf(scope.file, endpoint));
        else givenHandlers.add(keyOf(scope.file, endpoint));
        register(scope, router, methods, address, entry);
      } else {
        const childNode = name === "mount" ? (args.positional[1] ?? args.named.get("app")) : (args.positional[0] ?? args.named.get("router"));
        const prefix = name === "mount" ? (args.positional[0] ?? args.named.get("path")) : args.named.get("prefix");
        const shared = args.named.get("dependencies");
        if (name === "include_router" && childNode && eachOf(scope, [childNode]).every((item) => !item[0] || !routerKey(item[0].scope, item[0].node))) unread++;
        for (const item of childNode ? eachOf(scope, [childNode, ...(prefix ? [prefix] : [])]) : []) {
          const child = item[0] ? routerKey(item[0].scope, item[0].node) : null;
          if (!child || child === key) continue;
          if (childNode) claimed.add(keyOf(scope.file, childNode));
          router.events.push({ type: "mount", prefix: prefix ? (item[1] ? constString(item[1].scope, item[1].node) : null) : "", child, around: shared ? [{ entry: addRegion(scope, "router dependencies", [shared]), role: "dependency" }] : [] });
        }
      }
    }
  }

  interface Placed {
    scope: Scope;
    node: SyntaxNode;
  }
  /**
   * Reads arguments once per turn of the loop around them. It covers `for router in routers`,
   * `for router, prefix in routers` and `for mount in mounts`, then `mount.router`. Without a loop, the arguments as they are.
   */
  function eachOf(scope: Scope, nodes: SyntaxNode[]): (Placed | null)[][] {
    const asWritten = [nodes.map((node) => ({ scope, node }))];
    const first = nodes[0] as SyntaxNode;
    const name = dotted(first, scope.file.text).names[0];
    let loop: SyntaxNode | null = first.parent;
    const targetsOf = (statement: SyntaxNode) => {
      const parts = children(statement);
      const split = parts.findIndex((part) => part.name === "in");
      const targets = parts.slice(0, split).flatMap((part) => (part.name === "TupleExpression" || part.name === "ParenthesizedExpression" ? children(part) : [part]));
      return { targets: targets.filter((part) => part.name === "VariableName").map((part) => word(scope.file, part)), source: parts[split + 1] };
    };
    while (loop && !(loop.name === "ForStatement" && targetsOf(loop).targets.includes(name ?? ""))) loop = loop.name === "FunctionDefinition" ? null : loop.parent;
    if (!loop) return asWritten;
    const { targets, source } = targetsOf(loop);
    if (!source) return [];
    const list = follow({ scope, node: source });
    if (!list || !["ArrayExpression", "TupleExpression"].includes(list.node.name)) return [];
    const parts = (node: SyntaxNode) => children(node).filter((child) => !["[", "]", "(", ")", ",", "Comment"].includes(child.name));
    return parts(list.node).map((item) => {
      const turn = unwrap(item);
      // Inside this turn, each name of the loop stands for one value.
      const values = targets.length > 1 ? (turn.name === "TupleExpression" ? parts(turn) : []) : [item];
      const inside: Scope = { file: scope.file, parent: scope, locals: new Map(targets.map((target, at): [string, Local] => [target, values[at] ? { kind: "value", value: values[at], scope: list.scope } : { kind: "opaque" }])) };
      return nodes.map((node): Placed | null => {
        const { base, names } = dotted(node, scope.file.text);
        const index = base.name === "VariableName" ? targets.indexOf(names[0] as string) : -1;
        if (index === -1) return { scope: inside, node };
        if (names.length === 1) return values[index] ? { scope: list.scope, node: values[index] } : null;
        // `RouterMount(users_router, "/users")`: the fields of the class give each argument its name.
        if (names.length !== 2 || targets.length > 1 || turn.name !== "CallExpression") return null;
        const field = names[1] as string;
        const args = readArguments(childOf(turn, "ArgList"), list.scope.file.text);
        const given = args.named.get(field);
        if (given) return { scope: list.scope, node: given };
        const hit = resolveNames(list.scope, dotted(turn.firstChild as SyntaxNode, list.scope.file.text).names);
        const made = hit?.kind === "symbol" && hit.rest.length === 0 ? classOf(hit.id) : undefined;
        if (!made || methodOf(made.id, "__init__")) return null;
        const held = args.positional[[...made.fields].filter(([, item]) => item.type).findIndex(([key]) => key === field)];
        if (held) return { scope: list.scope, node: held };
        const fallback = made.fields.get(field)?.value;
        return fallback ? { scope: fileScope(made.file), node: fallback } : null;
      });
    });
  }

  /** The value a name was given, where it was given. */
  function follow(place: Placed, depth = 0): Placed | null {
    const node = unwrap(place.node);
    if (depth > 4 || !["VariableName", "MemberExpression"].includes(node.name)) return { scope: place.scope, node };
    const hit = resolveNames(place.scope, dotted(node, place.scope.file.text).names);
    if (hit?.kind === "symbol" && hit.rest.length === 0) {
      const held = valueOf(hit.id)?.value;
      return held ? follow({ scope: fileScope(homeOf(hit.id)), node: held }, depth + 1) : null;
    }
    return hit?.kind === "local" && hit.rest.length === 0 && hit.local.kind === "value" && !hit.local.item && hit.local.value ? follow({ scope: hit.local.scope, node: hit.local.value }, depth + 1) : null;
  }

  function buildRoutes(): RouteNode[] {
    const served: Parameters<typeof groupRoutes>[0] = [];
    const mounted = new Set([...routers.values()].flatMap((router) => router.events.flatMap((event) => (event.type === "mount" ? [event.child] : []))));
    const visit = (router: RouterInfo, start: string, around: AroundRef[], trail: Set<string>, above: string | null, app: { key: string; file: string }) => {
      if (trail.has(router.key)) return;
      const prefix = joinPath(start, router.prefix ?? "");
      // Addresses cut off at different places are different addresses, even when what is left reads the same.
      const origin = above ?? (router.prefix === null ? router.key : null);
      const all = [...around, ...router.around];
      for (const event of router.events) {
        if (event.type === "route") {
          for (const method of event.methods) served.push({ method, url: joinPath(prefix, event.path), entry: event.entry, file: event.file, around: all, origin, app });
        } else {
          const child = routers.get(event.child);
          if (child) visit(child, joinPath(prefix, event.prefix ?? ""), [...all, ...event.around], new Set(trail).add(router.key), origin ?? (event.prefix === null ? child.key : null), app);
        }
      }
    };
    for (const router of routers.values()) if (!mounted.has(router.key)) visit(router, "", [], new Set(), router.isApp ? null : router.key, { key: router.key, file: router.key.replace(/[#@].*$/, "") });
    for (const router of routers.values()) if (router.isApp) for (const event of router.events) if (event.type === "route") startupFiles.add(event.file);
    return groupRoutes(served, "fastapi", limits);
  }

  // ---------- Phase B: links ----------

  function addEdge(from: string, to: string, kind: EdgeKind, state: EdgeState, file: PythonFile, node: SyntaxNode, detail?: string) {
    if (from === to) return;
    const key = `${from}|${to}|${kind}|${state}|${detail ?? ""}`;
    if (!edges.has(key)) edges.set(key, { from, to, kind, state, evidence: { file: file.path, line: lineOf(file, node) }, ...(detail ? { detail } : {}) });
  }
  const suspects: { file: PythonFile; owner: string; node: SyntaxNode; symbol: string | null; detail: string }[] = [];
  const noted = new Set<string>();
  function addUnknown(file: PythonFile, owner: string, node: SyntaxNode, reason: UnknownReason, detail?: string) {
    const line = lineOf(file, node);
    const key = `${owner}|${line}|${reason}|${detail ?? ""}`;
    if (noted.has(key)) return;
    noted.add(key);
    unknowns.push({ file: file.path, owner, line, reason, ...(detail ? { detail } : {}) });
  }
  /** `name` is what the code uses from the package. The cited line shows `shown`, such as the method called on it. */
  function usePackage(file: PythonFile, owner: string, node: SyntaxNode, pkg: string, name: string | null, shown: string | null = name) {
    // `session.get(User, id)` is already a link to the table. Opening the session is what links to the library.
    if (tables.size > 0 && shown !== name && isSession({ kind: "package", pkg, name: name ?? "" })) return;
    if (isRegistry(pkg, name)) addUnknown(file, owner, node, "shared-state", REGISTRY_NOTE(pkg));
    const service = pythonServiceFor(pkg, name ?? undefined);
    if (AWS_PACKAGE.test(pkg) && /dynamodb/i.test(file.text)) addUnknown(file, owner, node, "dynamic-model-access", "Possibly a database call: this file names DynamoDB");
    if (service) {
      services.set(service.id, { id: service.id, pkg, label: service.label, category: service.category });
      addEdge(owner, service.id, "uses-service", "proven", file, node, shown ?? word(file, node).match(/^\w+/)?.[0]);
    }
  }

  /** The method a name on a class leads to, here or in a parent class. */
  /** Symbols made for local values that code further inside uses, by place. */
  const around = new Map<string, string>();
  /** What `add_api_route` is given, by place. */
  const givenHandlers = new Set<string>();
  /** The app and the request come from the framework. */
  const isRequestLike = (parameter: Parameter) => /^(app|request|req|websocket|ws|response|call_next)$/.test(parameter.name);
  const methodOf = (classId: string, name: string) => lineage(classId).map((item) => item.methods.get(name)).find((method) => method !== undefined);

  /** `start` is the scope of the code that `owner` stands for. What is declared above it belongs to the function around. */
  function walk(scope: Scope, owner: string, roots: SyntaxNode[], within?: Scope) {
    const { file } = scope;
    const start = within ?? scope;
    if (!within) (code.get(owner) ?? code.set(owner, []).get(owner))?.push(...roots.map((root): [number, number] => [root.from, root.to]));

    const visit = (node: SyntaxNode, isRoot = false) => {
      if (!isRoot && claimed.has(keyOf(file, node))) return;
      switch (node.name) {
        case "ImportStatement":
        case "TypeDef":
          return; // Annotations are read where they matter: parameters and fields.
        case "Decorator":
          readDecorator(node);
          return;
        case "FunctionDefinition": {
          // A function inside a function runs as part of it.
          const inner = { file, node, parameters: readParameters(childOf(node, "ParamList"), file.text), body: childOf(node, "Body") as SyntaxNode };
          if (!inner.body) return;
          readSignature(scopeOf(inner, scope), owner, inner.parameters, false);
          walk(scopeOf(inner, scope), owner, [inner.body], start);
          return;
        }
        case "LambdaExpression": {
          const parameters = readParameters(childOf(node, "ParamList"), file.text);
          const body = node.lastChild as SyntaxNode;
          walk(scopeOf({ file, node, parameters, body }, scope), owner, [body], start);
          return;
        }
        case "ClassDefinition": {
          const body = childOf(node, "Body");
          if (body) for (const child of children(body)) visit(child);
          return;
        }
        case "CallExpression":
          readCall(node);
          return;
        case "String":
        case "FormatString":
        case "ContinuedString":
          if (SQL_TEXT.test(word(file, node).replace(/^[a-zA-Z]*["']+/, "")) && node.parent?.name === "ArgList") suspects.push({ file, owner, node, symbol: null, detail: "SQL text" });
          for (const child of children(node)) visit(child);
          return;
        case "MemberExpression":
        case "VariableName":
          readName(node, "references");
          return;
        case "AssignStatement":
          for (const part of children(node)) if (part.name !== "VariableName" || part !== node.firstChild) visit(part);
          return;
        case "ArgList": {
          const args = readArguments(node, file.text);
          for (const part of [...args.positional, ...args.named.values()]) visit(part);
          for (const part of children(node)) if (args.hasSplat && ["VariableName", "CallExpression", "MemberExpression", "DictionaryExpression"].includes(part.name) && !args.positional.includes(part)) visit(part);
          return;
        }
        default:
          for (const child of children(node)) visit(child);
      }
    };

    function readDecorator(node: SyntaxNode) {
      const names = decoratorNames(file, node);
      const nameNode = children(node).find((child) => child.name !== "At") as SyntaxNode;
      if (names.length > 0 && !registrations.has(keyOf(file, node))) link(names, nameNode, "calls");
      const args = decoratorArguments(node);
      if (args) visit(args);
    }

    /** Reads a name or an attribute chain, and records what it leads to. */
    function readName(node: SyntaxNode, usage: EdgeKind) {
      const { base, names } = dotted(node, file.text);
      if (names.length > 0 && base.name === "VariableName") {
        if (readEnvironment(node, names)) return;
        link(names, node, usage);
        return;
      }
      // `get_user().name`, `rows[0].id`: read what the chain starts from.
      if (node.name === "MemberExpression") {
        for (const child of children(node)) if (child.name !== "PropertyName") visit(child);
        const member = childOf(node, "PropertyName");
        const holder = member ? typeOf(scope, node.firstChild as SyntaxNode) : null;
        if (member && holder?.kind === "instance") linkMember(holder.id, word(file, member), member, usage);
        else if (member && holder?.kind === "package" && usage === "calls") usePackage(file, owner, member, holder.pkg, holder.name, word(file, member));
      }
    }

    function link(names: string[], node: SyntaxNode, usage: EdgeKind) {
      const at = node.name === "MemberExpression" ? (childOf(node, "PropertyName") ?? node) : node;
      const shared = sharedName(scope, names);
      if (shared) {
        const type = sharedType(shared.key, 0);
        if (type === "plain") return;
        if (type?.kind === "package") usePackage(file, owner, at, type.pkg, type.name, names.at(-1));
        else if (type?.kind === "instance" && shared.rest.length > 0) followFurther(type.id, shared.rest, at, usage);
        // `request.state.user.id` only reads a value. Calling something on it could reach anything.
        else if (!type && (shared.key.startsWith("app.") || leadsToCall(node) || DATABASE_NAME.test(shared.key))) addUnknown(file, owner, node, "shared-state", SHARED_STATE(shared.key));
        return;
      }
      const hit = resolveNames(scope, names);
      if (!hit) return;
      if (hit.kind === "package") {
        usePackage(file, owner, at, hit.pkg, hit.rest.at(-1) ?? hit.name, names.at(-1));
        if (/^importlib/.test(hit.pkg) && (hit.name ?? hit.rest[0]) === "import_module" && usage === "calls") addUnknown(file, owner, node, "dynamic-import");
        return;
      }
      if (hit.kind === "unresolved") {
        addUnknown(file, owner, node, "unresolved-import", hit.module);
        return;
      }
      if (hit.kind === "module") {
        // A module handed on as a value.
        addEdge(owner, `${hit.file}#${MODULE_SYMBOL}`, "references", "proven", file, node);
        return;
      }
      if (hit.kind === "symbol") {
        const item = classOf(hit.id);
        const [member, ...further] = hit.rest;
        if (!member) {
          addEdge(owner, hit.id, item && usage === "calls" ? "instantiates" : usage, "proven", file, at, shortName(hit.id) === names.at(-1) ? names.at(-1) : undefined);
          return;
        }
        if (item) {
          // `User.email` in a query names a column, so it adds nothing to the link to the table.
          const method = methodOf(item.id, member);
          const kept = method ? null : attributeType(item, member, 0);
          if (kept?.kind === "package" && (usage === "calls" || further.length > 0)) usePackage(file, owner, at, kept.pkg, kept.name, names.at(-1));
          else if (kept?.kind === "instance" && further.length > 0) followFurther(kept.id, further, at, usage);
          // `User.objects.filter(...)`: Django adds the manager to every model.
          const django = !method && !kept && member === "objects" ? packageBases(item.id).find((parent) => /^django\./.test(parent.pkg)) : undefined;
          if (django) usePackage(file, owner, at, django.pkg, django.name, further.at(-1) ?? member);
          if (method) addEdge(owner, method.id, usage, "proven", file, at, member);
          else if (!tables.has(item.id)) addEdge(owner, item.id, "references", "proven", file, node, item.name);
          return;
        }
        const type = typeOf(fileScope(homeOf(hit.id)), valueOf(hit.id)?.value) ?? typeOfAnnotation(fileScope(homeOf(hit.id)), valueOf(hit.id)?.type) ?? laterType(hit.id, 0);
        if (type?.kind === "instance" && linkMember(type.id, member, at, further.length === 0 ? usage : "references", hit.id)) {
          if (further.length > 0) followFurther(type.id, [member, ...further], at, usage);
          return;
        }
        if (type?.kind === "instance" && further.length > 0) followFurther(type.id, [member, ...further], at, usage);
        else if (type?.kind === "package" && usage === "calls" && givenLater.has(hit.id)) usePackage(file, owner, at, type.pkg, type.name, names.at(-1));
        else if (!type && usage === "calls") {
          const kept = laterType(`${hit.id}.${member}`, 0);
          if (kept?.kind === "package") usePackage(file, owner, at, kept.pkg, kept.name, names.at(-1));
        }
        addEdge(owner, hit.id, usage, "proven", file, node, shortName(hit.id));
        return;
      }
      // A local variable, a parameter or `self`.
      const type: Type | null = hit.kind === "self" ? { kind: "instance", id: hit.owner.id } : typeOfLocal(hit.local, 0);
      if (hit.kind === "local" && (type?.kind !== "instance" || hit.rest.length === 0)) linkAround(hit.name, hit.local, hit.rest, node, usage);
      if (hit.rest.length === 0) return;
      if (type?.kind === "instance") followFurther(type.id, hit.rest, at, usage);
      if (hit.kind === "self" && usage === "calls" && hit.rest.length === 1) {
        const name = hit.rest[0] as string;
        if (!methodOf(hit.owner.id, name) && !attributeType(hit.owner, name, 0)) notFound(hit.owner.id, name, at);
      }
      if (type?.kind === "instance") return;
      if (type?.kind === "package" && usage === "calls") usePackage(file, owner, at, type.pkg, type.name, hit.rest.at(-1));
    }

    /** `store` in `def build(): store = make(); @router.get("/") def all(): return store.all()`. What it is set to counts for the route too. */
    function linkAround(name: string, local: Local, rest: string[], node: SyntaxNode, usage: EdgeKind) {
      const isCalled = usage === "calls" || leadsToCall(node);
      if (local.kind === "opaque" || local.kind === "import") return;
      for (let current: Scope | undefined = scope; current; current = current.parent) {
        if (current === local.scope) return;
        if (current === start) break;
      }
      if (local.kind === "parameter") {
        // `router.add_api_route("/x", config.handler)`: the route is whatever is given.
        const isHandler = givenHandlers.has(keyOf(file, node));
        if (local.parameter.type && /^["']?(str|int|float|bool|bytes|dict|list|set|tuple|Dict|List|Set|Tuple)\b/.test(word(file, local.parameter.type))) return;
        if ((isCalled || isHandler) && !PYTHON_PLAIN.has(rest.at(-1) ?? name) && !typeOfLocal(local, 0) && !isRequestLike(local.parameter)) addUnknown(file, owner, node, "injected-dependency", `What ${name} is depends on the caller, so ${rest.at(-1) ?? name} was not followed`);
        return;
      }
      const nodes = local.kind === "definition" ? [local.node] : [...(local.value ? [local.value] : []), ...(local.more ?? [])];
      const first = nodes[0];
      if (!first) return;
      const place = keyOf(local.scope.file, first);
      let region = around.get(place);
      if (!region) {
        region = addSymbol(local.scope.file, `${name} (line ${lineOf(local.scope.file, first)})`, lineOf(local.scope.file, first));
        around.set(place, region);
        // The code stays part of the function around it, which runs it as well.
        regions.push({ scope: local.scope, owner: region, nodes });
      }
      if (region !== owner) addEdge(owner, region, usage, "proven", file, node, name);
    }

    /** True for `x` in `x.find()`, `x["books"].find()` and `x()`. */
    function leadsToCall(node: SyntaxNode): boolean {
      let current = node;
      while (current.parent?.name === "MemberExpression" && current.parent.firstChild?.from === current.from) current = current.parent;
      return current.parent?.name === "CallExpression" && current.parent.firstChild?.from === current.from;
    }

    /** `self.load()`, when no class of the project above this one has a `load`. */
    function notFound(classId: string, name: string, node: SyntaxNode) {
      const bases = packageBases(classId).filter((base) => !/^(abc|typing|typing_extensions|enum|pydantic)(\.|$)/.test(base.pkg));
      for (const base of bases) usePackage(file, owner, node, base.pkg, base.name, name);
      // With a parent from a package, the method is most likely there.
      if (bases.length === 0 && !isPydantic(classId) && !isSettings(classId)) addUnknown(file, owner, node, "injected-dependency", `Where self.${name} is written was not found`);
    }

    function homeClass(from: Scope): ClassNode | undefined {
      for (let current: Scope | undefined = from; current; current = current.parent) {
        for (const local of current.locals.values()) if (local.kind === "parameter" && local.fn?.owner) return local.fn.owner;
      }
      return undefined;
    }

    /** Walks `self.repository.session.add` one attribute at a time. */
    function followFurther(classId: string, names: string[], node: SyntaxNode, usage: EdgeKind) {
      let current: Type | null = { kind: "instance", id: classId };
      names.forEach((name, index) => {
        const last = index === names.length - 1;
        if (current?.kind === "instance") {
          linkMember(current.id, name, node, last ? usage : "references");
          const holder = classOf(current.id);
          current = holder ? attributeType(holder, name, 0) : null;
        } else if (current?.kind === "package" && last && usage === "calls") {
          usePackage(file, owner, node, current.pkg, current.name, name);
        }
      });
    }

    /** Links to a method or a property of an object. `holder` is the variable that keeps it, when there is one. */
    function linkMember(classId: string, name: string, node: SyntaxNode, usage: EdgeKind, holder?: string): boolean {
      const method = methodOf(classId, name);
      if (method) {
        addEdge(owner, method.id, usage, "proven", file, node, name);
        // The object itself would lead to every method of its class.
        if (holder && builtWith.has(holder)) addEdge(owner, builtWith.get(holder) as string, "references", "proven", file, node);
        return true;
      }
      const field = lineage(classId).map((item) => item.fields.get(name)).find((item) => item !== undefined);
      if (field && isSettings(classId)) {
        addEdge(owner, `env:${name.toUpperCase()}`, "reads-env", "proven", file, node, name);
        return true;
      }
      // `student.create()`, where Student extends a Beanie document, comes from the library.
      const record = field || usage !== "calls" || /^(dict|json|copy|model_\w+|to_json|to_mongo)$/.test(name) ? undefined : packageBases(classId).find((parent) => RECORD_PACKAGE.test(parent.pkg));
      if (record) {
        usePackage(file, owner, node, record.pkg, record.name, name);
        return true;
      }
      return false;
    }

    /** `os.environ["NAME"]` and `os.environ.get("NAME")` are read where the name is written. */
    function readEnvironment(node: SyntaxNode, names: string[]): boolean {
      const hit = resolveNames(scope, names);
      return hit?.kind === "package" && hit.pkg === "os" && [hit.name, ...hit.rest].includes("environ");
    }

    function readCall(call: SyntaxNode) {
      const callee = unwrap(call.firstChild as SyntaxNode);
      const list = childOf(call, "ArgList");
      const args = readArguments(list, file.text);
      const { base, names } = dotted(callee, file.text);
      const method = callee.name === "MemberExpression" ? word(file, childOf(callee, "PropertyName") ?? callee) : null;
      const hit = base.name === "VariableName" ? resolveNames(scope, names) : null;

      // `super().load()` runs the method of a parent.
      const parent = callee.name === "MemberExpression" ? unwrap(callee.firstChild as SyntaxNode) : null;
      if (method && parent?.name === "CallExpression" && word(file, parent.firstChild as SyntaxNode) === "super") {
        const home = homeClass(scope);
        const inherited = home ? lineage(home.id).slice(1).map((item) => item.methods.get(method)).find((found) => found !== undefined) : undefined;
        if (inherited) addEdge(owner, inherited.id, "calls", "proven", file, childOf(callee, "PropertyName") ?? callee, method);
        else if (home && !/^__\w+__$/.test(method)) notFound(home.id, method, call);
        if (list) visit(list);
        return;
      }

      // Settings: `os.getenv("X")`, `os.environ.get("X")`.
      if (hit?.kind === "package" && hit.pkg === "os" && /(^|\.)(getenv|environ\.get)$/.test([hit.name, ...hit.rest].filter(Boolean).join("."))) {
        const name = args.positional[0] ? stringValue(args.positional[0], file.text) : null;
        if (name) addEdge(owner, `env:${name}`, "reads-env", "proven", file, call, name);
        if (list) visit(list);
        return;
      }

      // Tables.
      const queried = queriedTable(scope, callee, args);
      if (queried) {
        for (const id of queried.ids) addEdge(owner, (tables.get(id) as ModelNode).id, queried.kind === "read" ? "reads-model" : "writes-model", "proven", file, callee.name === "MemberExpression" ? (childOf(callee, "PropertyName") ?? callee) : callee, queried.name);
      } else if (method && tables.size > 0) {
        const holder = typeOf(scope, callee.firstChild as SyntaxNode);
        if (isSession(holder) && /^(add|delete|merge|add_all|bulk_save_objects)$/.test(method)) {
          const target = args.positional[0];
          const items = target && unwrap(target).name === "ArrayExpression" ? children(unwrap(target)).filter((child) => !["[", "]", ","].includes(child.name)) : target ? [target] : [];
          const written = items.map((item) => typeOf(scope, item));
          for (const type of written) if (type && type.kind !== "package" && tables.has(type.id)) addEdge(owner, (tables.get(type.id) as ModelNode).id, "writes-model", "proven", file, childOf(callee, "PropertyName") ?? callee, method);
          if (written.length === 0 || written.some((type) => !type || type.kind === "package" || !tables.has(type.id))) addUnknown(file, owner, call, "dynamic-model-access", `Which table session.${method} writes is not known`);
        } else if (isSession(holder) && /^(query|get)$/.test(method)) {
          addUnknown(file, owner, call, "dynamic-model-access", `Which table session.${method} reads is not known`);
        } else if (isSession(holder) && method === "commit" && !writesRows(call)) {
          addUnknown(file, owner, call, "dynamic-model-access", "commit saves changes made to loaded rows, and which tables they belong to is not followed");
        } else if (!holder && /^(add|delete|merge)$/.test(method) && args.positional.length === 1 && !isCollection(callee.firstChild as SyntaxNode)) {
          // `db` has no known type here, so this is only a hint.
          const type = typeOf(scope, args.positional[0]);
          if (type && type.kind !== "package" && tables.has(type.id)) {
            addEdge(owner, (tables.get(type.id) as ModelNode).id, "writes-model", "unknown", file, childOf(callee, "PropertyName") ?? callee, method);
            addUnknown(file, owner, call, "dynamic-model-access", `Possibly writes ${(tables.get(type.id) as ModelNode).name}: what ${names.slice(0, -1).join(".") || "this object"} is could not be settled`);
          }
        }
        // `session.query(User).delete()` and `.update(...)` change the rows they select.
        if (holder?.kind === "rows" && /^(delete|update)$/.test(method)) addEdge(owner, (tables.get(holder.id) as ModelNode).id, "writes-model", "proven", file, childOf(callee, "PropertyName") ?? callee, method);
      }
      if (hit?.kind === "package" && SESSION_PACKAGE.test(hit.pkg) && (hit.rest.at(-1) ?? hit.name) === "text") {
        addEdge(owner, "database:raw", "raw-sql", "proven", file, call, "text");
        addUnknown(file, owner, call, "raw-sql", "Tables touched by raw SQL are not analysed");
      }

      if (method && DATABASE_CALLS.test(method) && hit?.kind !== "package" && hit?.kind !== "unresolved" && !(hit?.kind === "symbol" && hit.rest.length < 2) && !sharedName(scope, names) && !typeOf(scope, callee.firstChild as SyntaxNode) && !isCollection(callee.firstChild as SyntaxNode)) {
        addUnknown(file, owner, call, "dynamic-model-access", `Possibly a database call: what ${names.length > 1 ? names.slice(0, -1).join(".") : "this object"} is could not be settled`);
      }

      // A last check, for code that looks like it reaches a database through something not identified.
      const handle = method ? [...(callee.name === "MemberExpression" ? word(file, callee.firstChild as SyntaxNode).match(/[A-Za-z_]\w*/g) ?? [] : [])].find((name) => DATABASE_HANDLE.test(name) || PYTHON_HANDLE.test(name)) : undefined;
      if (handle && hit?.kind !== "package" && hit?.kind !== "unresolved" && !typeOf(scope, callee.firstChild as SyntaxNode) && !isCollection(callee.firstChild as SyntaxNode)) {
        suspects.push({ file, owner, node: call, symbol: hit?.kind === "symbol" ? hit.id : null, detail: handle });
      }

      // Requests to other hosts.
      const client = hit?.kind === "package" ? { pkg: hit.pkg, name: hit.rest.at(-1) ?? hit.name ?? "" } : method ? typeOf(scope, callee.firstChild as SyntaxNode) : null;
      const verb = method ?? names.at(-1) ?? "";
      if (client && "pkg" in client && HTTP_CLIENTS.test(client.pkg) && /^(get|post|put|patch|delete|head|options|request|stream|urlopen|ws_connect)$/.test(verb)) {
        const url = /^(request|stream)$/.test(verb) ? (args.positional[1] ?? args.named.get("url")) : (args.positional[0] ?? args.named.get("url"));
        const text = url ? (constString(scope, url) ?? startOfFormat(url)) : null;
        const host = (text ? withoutLogin(text) : undefined)?.match(/^https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?([/?#]|$)/i)?.[1];
        if (host) addEdge(owner, `external:${host.toLowerCase()}`, "fetches-external", "proven", file, call);
        else addUnknown(file, owner, call, "dynamic-url", text ? text.split(/[?#]/)[0] : undefined);
      }

      const built = hit?.kind === "symbol" && hit.rest.length === 0 ? classOf(hit.id) : undefined;
      if (built && usedByMember(call)) linkConstructor(owner, built, file, callee);
      else readName(callee, "calls");
      if (list) visit(list);
    }

    /** True for `Reader(db).all()`, and for `reader = Reader(db)` when the code only ever writes `reader.something`. */
    function usedByMember(call: SyntaxNode): boolean {
      const parent = call.parent;
      if (parent?.name === "MemberExpression") return true;
      const target = parent?.name === "AssignStatement" ? readAssignment(parent).targets : [];
      return target.length === 1 && target[0]?.name === "VariableName" && onlyMembers(file, call, word(file, target[0]));
    }

    /** `seen = set()`, then `seen.add(user)`, has nothing to do with a database. */
    function isCollection(node: SyntaxNode): boolean {
      const hit = resolveNames(scope, dotted(node, file.text).names);
      const value = hit?.kind === "local" && hit.local.kind === "value" && hit.local.value ? hit.local.value : undefined;
      return value !== undefined && /^(set|list|dict|frozenset|defaultdict|deque)\(|^[[{]/.test(word(scope.file, value));
    }

    /** True when the same function also says what it writes, so a `commit` adds nothing to know. */
    function writesRows(call: SyntaxNode): boolean {
      let around: SyntaxNode | null = call;
      while (around && around.name !== "FunctionDefinition" && around.name !== "Script") around = around.parent;
      return around !== null && descendants(around, "CallExpression").some((other) => /(^|\.)(add|add_all|merge|delete|insert|update|bulk_save_objects)$/.test(word(file, other.firstChild as SyntaxNode).replace(/\s+/g, "")));
    }

    /** `f"https://api.example.com/{id}"` settles the host even though the rest is computed. */
    function startOfFormat(node: SyntaxNode): string | null {
      const value = unwrap(node);
      if (value.name !== "FormatString") return null;
      const first = childOf(value, "FormatReplacement");
      return file.text.slice(value.from, first?.from ?? value.to).replace(/^[rRfF]{1,2}("""|'''|"|')/, "");
    }

    for (const root of roots) visit(root, true);
  }

  /** Building an object runs `__init__`. Which other methods run shows where they are called. */
  function linkConstructor(owner: string, item: ClassNode, file: PythonFile, node: SyntaxNode) {
    const initialiser = methodOf(item.id, "__init__");
    if (initialiser) addEdge(owner, initialiser.id, "instantiates", "proven", file, node, item.name);
  }

  /** True when a local name is never handed on whole, so every use of it can be followed. */
  function onlyMembers(file: PythonFile, inside: SyntaxNode, name: string): boolean {
    let around: SyntaxNode | null = inside;
    while (around && around.name !== "FunctionDefinition") around = around.parent;
    if (!around) return false;
    return descendants(around, "VariableName").every((node) => {
      if (word(file, node) !== name || node.parent?.name === "MemberExpression") return true;
      const next = node.nextSibling;
      // The assignment or the parameter itself, and `name=` in a call.
      return next?.name === "AssignOp" || next?.name === "TypeDef" || node.parent?.name === "ParamList" || node.parent?.name === "FunctionDefinition";
    });
  }

  /** Links a function to what its parameters ask FastAPI for. */
  function readSignature(scope: Scope, owner: string, parameters: Parameter[], isHandler: boolean) {
    const { file } = scope;
    for (const parameter of parameters) {
      const provider = dependency(scope, parameter.value) ?? (parameter.type ? descendants(unwrap(parameter.type), "CallExpression").map((call) => dependency(scope, call)).find((found) => found !== null) : undefined) ?? null;
      const provided = provider ? resolveNames(scope, dotted(provider, file.text).names) : null;
      // `Depends(current_user)`, where `current_user` is built or received by the function around.
      if (provider && (provided?.kind === "local" || (provided === null && unwrap(provider).name !== "LambdaExpression"))) addUnknown(file, owner, provider, "injected-dependency", `What ${word(file, provider).slice(0, 40)} provides could not be settled`);
      const service = provided?.kind === "symbol" ? classOf(provided.id) : undefined;
      if (service && provider && onlyMembers(file, parameter.node, parameter.name)) linkConstructor(owner, service, file, provider);
      else if (parameter.value) walk(scope, owner, [parameter.value]);
      const type = parameter.type ? unwrap(parameter.type) : undefined;
      if (!type) continue;
      // `Annotated[Session, Depends(get_db)]`, in place or through an alias such as `SessionDep`.
      for (const call of descendants(type, "CallExpression")) walk(scope, owner, [call]);
      const held = typeOfAnnotation(scope, type);
      const names = dotted(type.name === "MemberExpression" && childOf(type, "Subscript") ? (type.firstChild as SyntaxNode) : type, file.text).names;
      const hit = resolveNames(fileScope(file), names);
      const alias = hit?.kind === "symbol" ? valueOf(hit.id)?.value : undefined;
      if (hit?.kind === "symbol" && alias && descendants(alias, "CallExpression").length > 0) addEdge(owner, hit.id, "references", "proven", file, type, names.at(-1));
      // `Depends()` with nothing inside asks for the annotated class itself.
      const asksForType = [parameter.value, ...descendants(type, "CallExpression")].some((node) => node && unwrap(node).name === "CallExpression" && /^(\w+\.)?Depends\(\s*\)$/.test(word(file, unwrap(node))));
      const wanted = held?.kind === "instance" && asksForType ? classOf(held.id) : undefined;
      if (wanted && onlyMembers(file, parameter.node, parameter.name)) linkConstructor(owner, wanted, file, type);
      else if (held?.kind === "instance" && asksForType) addEdge(owner, held.id, "instantiates", "proven", file, type, shortName(held.id));
      else if (held?.kind === "instance" && isHandler && isPydantic(held.id) && !tables.has(held.id)) addEdge(owner, held.id, "references", "proven", file, type, shortName(held.id));
    }
  }

  /** True for `SessionDep`, when it stands for `Annotated[Session, Depends(...)]`. */
  const aliasOf = (file: PythonFile, type: SyntaxNode | undefined): boolean => {
    const hit = type ? resolveNames(fileScope(file), dotted(unwrap(type), file.text).names) : null;
    const held = hit?.kind === "symbol" && hit.rest.length === 0 ? valueOf(hit.id)?.value : undefined;
    return held !== undefined && descendants(held, "CallExpression").some((call) => /(^|\.)(Depends|Security)$/.test(word(homeOf((hit as { id: string }).id), call.firstChild as SyntaxNode)));
  };

  /** A method with nothing of its own: `raise NotImplementedError`, or `...` below `@abstractmethod` or in a `Protocol`. */
  const isAbstract = (method: FunctionNode, owner: ClassNode): boolean => {
    const statements = children(method.body).filter((node) => node.name !== ":" && node.name !== "Comment" && !(node.name === "ExpressionStatement" && node.firstChild?.name === "String"));
    if (statements.length !== 1) return statements.length === 0;
    const text = word(method.file, statements[0] as SyntaxNode);
    return /^raise\s+NotImplementedError/.test(text) || (/^(\.\.\.|pass)$/.test(text) && (packageBases(owner.id).some((base) => base.name === "Protocol") || method.decorators.some((decorator) => /abstract/.test(decoratorNames(method.file, decorator).at(-1) ?? ""))));
  };

  findTables();
  const functions = everyFunction();
  const places = everyPlace(functions);
  findSharedValues(places);
  findLaterValues(places);
  sharedValuesKnown = true;
  functionTypes.clear();
  const calls = everyCall(places);
  if (tables.size > 0) findSessionParameters(calls);
  discoverRoutes(functions, calls);
  const routes = buildRoutes();
  const handlers = new Set(routes.flatMap((route) => route.handlers.flatMap((handler) => handler.entries)));

  for (const file of files.values()) {
    for (const [name, { value }] of file.values) {
      const made = value && unwrap(value);
      const list = made && made.name === "CallExpression" ? childOf(made, "ArgList") : undefined;
      if (made && list && children(list).length > 2 && typeOf(fileScope(file), made)?.kind === "instance") builtWith.set(`${file.path}#${name}`, addRegion(fileScope(file), `${name}.arguments`, [list]));
    }
  }
  for (const file of files.values()) {
    const scope = fileScope(file);
    const top = `${file.path}#${MODULE_SYMBOL}`;
    for (const fn of file.functions.values()) {
      for (const decorator of fn.decorators) walk(scope, fn.id, [decorator]);
      readSignature(functionScope(fn), fn.id, fn.parameters, handlers.has(fn.id));
      walk(functionScope(fn), fn.id, [fn.body]);
    }
    for (const item of file.classes.values()) {
      const initialiser = methodOf(item.id, "__init__");
      for (const method of item.methods.values()) {
        for (const decorator of method.decorators) walk(scope, method.id, [decorator]);
        readSignature(functionScope(method), method.id, method.parameters, handlers.has(method.id));
        walk(functionScope(method), method.id, [method.body]);
        // `@controller(router) class Users: session = Depends(get_session)` asks for it on every request.
        if (handlers.has(method.id)) {
          for (const parent of lineage(item.id)) {
            const shared = [...parent.fields].filter(([, field]) => dependency(fileScope(parent.file), field.value) !== null || (field.type && descendants(field.type, "CallExpression").length > 0) || aliasOf(parent.file, field.type));
            for (const [name, field] of shared) {
              readSignature(fileScope(parent.file), method.id, [{ name, node: field.node, ...(field.type ? { type: field.type } : {}), ...(field.value ? { value: field.value } : {}) }], true);
            }
          }
        }
        if (isAbstract(method, item)) addUnknown(file, method.id, method.node, "injected-dependency", `${item.name}.${method.name} is filled in by another class, and which one runs is decided at runtime`);
        const nameNode = childOf(method.node, "VariableName") as SyntaxNode;
        addEdge(item.id, method.id, "references", "proven", file, nameNode, method.name);
        // A method runs on an object that was built first.
        if (initialiser && method !== initialiser && !isStatic(method)) addEdge(method.id, initialiser.id, "references", "proven", initialiser.file, childOf(initialiser.node, "VariableName") as SyntaxNode, "__init__");
      }
      for (const field of item.fields.values()) if (field.value && !tables.has(item.id)) walk(scope, item.id, [field.value]);
      // A table is drawn as a table, so the classes it is built from add nothing.
      if (!tables.has(item.id)) walk(scope, item.id, item.bases);
      if (isPydantic(item.id) && !tables.has(item.id)) addEdge(item.id, "validation:pydantic", "uses-validation", "proven", file, childOf(item.node, "VariableName") as SyntaxNode, item.name);
    }
    for (const [name, held] of file.values) {
      const id = `${file.path}#${name}`;
      if (held.value) walk(scope, id, [held.value]);
      const given = builtWith.get(id);
      if (given) addEdge(id, given, "references", "proven", file, held.node, name);
    }
    const declarations = new Set(["FunctionDefinition", "ClassDefinition", "DecoratedStatement", "ImportStatement"]);
    const rest = (statements: SyntaxNode[]) => {
      for (const statement of statements) {
        if (declarations.has(statement.name)) continue;
        if (["IfStatement", "TryStatement", "WithStatement"].includes(statement.name)) {
          for (const part of children(statement)) if (part.name === "Body") rest(children(part));
            else walk(scope, top, [part]);
        } else if (statement.name !== "AssignStatement" || readAssignment(statement).targets.some((target) => target.name !== "VariableName")) {
          walk(scope, top, [statement]);
        }
      }
    };
    rest(children(file.top));
  }
  for (const { scope, owner, nodes, parameters } of regions) {
    if (parameters) readSignature(scope, owner, parameters, true);
    // Without parameters, the region is a few lines of a function, whose own names are then around it.
    walk(parameters ? scope : { file: scope.file, locals: new Map(), parent: scope }, owner, nodes);
  }

  // It only matters where no database was found.
  const direct = new Set<string>();
  const followed = new Map<string, string[]>();
  for (const edge of edges.values()) {
    if (edge.state !== "proven") continue;
    if (["reads-model", "writes-model", "raw-sql"].includes(edge.kind) || (edge.kind === "uses-service" && services.get(edge.to)?.category === "database")) direct.add(edge.from);
    else if (edge.kind !== "reads-env" && edge.to.includes("#")) (followed.get(edge.from) ?? followed.set(edge.from, []).get(edge.from))?.push(edge.to);
  }
  const reaches = (start: string) => {
    const seen = new Set([start]);
    const queue = [start];
    while (queue.length > 0) {
      const current = queue.pop() as string;
      if (direct.has(current)) return true;
      for (const next of followed.get(current) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    return false;
  };
  const checked = new Map<string, boolean>();
  for (const { file, owner, node, symbol, detail } of suspects) {
    const known = checked.get(owner) ?? reaches(owner);
    checked.set(owner, known);
    if (known || (symbol && classOf(symbol))) continue;
    addUnknown(file, owner, node, "dynamic-model-access", detail === "SQL text" ? "SQL text is handed to something the scan does not know" : `Possibly a database call: what ${detail} is could not be settled`);
  }

  if (unnamed > 0) limits.push(`${unnamed} Python route(s) with an address computed at runtime are not shown.`);
  if (unread > 0) limits.push(`${unread} router(s) given to include_router could not be read, for example because a library builds them. Their routes are not shown.`);
  if (unplaced > 0) limits.push(`${unplaced} Python function(s) look like routes but are not shown: what they are registered on could not be read.`);
  if (defaultsUsed.size > 0) limits.push(`Addresses that use ${[...defaultsUsed].sort().join(", ")} show the default value in the code. An environment variable can change it.`);
  const partial = routes.filter((route) => route.prefixUnknown).length;
  if (partial > 0) limits.push(`${partial} Python route(s) are shown without the start of their address, which the scan could not read.`);
  if (paths.length > 0) limits.push("In Python, rows loaded through a relationship (user.items) are not counted as a read of the other table.");
  return {
    code,
    files: paths,
    edges: [...edges.values()],
    unknowns,
    symbols: [...files.values()].flatMap((file) => [...file.symbols.values()]),
    routes,
    services: [...services.values()],
    models: [...tables.values()],
    importGraph,
    exportsByFile: new Map([...files.values()].map((file) => [file.path, [...file.symbols.values()].filter((symbol) => symbol.exported && symbol.name !== MODULE_SYMBOL).map((symbol) => symbol.name)])),
    startupFiles,
    backgroundEntries,
    usedTests,
    scriptFiles: new Set([...files.values()].filter((file) => children(file.top).some((node) => node.name === "IfStatement" && /^if\s*\(?\s*__name__\s*==/.test(word(file, node)))).map((file) => file.path)),
    packageFiles: new Set(paths.filter((path) => path.endsWith("__init__.py"))),
    limits,
  };
}

/** Methods of text, lists, dictionaries and logs. Calling one leads nowhere else. */
const PYTHON_PLAIN = new Set("get items keys values append extend pop update copy format join split strip lower upper startswith endswith replace encode decode isoformat strftime add remove discard sort index count debug info warning error exception log critical model_dump dict json".split(" "));
/** A query written out as text. */
const SQL_TEXT = /^\s*(select\s[\s\S]+\sfrom\s|insert\s+into\s|update\s+[\w"`.]+\s+set\s|delete\s+from\s|create\s+table\s)/i;
/** More names Python projects give a database, or the functions that write to it. */
const PYTHON_HANDLE = /^((async_)?session|crud|crud_\w+|\w+_crud|cur)$/;
const PART = new Set(["{", "}", "FormatConversion", "FormatSpec", "Comment"]);

/** The role of a Python file, from its name and folder. `isUsed` is for a file in a folder called `test` that the app imports. */
export function classifyPython(path: string, isUsed = false): "test" | "tooling" | "config" | "logic" {
  const name = path.split("/").pop() ?? path;
  if (/^(test_.*|.*_test|conftest)\.py$/.test(name) || (!isUsed && /(^|\/)(tests?|e2e)\//.test(path))) return "test";
  if (/(^|\/)(alembic|migrations?|revisions|seeds?|scripts?|tools?|bin)\//.test(path) || /^\.[\w-]+\//.test(path)) return "tooling";
  if (/^(setup|noxfile|tasks|fabfile)\.py$/.test(name)) return "config";
  return "logic";
}
