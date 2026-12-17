import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, posix, relative, resolve, sep } from "node:path";
import { readText, type LocalPackage } from "./files.js";
import { Node, Project, SyntaxKind, ts, type BindingElement, type ClassDeclaration, type ExportDeclaration, type Identifier, type ImportDeclaration, type SourceFile, type Symbol as MorphSymbol } from "ts-morph";
import type { Coverage, Edge, EdgeKind, EdgeState, ModelNode, RouteNode, ServiceNode, SymbolNode, UnknownNote, UnknownReason } from "../types.js";
import { serviceFor, validationFor, packageRoot } from "./packages.js";
import { Addresses } from "./addresses.js";
import { type AddressRule, buildPagesRoutes, buildRoutes, classifyFile, compareSpecificity, HTTP_METHODS, middlewareMatcher, routeMatcher, runsFor, samplePath } from "./next.js";
import { modelFromClass, ormOperation, type OrmFlavour } from "./orm.js";
import type { TableChoice, TableNames } from "./tables.js";
import { delegateName, isInside, operationKind } from "./prismaSchema.js";
import { discoverServerRoutes, nameRoutes } from "./server.js";
import { DATABASE_HANDLE, DATABASE_NAME, isRegistry, METRICS_PACKAGE, REGISTRY_NOTE, SHARED_STATE, testsUsedByApp, withoutLogin } from "./shared.js";
import { MODULE_SYMBOL } from "./trace.js";

const ASSET_SPECIFIER = /\.(css|scss|sass|less|json|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp4|webm|mp3|wav|pdf|txt|md|mdx)(\?.*)?$/i;
const PRISMA_PACKAGE = /^@prisma\/client(\/(edge|wasm))?$/;
const RAW_SQL = new Set(["$queryRaw", "$queryRawUnsafe", "$executeRaw", "$executeRawUnsafe"]);

/** What a request object has of its own, in Express, Nest, Next.js and the web standard. Anything else was put there by the project. */
const REQUEST_MEMBERS = new Set("accepts acceptsCharsets acceptsEncodings acceptsLanguages aborted ajax app arrayBuffer auth baseUrl blob body bodyUsed cache clone complete connection context cookies credentials csrfToken destination destroy duplex ext flash file files formData fresh geo get getHeader header headers headersDistinct host hostname httpVersion httpVersionMajor httpVersionMinor id integrity ip ips is isAuthenticated isUnauthenticated json keepalive log logger login logIn logout logOut method mode next nextUrl on once originalUrl page param params path pipe preview previewData protocol query range raw rawBody rawHeaders redirect referrer referrerPolicy res route secret secure session sessionID setTimeout signal signedCookies socket stale statusCode statusMessage subdomains t text trailers ua unpipe url xhr i18n".split(" "));
/** What the global object has of its own. Anything else was put there by the project. */
const GLOBAL_MEMBERS = new Set("AbortController Array Blob Boolean Buffer Date Error Event File FormData Headers Intl JSON Map Math Number Object Promise Proxy ReadableStream Reflect RegExp Request Response Set String Symbol TextDecoder TextEncoder URL URLSearchParams WeakMap WebSocket addEventListener atob btoa clearInterval clearTimeout console crypto document fetch gc history localStorage location matchMedia navigator performance process queueMicrotask requestAnimationFrame screen sessionStorage setImmediate setInterval setTimeout structuredClone window".split(" "));
/** Libraries whose `query` or `execute` is something else. */
const NOT_DATABASES = /^(react|next|@tanstack\/|@apollo\/|graphql|urql|swr|lodash|node:|child_process|fs|path|express|@nestjs\/(common|core|swagger|config)|class-|zod|axios)/;
/** A query written out as text. */
const SQL_TEXT = /^\s*(select\s[\s\S]+\sfrom\s|insert\s+into\s|update\s+[\w"`.]+\s+set\s|delete\s+from\s|create\s+table\s)/i;
/** Settings of a connection, in `{ db: { url: "..." } }`. */
const CONNECTION_FIELD = /^(db|database|databaseUrl|dbUrl|connectionString|connectionUrl|datasource|dataSource|mongoUrl|mongodbUri|redisUrl)$/;
/** The same for a response. */
const RESPONSE_MEMBERS = new Set("app append attachment body clearCookie cookie cookies contentType data download end finished flushHeaders format get getHeader getHeaders hasHeader header headers headersSent json jsonp links locals location log ok on once raw redirect removeHeader render req send sendFile sendStatus set setHeader socket status statusCode statusMessage statusText text type url vary write writeHead writable writableEnded".split(" "));
/** Methods of text, lists and dates, which say nothing about what holds them. */
const PLAIN_METHODS = new Set("toString toLowerCase toUpperCase trim split slice substring replace replaceAll includes startsWith endsWith indexOf match test map filter find some every forEach reduce join concat push pop shift unshift sort reverse keys values entries has toISOString getTime toFixed padStart charAt flat flatMap at".split(" "));
/** Calls on one loaded row that write it back, and the calls of a model that give such a row. */
const DOCUMENT_WRITES = new Set("save remove deleteOne updateOne replaceOne softRemove".split(" "));
const LOADS_ONE = new Set("findOne findById findOneBy findOneOrFail findOneByOrFail findOneAndUpdate findByIdAndUpdate create".split(" "));
/** Writing to a log, whatever the logger. */
const LOG_METHODS = new Set("log info warn error debug trace fatal".split(" "));
/** Method names that hardly anything but a database has. */
const DATABASE_CALLS = new Set("findOne findMany findFirst findUnique findById findByPk findAndCountAll insertOne insertMany updateOne updateMany replaceOne deleteOne deleteMany findOneAndUpdate findOneAndDelete findOneAndReplace countDocuments bulkWrite aggregate executeQuery executeSql query queryRow execute".split(" "));

/** `client` is the folder of a Prisma client that the project generates. */
export type ImportTarget = { type: "file"; file: string } | { type: "package"; pkg: string; client?: string } | { type: "asset" } | { type: "unresolved"; specifier: string };

/** Links that lead from one piece of code to another. */
const FOLLOWED: ReadonlySet<EdgeKind> = new Set(["calls", "renders", "references", "instantiates", "dynamic-import", "side-effect-import", "reexports"]);

/** What `require("./x")` gives: either the whole of `module.exports` or an object of exports. */
const COMMONJS = "module.exports";

interface ImportBinding {
  target: ImportTarget;
  /** Name in the target module: an export name, `default`, `*` for a namespace, or `module.exports`. */
  importedName: string;
  typeOnly: boolean;
}

type ExportEntry = { type: "local"; name: string } | { type: "reexport"; target: ImportTarget; name: string };

export interface ClassInfo {
  id: string;
  name: string;
  info: FileInfo;
  node: ClassDeclaration;
  /** Members with a body of their own, and the node that holds it. */
  members: Map<string, Node>;
  statics: Set<string>;
}

/** Code that belongs to a symbol other than the declaration it is written in, such as an inline route handler. */
interface Region {
  info: FileInfo;
  name: string;
  nodes: Node[];
}

export interface FileInfo {
  path: string;
  source: SourceFile;
  bindings: Map<ts.Node, ImportBinding>;
  topLevel: Map<ts.Node, string>;
  symbols: Map<string, SymbolNode>;
  exports: Map<string, ExportEntry>;
  starExports: ImportTarget[];
  classes: Map<string, ClassInfo>;
  /** Functions inside a top-level object, such as `{ list() {} }`, by object name. */
  objects: Map<string, Map<string, Node>>;
  /** The value of each top-level variable. */
  values: Map<string, Node>;
}

/** Start and end in the text of a file. */
export type CodeRange = [number, number];

export interface AnalysisResult {
  symbolForExport: (file: string, name: string) => string;
  /** Files that pass exports through, which symbol-level links skip over. */
  reexportingFiles: Set<string>;
  edges: Edge[];
  unknowns: UnknownNote[];
  symbols: SymbolNode[];
  routes: RouteNode[];
  services: ServiceNode[];
  /** Every internal import, type-only ones included. Used for reach and for cross-checking. */
  importGraph: Map<string, Set<string>>;
  exportsByFile: Map<string, string[]>;
  clientFiles: Set<string>;
  useClientFiles: Set<string>;
  unsupportedRouteFiles: string[];
  /** Tables and collections declared in code rather than in a Prisma schema. */
  models: ModelNode[];
  /** Files whose top-level code starts a server. It runs once, not on each request. */
  startupFiles: Set<string>;
  /** Symbols a framework calls without a request to an address, such as scheduled jobs. */
  backgroundEntries: string[];
  /** Files in a folder called `test` that the app itself uses. */
  usedTests: Set<string>;
  limits: string[];
  /** Where the code of each symbol is written in its file. */
  code: Map<string, CodeRange[]>;
}

/** `"imports": { "@/": "./" }` in `deno.json`. Packages named there keep their own name. */
function denoAliases(folder: string): Record<string, string[]> | null {
  const file = [join(folder, "deno.json"), join(folder, "deno.jsonc")].find((path) => existsSync(path));
  const imports = file ? ts.parseConfigFileTextToJson(file, readText(file)).config?.imports : undefined;
  if (!imports || typeof imports !== "object") return null;
  const found: Record<string, string[]> = {};
  for (const [name, target] of Object.entries(imports as Record<string, unknown>)) {
    if (typeof target !== "string" || !target.startsWith(".")) continue;
    // A name that ends with a slash stands for a whole folder.
    found[name.endsWith("/") ? `${name}*` : name] = [name.endsWith("/") ? join(folder, target, "*") : join(folder, target)];
  }
  return Object.keys(found).length > 0 ? found : null;
}

/** Aliases kept in `package.json`: `_moduleAliases` of the module-alias package, and Node's own `imports`. */
function packageAliases(folder: string): Record<string, string[]> | null {
  const file = join(folder, "package.json");
  if (!existsSync(file)) return null;
  try {
    const manifest = JSON.parse(readText(file)) as { _moduleAliases?: Record<string, unknown>; imports?: Record<string, unknown> };
    const found: Record<string, string[]> = {};
    const add = (name: string, target: string) => (found[name] = [join(folder, target)]);
    for (const [name, target] of Object.entries(manifest._moduleAliases ?? {})) {
      if (typeof target !== "string") continue;
      add(name, target);
      add(`${name}/*`, `${target}/*`);
    }
    for (const [name, target] of Object.entries(manifest.imports ?? {})) {
      const path = typeof target === "string" ? target : target && typeof target === "object" ? Object.values(target).find((item) => typeof item === "string" && item.startsWith(".")) : undefined;
      if (typeof path === "string" && path.startsWith(".")) add(name, path);
    }
    return Object.keys(found).length > 0 ? found : null;
  } catch {
    return null;
  }
}

function readProjectCompilerOptions(root: string, folder = root): ts.CompilerOptions {
  const base: ts.CompilerOptions = {
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.Preserve,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    // The checker only binds names inside each file. No dependency is ever
    // loaded, so scanning works before `npm install` and never touches node_modules.
    noResolve: true,
    noLib: true,
    types: [],
    skipLibCheck: true,
  };
  const declared = [denoAliases(folder), packageAliases(folder)].filter((item) => item !== null);
  const aliases = declared.length > 0 ? Object.assign({}, ...declared) as Record<string, string[]> : null;
  const own = (options: ts.CompilerOptions): ts.CompilerOptions => (aliases ? { ...options, baseUrl: options.baseUrl ?? folder, paths: { ...aliases, ...options.paths } } : options);
  const configPath = [join(folder, "tsconfig.json"), join(folder, "jsconfig.json"), join(folder, "tsconfig.base.json")].find((path) => existsSync(path));
  if (!configPath) return own(base);
  const parsed = ts.readConfigFile(configPath, ts.sys.readFile);
  if (parsed.error) return own(base);
  // Only path mapping is taken from the project: `include` globs and plugins are ignored.
  const content = ts.parseJsonConfigFileContent({ compilerOptions: parsed.config.compilerOptions ?? {}, extends: parsed.config.extends, files: [] }, ts.sys, folder, undefined, configPath);
  // Paths inherited from `tsconfig.base.json` start from that file's folder, not from this one.
  const inherited = content.options.pathsBasePath as string | undefined;
  return own({ ...base, configFolder: folder, paths: content.options.paths, baseUrl: content.options.baseUrl ?? (content.options.paths ? (inherited ?? folder) : undefined) });
}

function matchesPathAlias(specifier: string, options: ts.CompilerOptions): boolean {
  return Object.keys(options.paths ?? {}).some((pattern) => {
    // `"*"` matches every package too, so it only helps when a file is really there.
    if (pattern === "*") return false;
    const star = pattern.indexOf("*");
    return star === -1 ? pattern === specifier : specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1));
  });
}

export interface ProjectContext {
  appDir: string | null;
  pagesDir: string | null;
  /** Routes served by code in another language, which requests in this code may reach. */
  otherRoutes: RouteNode[];
  /** Folders Prisma generates its client into, relative to the root. */
  generatedClients: string[];
  /** Dependencies whose code is in the same monorepo, outside the scanned folder. */
  workspacePackages: Set<string>;
  /** Every package a `package.json` of the project names. */
  dependencies: Set<string>;
  /** Packages of the same monorepo inside the scanned folder, with what each gives for a subpath. */
  localPackages: Map<string, LocalPackage>;
  tables: TableNames;
  tableChoice: TableChoice;
}

/** Where an internal specifier points before checking that anything exists there. */
function candidatePaths(specifier: string, fromFile: string, root: string, options: ts.CompilerOptions): string[] {
  const toRelative = (path: string) => relative(root, path).split(sep).join("/");
  if (specifier.startsWith(".")) return [toRelative(resolve(root, dirname(fromFile), specifier))];
  // `import { getTeam } from "models/team"`, from the folder `baseUrl` names.
  const fromBase = [options.baseUrl ?? root, ...(options.configFolder ? [options.configFolder as string] : [])].map((base) => toRelative(resolve(base, specifier)));
  return Object.entries(options.paths ?? {}).flatMap(([pattern, targets]) => {
    const star = pattern.indexOf("*");
    if (star === -1) return pattern === specifier ? targets.map((target) => toRelative(resolve(options.baseUrl ?? root, target))) : [];
    const suffix = pattern.slice(star + 1);
    if (!specifier.startsWith(pattern.slice(0, star)) || !specifier.endsWith(suffix)) return [];
    const matched = specifier.slice(star, specifier.length - suffix.length);
    return targets.map((target) => toRelative(resolve(options.baseUrl ?? root, target.replace("*", () => matched))));
  }).concat(fromBase);
}

/** The source file behind `@acme/db` or `@acme/db/client`, when the package is part of the project. */
function localPackageFile(found: LocalPackage, subpath: string, scanned: Set<string>): string | null {
  const inside = (path: string) => posix.join(found.folder, path);
  const targets = found.targets(subpath ? `.${subpath}` : ".");
  // A package often points at what it builds, such as `dist/index.js`. The source sits beside it.
  const sources = targets.flatMap((target) => [target, target.replace(/^(\.\/)?(dist|build|lib|out)\//, "src/"), target.replace(/^(\.\/)?(dist|build|lib|out)\//, "")]);
  const bases = [...sources, ...(subpath ? [`.${subpath}`, `src${subpath}`] : ["src/index", "index", "src/main"])];
  for (const base of bases) {
    const path = inside(base);
    const stem = path.replace(/\.d\.[cm]?ts$|\.[cm]?[jt]sx?$/, "");
    const hit = [path, ...["ts", "tsx", "mts", "js", "jsx", "mjs", "cjs"].flatMap((extension) => [`${stem}.${extension}`, `${stem}/index.${extension}`])].find((candidate) => scanned.has(candidate));
    if (hit) return hit;
  }
  return null;
}

function createResolver(root: string, rootOptions: ts.CompilerOptions, scanned: Set<string>, context: ProjectContext) {
  // A repository can hold a front end and a back end, each with its own aliases such as `@/lib`.
  const byFolder = new Map<string, ts.CompilerOptions>([[".", rootOptions]]);
  const optionsFor = (folder: string): ts.CompilerOptions => {
    const known = byFolder.get(folder);
    if (known) return known;
    const own = readProjectCompilerOptions(root, join(root, folder));
    const options = own.paths || own.baseUrl ? own : optionsFor(dirname(folder));
    byFolder.set(folder, options);
    return options;
  };
  const inside = (path: string) => !relative(root, path).startsWith("..");
  const host: ts.ModuleResolutionHost = {
    fileExists: (path) => inside(path) && existsSync(path) && statSync(path).isFile(),
    readFile: (path) => (inside(path) ? readFileSync(path, "utf8") : undefined),
    directoryExists: (path) => inside(path) && existsSync(path) && statSync(path).isDirectory(),
  };
  const cache = new Map<string, ImportTarget>();
  /** The folder of the generated client that an import names. */
  const generatedIn = (specifier: string, fromFile: string, options: ts.CompilerOptions) => {
    if (context.generatedClients.length === 0 || context.dependencies.has(specifier.split("/")[0] as string)) return undefined;
    const paths = candidatePaths(specifier, fromFile, root, options);
    return context.generatedClients.find((folder) => paths.some((path) => isInside(path, [folder])));
  };
  const sourceAt = (paths: string[]) =>
    paths.flatMap((path) => [path, ...["ts", "tsx", "mts", "js", "jsx", "mjs", "cjs"].flatMap((extension) => [`${path}.${extension}`, `${path}/index.${extension}`])]).find((path) => scanned.has(path)) ?? null;
  return (written: string, fromFile: string): ImportTarget => {
    // Deno writes `npm:express@^4/lib/router`.
    const specifier = written.replace(/^(?:npm|jsr):\/?((?:@[^/]+\/)?[^/@]+)(?:@[^/]+)?/, "$1");
    const key = `${dirname(fromFile)}\0${specifier}`;
    const cached = cache.get(key);
    if (cached) return cached;
    const options = optionsFor(dirname(fromFile));
    let result: ImportTarget;
    const fromFolder = /^[\w@]/.test(specifier) && !matchesPathAlias(specifier, options) ? sourceAt(candidatePaths(specifier, fromFile, root, options)) : null;
    // No package can be called `@/lib`, `~/lib`, `#lib` or `$lib`. An alias declared where the scan does not look stays unresolved.
    const client = generatedIn(specifier, fromFile, options);
    const internal = /^([./~#$]|@\/)/.test(specifier) || matchesPathAlias(specifier, options) || client !== undefined;
    const packageName = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    if (fromFolder && !context.dependencies.has(packageName)) {
      result = { type: "file", file: fromFolder };
    } else if (client !== undefined) {
      // Generated code is usually ignored by Git, so recognise it by where the schema says it goes.
      result = { type: "package", pkg: "@prisma/client", client };
    } else if (!internal && context.localPackages.has(packageName)) {
      const file = localPackageFile(context.localPackages.get(packageName) as LocalPackage, specifier.slice(packageName.length), scanned);
      result = file ? { type: "file", file } : ASSET_SPECIFIER.test(specifier) ? { type: "asset" } : { type: "unresolved", specifier };
    } else if (!internal && context.workspacePackages.has(packageName)) {
      result = { type: "unresolved", specifier };
    } else if (ASSET_SPECIFIER.test(specifier) && !/\.(js|ts)x?$/.test(specifier)) {
      result = { type: "asset" };
    } else if (!internal) {
      result = { type: "package", pkg: specifier };
    } else {
      const resolved = ts.resolveModuleName(specifier, join(root, fromFile), options, host).resolvedModule;
      const rel = resolved ? relative(root, resolved.resolvedFileName).split(sep).join("/") : null;
      if (rel && scanned.has(rel)) {
        result = { type: "file", file: rel };
      } else if (rel && /\.d\.[cm]?ts$/.test(rel)) {
        // TypeScript prefers `x.d.ts`, but the code that actually runs is its `x.js` neighbour.
        const stem = rel.replace(/\.d\.[cm]?ts$/, "");
        const implementation = [".js", ".jsx", ".mjs", ".cjs"].map((extension) => `${stem}${extension}`).find((candidate) => scanned.has(candidate));
        result = implementation ? { type: "file", file: implementation } : { type: "asset" };
      } else {
        result = { type: "unresolved", specifier };
      }
    }
    cache.set(key, result);
    return result;
  };
}

function isTypePosition(node: Identifier): boolean {
  const parent = node.getParent();
  if (!parent) return false;
  if (Node.isTypeNode(parent) || Node.isQualifiedName(parent)) return true;
  if (Node.isTypeParameterDeclaration(parent)) return true;
  return false;
}

function symbolOf(node: Identifier): MorphSymbol | undefined {
  const parent = node.getParent();
  if (parent && Node.isShorthandPropertyAssignment(parent)) return parent.getValueSymbol();
  // The `b` of `a.b` names no variable, and asking for it would make TypeScript work out the type of `a`.
  if (parent && ((Node.isPropertyAccessExpression(parent) && parent.getNameNode() === node) || (Node.isPropertyAssignment(parent) && parent.getNameNode() === node) || (Node.isJsxAttribute(parent) && parent.getNameNode() === node))) return undefined;
  return node.getSymbol();
}

/** `(db as any)` and `db!` are still `db`. */
/** The module an import or an export names. Null when the statement is broken, as in a code template. */
function specifierOf(statement: ImportDeclaration | ExportDeclaration): string | null {
  const literal = statement.compilerNode.moduleSpecifier;
  return literal && ts.isStringLiteral(literal) ? literal.text : null;
}

/** Every name in `{ a, handlers: { GET, POST } }`, however deep. */
function namesIn(pattern: Node): BindingElement[] {
  if (!Node.isObjectBindingPattern(pattern) && !Node.isArrayBindingPattern(pattern)) return [];
  return pattern.getElements().flatMap((element) => {
    if (!Node.isBindingElement(element)) return [];
    const inner = element.getNameNode();
    return Node.isIdentifier(inner) ? [element] : namesIn(inner);
  });
}

function unwrapExpression(node: Node): Node {
  let current = node;
  while (Node.isParenthesizedExpression(current) || Node.isAsExpression(current) || Node.isNonNullExpression(current) || Node.isSatisfiesExpression(current)) current = current.getExpression();
  return current;
}

function classifyUsage(id: Identifier): EdgeKind | null {
  const parent = id.getParentOrThrow();
  if (Node.isJsxClosingElement(parent)) return null;
  if ((Node.isJsxOpeningElement(parent) || Node.isJsxSelfClosingElement(parent)) && parent.getTagNameNode() === id) return "renders";
  if (Node.isCallExpression(parent) && parent.getExpression() === id) return "calls";
  if (Node.isNewExpression(parent) && parent.getExpression() === id) return "instantiates";
  if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === id) {
    const grand = parent.getParent();
    if (grand && Node.isCallExpression(grand) && grand.getExpression() === parent) return "calls";
    if (grand && (Node.isJsxOpeningElement(grand) || Node.isJsxSelfClosingElement(grand))) return "renders";
  }
  return "references";
}

/** How the code uses `object.member`. */
function classifyMember(node: Node): EdgeKind | null {
  const parent = node.getParent();
  if (!parent) return null;
  if (Node.isCallExpression(parent) && parent.getExpression() === node) return "calls";
  if (Node.isNewExpression(parent) && parent.getExpression() === node) return "instantiates";
  if ((Node.isJsxOpeningElement(parent) || Node.isJsxSelfClosingElement(parent)) && parent.getTagNameNode() === node) return "renders";
  return "references";
}

/** Static text of a URL-like argument. `*` marks anything computed at runtime. */
function staticPattern(node: Node): { text: string; literal: boolean } | null {
  if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) return { text: node.getLiteralText(), literal: true };
  if (Node.isTemplateExpression(node)) {
    let text = node.getHead().getLiteralText();
    for (const span of node.getTemplateSpans()) text += `*${span.getLiteral().getLiteralText()}`;
    return { text, literal: false };
  }
  return null;
}

/** HTTP method from a request's options, or undefined when the code does not settle it. */
function methodFromOptions(options: Node | undefined): string | undefined {
  if (!options) return "GET";
  if (!Node.isObjectLiteralExpression(options)) return undefined;
  let method: string | undefined = "GET";
  for (const property of options.getProperties()) {
    if (Node.isSpreadAssignment(property)) method = undefined;
    else if (property.getName() === "method") {
      const value = Node.isPropertyAssignment(property) ? property.getInitializer() : undefined;
      const text = value ? staticPattern(unwrapExpression(value)) : null;
      method = text?.literal ? text.text.toUpperCase() : undefined;
    }
  }
  return method;
}

/** Keeps only scheme, host and path. Query strings can hold tokens and never leave the scanner. */
function sanitiseUrlPattern(text: string): string {
  return withoutLogin(text).split(/[?#]/)[0] ?? "";
}

function externalHost(text: string): string | null {
  const match = withoutLogin(text).match(/^https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?([/?#]|$)/i);
  return match?.[1]?.toLowerCase() ?? null;
}

export function analyzeProject(root: string, codeFiles: string[], models: ModelNode[], context: ProjectContext): AnalysisResult {
  const absoluteRoot = resolve(root);
  const compilerOptions = readProjectCompilerOptions(absoluteRoot);
  const project = new Project({ compilerOptions, skipAddingFilesFromTsConfig: true, skipFileDependencyResolution: true });
  const scanned = new Set(codeFiles);
  const resolveSpecifier = createResolver(absoluteRoot, compilerOptions, scanned, context);
  const infos = new Map<string, FileInfo>();
  const importGraph = new Map<string, Set<string>>();
  const useClientFiles = new Set<string>();
  const regions: Region[] = [];
  /** Nodes that belong to a region, which the enclosing declaration skips. */
  const claimed = new Set<ts.Node>();
  /** Loads inside a function whose result has a name, so that each use of it is followed. */
  const boundLoads = new Set<ts.Node>();

  // Phase A: declarations, imports and exports of every file.
  // Every file is added before any is read: adding one makes TypeScript rebuild its whole program.
  const sources = codeFiles.map((path) => ({ path, source: project.addSourceFileAtPath(join(absoluteRoot, path)) }));
  for (const { path, source } of sources) {
    const info: FileInfo = { path, source, bindings: new Map(), topLevel: new Map(), symbols: new Map(), exports: new Map(), starExports: [], classes: new Map(), objects: new Map(), values: new Map() };
    infos.set(path, info);
    importGraph.set(path, new Set());
    collectFile(info);
    const firstStatement = source.getStatements()[0];
    if (firstStatement && Node.isExpressionStatement(firstStatement)) {
      const expression = firstStatement.getExpression();
      if (Node.isStringLiteral(expression) && expression.getLiteralText() === "use client") useClientFiles.add(path);
    }
  }

  function addSymbol(info: FileInfo, name: string, line: number, exported: boolean) {
    const existing = info.symbols.get(name);
    if (existing) {
      existing.exported = existing.exported || exported;
      return;
    }
    info.symbols.set(name, { id: `${info.path}#${name}`, file: info.path, name, line, exported });
  }

  /** The module a `require("...")` call names, or null. */
  function requiredModule(info: FileInfo, node: Node | undefined): ImportTarget | null {
    if (!node || !Node.isCallExpression(node)) return null;
    const callee = node.getExpression();
    const argument = node.getArguments()[0];
    if (!Node.isIdentifier(callee) || callee.getText() !== "require" || !argument || !Node.isStringLiteral(argument)) return null;
    if (callee.getSymbol()?.getDeclarations()?.length) return null;
    return resolveSpecifier(argument.getLiteralText(), info.path);
  }

  function isFunctionNode(node: Node | undefined): node is Node {
    return node !== undefined && (Node.isArrowFunction(node) || Node.isFunctionExpression(node));
  }

  /** Any function, including `function () {}` written as a value, which ts-morph leaves out of its own test. */
  const isAnyFunction = (node: Node) => Node.isFunctionLikeDeclaration(node) || Node.isFunctionExpression(node);

  function addRegion(info: FileInfo, name: string, nodes: Node[], line: number) {
    addSymbol(info, name, line, false);
    regions.push({ info, name, nodes });
    for (const node of nodes) claimed.add(node.compilerNode);
  }

  /** Gives each function of an object its own symbol, so calling one does not reach the others. */
  function collectObject(info: FileInfo, name: string, value: Node) {
    if (!Node.isObjectLiteralExpression(value)) return;
    const members = new Map<string, Node>();
    for (const property of value.getProperties()) {
      const body = Node.isMethodDeclaration(property) ? property : Node.isPropertyAssignment(property) && isFunctionNode(property.getInitializer()) ? property.getInitializer() : undefined;
      if (body && (Node.isMethodDeclaration(property) || Node.isPropertyAssignment(property)) && !Node.isComputedPropertyName(property.getNameNode())) members.set(property.getName(), body);
    }
    if (members.size === 0) return;
    // Beside functions, `Settings.labels` is kept apart too. Reading it says nothing about the functions.
    for (const property of value.getProperties()) {
      if (Node.isShorthandPropertyAssignment(property)) members.set(property.getName(), property.getNameNode());
      else if (Node.isPropertyAssignment(property) && !Node.isComputedPropertyName(property.getNameNode()) && !members.has(property.getName())) {
        const initializer = property.getInitializer();
        if (initializer) members.set(property.getName(), initializer);
      }
    }
    info.objects.set(name, members);
    for (const [member, node] of members) addRegion(info, `${name}.${member}`, [node], node.getStartLineNumber());
  }

  /** Gives each method its own symbol. Code that runs on construction goes to `Class.constructor`. */
  function collectClass(info: FileInfo, name: string, node: ClassDeclaration) {
    const found: ClassInfo = { id: `${info.path}#${name}`, name, info, node, members: new Map(), statics: new Set() };
    info.classes.set(name, found);
    const setup: Node[] = [];
    for (const member of node.getMembers()) {
      if (Node.isConstructorDeclaration(member)) {
        const body = member.getBody();
        if (body) setup.push(body);
      } else if (Node.isMethodDeclaration(member) || Node.isGetAccessorDeclaration(member) || Node.isSetAccessorDeclaration(member)) {
        if (!member.getBody()) continue;
        const memberName = member.getName();
        if (member.isStatic()) found.statics.add(memberName);
        if (found.members.has(memberName)) regions.push({ info, name: `${name}.${memberName}`, nodes: [member] });
        else addRegion(info, `${name}.${memberName}`, [member], member.getNameNode().getStartLineNumber());
        claimed.add(member.compilerNode);
        found.members.set(memberName, member);
      } else if (Node.isPropertyDeclaration(member)) {
        const initializer = member.getInitializer();
        if (!initializer) continue;
        // `getUsers = asyncHandler(async (req, res) => ...)` is a method too.
        const isWrapped = Node.isCallExpression(initializer) && initializer.getArguments().some((argument) => isFunctionNode(unwrapExpression(argument)));
        if (isFunctionNode(initializer) || isWrapped) {
          if (member.isStatic()) found.statics.add(member.getName());
          found.members.set(member.getName(), initializer);
          addRegion(info, `${name}.${member.getName()}`, [initializer], member.getNameNode().getStartLineNumber());
        } else {
          setup.push(initializer);
        }
      }
    }
    if (setup.length > 0) addRegion(info, `${name}.constructor`, setup, node.getConstructors()[0]?.getStartLineNumber() ?? (setup[0] as Node).getStartLineNumber());
  }

  /** The module behind `...users` in `module.exports = { ...users }`, when `users` comes from `require`. */
  function spreadModule(info: FileInfo, node: Node): ImportTarget | null {
    const required = requiredModule(info, node);
    if (required) return required;
    const declaration = Node.isIdentifier(node) ? symbolOf(node)?.getDeclarations()?.[0] : undefined;
    const binding = declaration ? info.bindings.get(declaration.compilerNode) : undefined;
    return binding && (binding.importedName === COMMONJS || binding.importedName === "*") ? binding.target : null;
  }

  /** `module.exports = ...`, `exports.name = ...` and `module.exports.name = ...`. */
  function collectCommonJsExport(info: FileInfo, statement: Node): boolean {
    if (!Node.isExpressionStatement(statement)) return false;
    const assignment = statement.getExpression();
    if (!Node.isBinaryExpression(assignment) || assignment.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) return false;
    const left = assignment.getLeft();
    const value = assignment.getRight();
    if (!Node.isPropertyAccessExpression(left)) return false;
    const target = left.getText();
    const declare = (name: string) => {
      const required = requiredModule(info, value);
      if (required) {
        noteImport(info.path, required);
        info.exports.set(name, { type: "reexport", target: required, name: COMMONJS });
        claimed.add(statement.compilerNode);
      } else if (Node.isIdentifier(value)) {
        // Exporting a name does not run it.
        info.exports.set(name, { type: "local", name: value.getText() });
        claimed.add(statement.compilerNode);
      } else {
        info.exports.set(name, { type: "local", name });
        info.values.set(name, value);
        collectObject(info, name, value);
        addRegion(info, name, [value], statement.getStartLineNumber());
      }
    };
    if (target === "module.exports") {
      if (Node.isObjectLiteralExpression(value) && value.getProperties().every((property) => Node.isShorthandPropertyAssignment(property) || Node.isPropertyAssignment(property) || Node.isMethodDeclaration(property) || (Node.isSpreadAssignment(property) && spreadModule(info, property.getExpression()) !== null))) {
        for (const property of value.getProperties()) {
          if (Node.isSpreadAssignment(property)) {
            const spread = spreadModule(info, property.getExpression());
            if (spread) info.starExports.push(spread);
            continue;
          }
          if (Node.isShorthandPropertyAssignment(property)) {
            info.exports.set(property.getName(), { type: "local", name: property.getName() });
          } else if (Node.isMethodDeclaration(property)) {
            info.exports.set(property.getName(), { type: "local", name: property.getName() });
            addRegion(info, property.getName(), [property], property.getStartLineNumber());
          } else if (Node.isPropertyAssignment(property)) {
            const name = property.getName();
            const initializer = property.getInitializerOrThrow();
            const required = requiredModule(info, initializer);
            if (required) {
              noteImport(info.path, required);
              info.exports.set(name, { type: "reexport", target: required, name: COMMONJS });
            } else if (Node.isIdentifier(initializer)) {
              info.exports.set(name, { type: "local", name: initializer.getText() });
            } else {
              info.exports.set(name, { type: "local", name });
              info.values.set(name, initializer);
              addRegion(info, name, [initializer], property.getStartLineNumber());
            }
          }
        }
        claimed.add(statement.compilerNode);
      } else {
        declare("default");
      }
      return true;
    }
    const named = target.match(/^(?:module\.)?exports\.(\w+)$/)?.[1];
    if (!named) return false;
    declare(named);
    return true;
  }

  function noteImport(from: string, target: ImportTarget) {
    if (target.type === "file") importGraph.get(from)?.add(target.file);
  }

  /** `const routes = require("./routes")` and `const { list } = await import("./users")` inside a function. */
  function collectInnerImports(info: FileInfo) {
    if (!/\b(require|import)\s*\(/.test(info.source.getFullText())) return;
    for (const declaration of info.source.getDescendantsOfKind(SyntaxKind.VariableDeclaration)) {
      if (info.bindings.has(declaration.compilerNode) || declaration.getVariableStatement()?.getParent() === info.source) continue;
      let value = declaration.getInitializer();
      if (value && Node.isAwaitExpression(value)) value = value.getExpression();
      const member = value && Node.isPropertyAccessExpression(value) ? value : null;
      const call = member ? member.getExpression() : value;
      const argument = call && Node.isCallExpression(call) ? call.getArguments()[0] : undefined;
      const isImport = call && Node.isCallExpression(call) && call.getExpression().getKind() === SyntaxKind.ImportKeyword && argument && Node.isStringLiteral(argument);
      const target = isImport ? resolveSpecifier(argument.getLiteralText(), info.path) : requiredModule(info, call);
      if (!target) continue;
      noteImport(info.path, target);
      const nameNode = declaration.getNameNode();
      if (Node.isIdentifier(nameNode)) info.bindings.set(declaration.compilerNode, { target, importedName: member ? member.getName() : isImport ? "*" : COMMONJS, typeOnly: false });
      else for (const element of namesIn(nameNode)) info.bindings.set(element.compilerNode, { target, importedName: element.getPropertyNameNode()?.getText() ?? element.getName(), typeOnly: false });
      // Each use is linked where it is written, so loading the file does not count as using all of it.
      if (target.type === "file" && call && !(isImport && Node.isIdentifier(nameNode))) boundLoads.add(call.compilerNode);
    }
  }

  function collectFile(info: FileInfo) {
    const { source, path } = info;
    addSymbol(info, MODULE_SYMBOL, 1, false);
    collectInnerImports(info);
    for (const statement of source.getStatements()) {
      if (Node.isImportDeclaration(statement)) {
        const specifier = specifierOf(statement);
        if (specifier === null) continue;
        const target = resolveSpecifier(specifier, path);
        noteImport(path, target);
        const declarationTypeOnly = statement.isTypeOnly();
        const defaultImport = statement.getDefaultImport();
        if (defaultImport) info.bindings.set(statement.getImportClauseOrThrow().compilerNode, { target, importedName: "default", typeOnly: declarationTypeOnly });
        const namespace = statement.getNamespaceImport();
        if (namespace) info.bindings.set(namespace.getParentOrThrow().compilerNode, { target, importedName: "*", typeOnly: declarationTypeOnly });
        for (const named of statement.getNamedImports()) {
          info.bindings.set(named.compilerNode, { target, importedName: named.getName(), typeOnly: declarationTypeOnly || named.isTypeOnly() });
        }
      } else if (Node.isExportDeclaration(statement)) {
        const specifier = specifierOf(statement);
        const target = specifier ? resolveSpecifier(specifier, path) : null;
        if (target) noteImport(path, target);
        if (statement.isTypeOnly()) continue;
        const named = statement.getNamedExports();
        if (target && statement.isNamespaceExport() && named.length === 0) {
          const alias = statement.getNamespaceExport()?.getName();
          if (alias) info.exports.set(alias, { type: "reexport", target, name: "*" });
          else info.starExports.push(target);
        }
        for (const specifierNode of named) {
          if (specifierNode.isTypeOnly()) continue;
          const name = specifierNode.getName();
          const exportedAs = specifierNode.getAliasNode()?.getText() ?? name;
          info.exports.set(exportedAs, target ? { type: "reexport", target, name } : { type: "local", name });
        }
      } else if (Node.isFunctionDeclaration(statement) || Node.isClassDeclaration(statement)) {
        const isDefault = statement.isDefaultExport();
        const name = statement.getName() ?? "default";
        info.topLevel.set(statement.compilerNode, name);
        addSymbol(info, name, statement.getStartLineNumber(), statement.isExported());
        if (Node.isClassDeclaration(statement)) collectClass(info, name, statement);
        if (statement.isExported()) info.exports.set(isDefault ? "default" : name, { type: "local", name });
      } else if (Node.isVariableStatement(statement)) {
        for (const declaration of statement.getDeclarations()) {
          const nameNode = declaration.getNameNode();
          const initializer = declaration.getInitializer();
          // `const x = require("./x")` is an import. `require("./x").name` imports one export.
          const member = initializer && Node.isPropertyAccessExpression(initializer) ? initializer : null;
          const required = requiredModule(info, member ? member.getExpression() : initializer);
          if (required && !statement.isExported()) {
            noteImport(path, required);
            if (Node.isIdentifier(nameNode)) info.bindings.set(declaration.compilerNode, { target: required, importedName: member ? member.getName() : COMMONJS, typeOnly: false });
            else for (const element of namesIn(nameNode)) info.bindings.set(element.compilerNode, { target: required, importedName: element.getPropertyNameNode()?.getText() ?? element.getName(), typeOnly: false });
            claimed.add(declaration.compilerNode);
            continue;
          }
          if (Node.isIdentifier(nameNode)) {
            const name = nameNode.getText();
            if (initializer) {
              info.values.set(name, initializer);
              collectObject(info, name, initializer);
            }
            info.topLevel.set(declaration.compilerNode, name);
            addSymbol(info, name, declaration.getStartLineNumber(), statement.isExported());
            if (statement.isExported()) info.exports.set(name, { type: "local", name });
          } else {
            // `const { a, b } = x`: each name resolves to its binding element.
            for (const element of namesIn(nameNode)) {
              const elementName = element.getName();
              info.topLevel.set(element.compilerNode, elementName);
              addSymbol(info, elementName, element.getStartLineNumber(), statement.isExported());
              if (statement.isExported()) info.exports.set(elementName, { type: "local", name: elementName });
            }
          }
        }
      } else if (Node.isEnumDeclaration(statement)) {
        const name = statement.getName();
        info.topLevel.set(statement.compilerNode, name);
        addSymbol(info, name, statement.getStartLineNumber(), statement.isExported());
        if (statement.isExported()) info.exports.set(name, { type: "local", name });
      } else if (Node.isExportAssignment(statement)) {
        const expression = statement.getExpression();
        if (Node.isIdentifier(expression)) {
          info.exports.set("default", { type: "local", name: expression.getText() });
        } else {
          info.topLevel.set(statement.compilerNode, "default");
          addSymbol(info, "default", statement.getStartLineNumber(), true);
          info.exports.set("default", { type: "local", name: "default" });
          info.values.set("default", expression);
          collectObject(info, "default", expression);
        }
      } else if (Node.isImportEqualsDeclaration(statement)) {
        const specifier = statement.getExternalModuleReferenceSourceFile() ? undefined : statement.getModuleReference();
        const literal = specifier?.getDescendantsOfKind(SyntaxKind.StringLiteral)[0];
        if (literal) {
          const target = resolveSpecifier(literal.getLiteralText(), path);
          noteImport(path, target);
          info.bindings.set(statement.compilerNode, { target, importedName: COMMONJS, typeOnly: false });
        }
      } else {
        collectCommonJsExport(info, statement);
      }
    }
    // Keep the `exported` flag true for `export { a }` of a local declaration.
    for (const [, entry] of info.exports) {
      if (entry.type === "local") {
        const symbol = info.symbols.get(entry.name);
        if (symbol) symbol.exported = true;
      }
    }
  }

  /** Methods a `pages/api` handler names when it looks at `req.method`. */
  function checkedMethods(info: FileInfo | undefined): string[] {
    const found = new Set<string>();
    const isMethod = (node: Node) => Node.isPropertyAccessExpression(node) && node.getName() === "method" && Node.isIdentifier(node.getExpression());
    const add = (node: Node) => {
      const text = staticPattern(node);
      if (text?.literal && HTTP_METHODS.has(text.text.toUpperCase())) found.add(text.text.toUpperCase());
    };
    for (const comparison of info?.source.getDescendantsOfKind(SyntaxKind.BinaryExpression) ?? []) {
      if (!/^[!=]==?$/.test(comparison.getOperatorToken().getText())) continue;
      if (isMethod(comparison.getLeft())) add(comparison.getRight());
      else if (isMethod(comparison.getRight())) add(comparison.getLeft());
    }
    for (const choice of info?.source.getDescendantsOfKind(SyntaxKind.SwitchStatement) ?? []) {
      if (!isMethod(choice.getExpression())) continue;
      for (const clause of choice.getClauses()) if (Node.isCaseClause(clause)) add(clause.getExpression());
    }
    return [...found];
  }

  /** Follows barrels and aliases to the file that really declares an export. */
  function resolveExport(file: string, name: string, seen = new Set<string>()): string | null {
    const key = `${file}#${name}`;
    if (seen.has(key)) return null;
    seen.add(key);
    const info = infos.get(file);
    if (!info) return null;
    if (name === COMMONJS) return resolveExport(file, "default", seen);
    const entry = info.exports.get(name);
    if (entry?.type === "reexport") {
      if (entry.target.type !== "file") return null;
      return entry.name === "*" ? `${entry.target.file}#${MODULE_SYMBOL}` : resolveExport(entry.target.file, entry.name, seen);
    }
    if (entry?.type === "local") {
      if (info.symbols.has(entry.name)) return `${file}#${entry.name}`;
      // `import { a } from "./x"; export { a };`
      for (const binding of info.bindings.values()) {
        const local = bindingLocalName(info, binding);
        if (local === entry.name && binding.target.type === "file") return resolveExport(binding.target.file, binding.importedName, seen);
      }
      return null;
    }
    for (const star of info.starExports) {
      if (star.type !== "file") continue;
      const hit = resolveExport(star.file, name, seen);
      if (hit) return hit;
    }
    return null;
  }

  /** The file whose exports an imported object holds: `import * as x`, `const x = require()`, or a barrel that passes one on. */
  function holderFile(file: string, name: string, seen = new Set<string>()): string | null {
    const key = `${file}#${name}`;
    const info = infos.get(file);
    if (!info || seen.has(key)) return null;
    seen.add(key);
    if (name === "*") return file;
    if ((name === COMMONJS || name === "default") && !info.exports.has("default")) return file;
    const entry = info.exports.get(name === COMMONJS ? "default" : name);
    if (entry?.type === "reexport") return entry.target.type === "file" ? holderFile(entry.target.file, entry.name, seen) : null;
    if (entry?.type !== "local" || info.symbols.has(entry.name)) return null;
    for (const binding of info.bindings.values()) {
      if (bindingLocalName(info, binding) === entry.name && binding.target.type === "file") return holderFile(binding.target.file, binding.importedName, seen);
    }
    return null;
  }

  /** Follows `services.users.create` through as many objects of exports as the code names. */
  function followObject(file: string, name: string, id: Node): { symbol: string; node: Node } | { file: string } | null {
    let current = holderFile(file, name);
    let node = id;
    while (current) {
      const parent = node.getParent();
      if (!parent || !Node.isPropertyAccessExpression(parent) || parent.getExpression() !== node) return { file: current };
      const symbol = resolveExport(current, parent.getName());
      if (symbol) return { symbol, node: parent };
      current = holderFile(current, parent.getName());
      node = parent;
    }
    return null;
  }

  function bindingLocalName(info: FileInfo, binding: ImportBinding): string | null {
    for (const [node, candidate] of info.bindings) {
      if (candidate !== binding) continue;
      if (ts.isImportSpecifier(node)) return node.name.text;
      if (ts.isImportClause(node)) return node.name?.text ?? null;
      if (ts.isNamespaceImport(node) || ts.isImportEqualsDeclaration(node)) return node.name.text;
      if ((ts.isVariableDeclaration(node) || ts.isBindingElement(node)) && ts.isIdentifier(node.name)) return node.name.text;
    }
    return null;
  }

  const exportsByFile = new Map<string, string[]>();
  for (const [path, info] of infos) exportsByFile.set(path, [...info.exports.keys()]);
  const exportsOf = (file: string) => exportsByFile.get(file) ?? [];
  const { routes, unsupported } = buildRoutes(codeFiles, context.appDir, exportsOf);
  // The App Router wins when both folders define the same address.
  const taken = new Set(routes.map((route) => route.url));
  routes.push(...buildPagesRoutes(codeFiles, context.pagesDir, exportsOf, (file) => checkedMethods(infos.get(file))).filter((route) => !taken.has(route.url)));
  // Phase B: find every Prisma client, following factories and re-exports to a fixed point.
  /** True once values kept on the app, the request or the global object are known. */
  let sharedReady = false;
  const prismaClients = new Set<string>();
  const clientFiles = new Set<string>();
  /** `file#function:index` of parameters whose declared type is a Prisma client. */
  const clientParameters = new Set<string>();

  function bindingForIdentifier(info: FileInfo, id: Identifier): ImportBinding | null {
    const declarations = symbolOf(id)?.getDeclarations() ?? [];
    for (const declaration of declarations) {
      const binding = info.bindings.get(declaration.compilerNode);
      if (binding) return binding;
    }
    return null;
  }

  function topLevelNameForIdentifier(info: FileInfo, id: Identifier): string | null {
    const declarations = symbolOf(id)?.getDeclarations() ?? [];
    for (const declaration of declarations) {
      const name = info.topLevel.get(declaration.compilerNode);
      if (name) return name;
    }
    return null;
  }

  /** `PrismaClient`, `Prisma.TransactionClient`, `typeof prisma`, or an alias or union of those. */
  function isClientType(info: FileInfo, type: Node | undefined, depth = 0): boolean {
    if (!type || depth > 4) return false;
    if (Node.isUnionTypeNode(type)) return type.getTypeNodes().some((part) => isClientType(info, part, depth + 1));
    if (Node.isTypeQuery(type)) {
      const name = type.getExprName();
      return Node.isIdentifier(name) && isPrismaClientIdentifier(info, name, depth + 1);
    }
    if (!Node.isTypeReference(type)) return false;
    const name = type.getTypeName();
    const fromPrisma = (id: Node, exported: string) => {
      const binding = Node.isIdentifier(id) ? bindingForIdentifier(info, id) : null;
      return binding?.target.type === "package" && PRISMA_PACKAGE.test(binding.target.pkg) && binding.importedName === exported;
    };
    if (Node.isQualifiedName(name)) return name.getRight().getText() === "TransactionClient" && fromPrisma(name.getLeft(), "Prisma");
    if (fromPrisma(name, "PrismaClient")) return true;
    const symbol = resolveValue(info, name);
    if (symbol && classById.has(symbol)) return isPrismaClass(symbol);
    return (symbolOf(name)?.getDeclarations() ?? []).some((declaration) => Node.isTypeAliasDeclaration(declaration) && isClientType(info, declaration.getTypeNode(), depth + 1));
  }

  // ---- Values: which symbol, class or package an expression stands for ----

  const classById = new Map([...infos.values()].flatMap((info) => [...info.classes.values()].map((item) => [item.id, item] as const)));
  const infoOf = (symbolId: string) => infos.get(symbolId.slice(0, symbolId.lastIndexOf("#")));
  const nameOf = (symbolId: string) => symbolId.slice(symbolId.lastIndexOf("#") + 1);
  const unwrapped = (node: Node | undefined) => (node ? unwrapExpression(node) : undefined);

  function enclosingClass(node: Node, info: FileInfo): ClassInfo | null {
    const declaration = node.getFirstAncestor((ancestor) => Node.isClassDeclaration(ancestor));
    if (!declaration) return null;
    return [...info.classes.values()].find((item) => item.node === declaration) ?? null;
  }

  /** The package and name an identifier or `namespace.name` is imported from. */
  function packageOf(info: FileInfo, node: Node | undefined): { pkg: string; name: string } | null {
    const value = unwrapped(node);
    if (value && Node.isIdentifier(value)) {
      const binding = bindingForIdentifier(info, value);
      return binding?.target.type === "package" ? { pkg: binding.target.pkg, name: binding.importedName === COMMONJS ? "default" : binding.importedName } : null;
    }
    if (value && Node.isPropertyAccessExpression(value)) {
      const object = packageOf(info, value.getExpression());
      return object && ["*", "default"].includes(object.name) ? { pkg: object.pkg, name: value.getName() } : null;
    }
    if (value && Node.isQualifiedName(value)) {
      const object = packageOf(info, value.getLeft());
      return object ? { pkg: object.pkg, name: value.getRight().getText() } : null;
    }
    const required = requiredModule(info, value);
    return required?.type === "package" ? { pkg: required.pkg, name: "default" } : null;
  }

  /** The symbol an identifier, `exports.name` or `require("./x")` stands for. Null for local variables. */
  function resolveValue(info: FileInfo, node: Node | undefined): string | null {
    const value = unwrapped(node);
    if (!value) return null;
    if (Node.isIdentifier(value)) {
      const binding = bindingForIdentifier(info, value);
      if (binding) return binding.target.type === "file" ? resolveExport(binding.target.file, binding.importedName) : null;
      const top = topLevelNameForIdentifier(info, value);
      return top ? `${info.path}#${top}` : null;
    }
    if (Node.isPropertyAccessExpression(value)) {
      let start: Node = value;
      while (Node.isPropertyAccessExpression(start)) start = start.getExpression();
      const binding = Node.isIdentifier(start) ? bindingForIdentifier(info, start) : null;
      const followed = binding?.target.type === "file" ? followObject(binding.target.file, binding.importedName, start) : null;
      return followed && "symbol" in followed && followed.node === value ? followed.symbol : null;
    }
    const required = requiredModule(info, value);
    return required?.type === "file" ? resolveExport(required.file, COMMONJS) : null;
  }

  /** What an object written in the code holds under `config.api.prefix`. */
  function propertyOf(info: FileInfo, access: import("ts-morph").PropertyAccessExpression, depth = 0): { info: FileInfo; node: Node } | null {
    if (depth > 5) return null;
    const holder = unwrapExpression(access.getExpression());
    const symbol = resolveValue(info, holder);
    const home = symbol ? infoOf(symbol) : undefined;
    const nested = !symbol && Node.isPropertyAccessExpression(holder) ? propertyOf(info, holder, depth + 1) : null;
    const held = nested ?? (symbol && home ? { info: home, node: home.values.get(nameOf(symbol)) } : null);
    const object = unwrapped(held?.node);
    const property = object && Node.isObjectLiteralExpression(object) ? object.getProperty(access.getName()) : undefined;
    const value = property && Node.isPropertyAssignment(property) ? property.getInitializer() : property && Node.isShorthandPropertyAssignment(property) ? property.getNameNode() : undefined;
    return held && value ? { info: held.info, node: value } : null;
  }

  /** A string the code fixes: a literal, a constant, or a template made of those. */
  function constString(info: FileInfo, node: Node | undefined, depth = 0): string | null {
    const value = unwrapped(node);
    if (!value || depth > 5) return null;
    if (Node.isStringLiteral(value) || Node.isNoSubstitutionTemplateLiteral(value)) return value.getLiteralText();
    if (Node.isTemplateExpression(value)) {
      let text = value.getHead().getLiteralText();
      for (const span of value.getTemplateSpans()) {
        const part = constString(info, span.getExpression(), depth + 1);
        if (part === null) return null;
        text += part + span.getLiteral().getLiteralText();
      }
      return text;
    }
    if (Node.isBinaryExpression(value) && value.getOperatorToken().getKind() === SyntaxKind.PlusToken) {
      const left = constString(info, value.getLeft(), depth + 1);
      const right = constString(info, value.getRight(), depth + 1);
      return left === null || right === null ? null : left + right;
    }
    if (Node.isPropertyAccessExpression(value)) {
      const found = propertyOf(info, value);
      if (found) return constString(found.info, found.node, depth + 1);
    }
    const symbol = resolveValue(info, value);
    const target = symbol ? infoOf(symbol) : undefined;
    if (symbol && target?.values.has(nameOf(symbol))) return constString(target, target.values.get(nameOf(symbol)), depth + 1);
    if (Node.isIdentifier(value)) {
      const local = symbolOf(value)?.getDeclarations()?.[0];
      if (local && Node.isVariableDeclaration(local) && local.getVariableStatement()?.getDeclarationKind() === "const") return constString(info, local.getInitializer(), depth + 1);
    }
    return null;
  }

  type HeldType = { kind: "class"; id: string } | { kind: "package"; pkg: string; name: string; argument?: Node } | { kind: "unresolved"; name: string };

  /** What a type annotation names. Null for plain data such as strings. */
  function heldType(info: FileInfo, type: Node | undefined, depth = 0): HeldType | null {
    if (!type || !Node.isTypeReference(type)) return null;
    const name = type.getTypeName();
    // `type AppDatabase = Kysely<Schema>`, here or in another file.
    const binding = Node.isIdentifier(name) ? bindingForIdentifier(info, name) : null;
    const home = binding?.target.type === "file" ? infos.get(binding.target.file) : binding ? undefined : info;
    const alias = Node.isIdentifier(name) && depth < 4 ? home?.source.getTypeAlias(binding ? binding.importedName : name.getText()) : undefined;
    const aliased = alias && home ? heldType(home, alias.getTypeNode(), depth + 1) : null;
    if (aliased && aliased.kind !== "unresolved") return aliased;
    const from = packageOf(info, name);
    if (from) return { kind: "package", ...from, ...(type.getTypeArguments()[0] ? { argument: type.getTypeArguments()[0] as Node } : {}) };
    const symbol = resolveValue(info, name);
    if (symbol && classById.has(symbol)) return { kind: "class", id: symbol };
    return { kind: "unresolved", name: name.getText() };
  }

  interface Held {
    type: HeldType | null;
    value?: Node;
    /** Arguments of `@Inject(X)` or `@InjectRepository(X)`. */
    injected?: { decorator: string; argument: Node | undefined };
  }

  /** What a class keeps in `this.name`: a constructor parameter, a property, or something assigned in the constructor. */
  function classProperty(owner: ClassInfo, name: string): Held | null {
    const injection = (decorators: { getName(): string; getArguments(): Node[] }[]) => {
      const found = decorators.find((decorator) => /^Inject/.test(decorator.getName()));
      return found ? { injected: { decorator: found.getName(), argument: found.getArguments()[0] } } : {};
    };
    const constructor = owner.node.getConstructors().find((item) => item.getBody());
    for (const parameter of constructor?.getParameters() ?? []) {
      if (parameter.isParameterProperty() && parameter.getName() === name) return { type: heldType(owner.info, parameter.getTypeNode()), ...injection(parameter.getDecorators()) };
    }
    const assignedIn = (body: Node | undefined) =>
      body
        ?.getDescendantsOfKind(SyntaxKind.BinaryExpression)
        .find((item) => item.getOperatorToken().getKind() === SyntaxKind.EqualsToken && item.getLeft().getText() === `this.${name}` && !["null", "undefined"].includes(item.getRight().getText()))
        ?.getRight();
    // `onModuleInit() { this.client = createClient() }` sets it later.
    const assigned = assignedIn(constructor) ?? assignedIn(owner.node);
    const parameter = assigned && Node.isIdentifier(assigned) ? constructor?.getParameter(assigned.getText()) : undefined;
    const property = owner.node.getInstanceProperty(name);
    const declared = property && Node.isPropertyDeclaration(property) ? property : undefined;
    if (!declared && !assigned) return null;
    const initial = declared?.getInitializer();
    const value = initial && !["null", "undefined"].includes(initial.getText()) ? initial : parameter ? undefined : assigned;
    const type = heldType(owner.info, parameter?.getTypeNode()) ?? heldType(owner.info, declared?.getTypeNode());
    return { type, ...(value ? { value } : {}), ...injection(declared?.getDecorators() ?? parameter?.getDecorators() ?? []) };
  }

  const baseOf = (owner: ClassInfo) => owner.node.getExtends()?.getExpression();

  /** The class and its parents that are in the project, nearest first. */
  function lineage(classId: string): ClassInfo[] {
    const found: ClassInfo[] = [];
    let current = classById.get(classId);
    while (current && !found.includes(current)) {
      found.push(current);
      const parent = resolveValue(current.info, baseOf(current));
      current = parent ? classById.get(parent) : undefined;
    }
    return found;
  }

  /** The package class at the top of a lineage, such as `PrismaClient` or `Repository<User>`. */
  function packageBase(classId: string): { pkg: string; name: string; argument?: Node; info: FileInfo } | null {
    const top = lineage(classId).at(-1);
    const heritage = top?.node.getExtends();
    const from = top && heritage ? packageOf(top.info, heritage.getExpression()) : null;
    const argument = heritage?.getTypeArguments()[0];
    return top && from ? { ...from, info: top.info, ...(argument ? { argument } : {}) } : null;
  }

  const isPrismaClass = (classId: string) => {
    const base = packageBase(classId);
    return base !== null && PRISMA_PACKAGE.test(base.pkg) && base.name === "PrismaClient";
  };

  /** The class of `new X()`, whether written in place or held by a top-level variable. */
  function instanceClass(info: FileInfo, node: Node | undefined, depth = 0): ClassInfo | null {
    const value = unwrapped(node);
    if (!value || depth > 4) return null;
    if (Node.isNewExpression(value)) {
      const symbol = resolveValue(info, value.getExpression());
      return symbol ? (classById.get(symbol) ?? null) : null;
    }
    if (Node.isThisExpression(value)) return enclosingClass(value, info);
    if (Node.isPropertyAccessExpression(value) && Node.isThisExpression(value.getExpression())) {
      const owner = enclosingClass(value, info);
      for (const item of owner ? lineage(owner.id) : []) {
        const held = classProperty(item, value.getName());
        if (held) return held.type?.kind === "class" ? (classById.get(held.type.id) ?? null) : instanceClass(item.info, held.value, depth + 1);
      }
      return null;
    }
    const symbol = resolveValue(info, value);
    const home = symbol ? infoOf(symbol) : undefined;
    if (symbol && home?.values.has(nameOf(symbol))) return instanceClass(home, home.values.get(nameOf(symbol)), depth + 1);
    if (Node.isIdentifier(value)) {
      const local = symbolOf(value)?.getDeclarations()?.[0];
      if (local && Node.isVariableDeclaration(local)) return instanceClass(info, local.getInitializer(), depth + 1);
      if (local && Node.isParameterDeclaration(local)) {
        const type = heldType(info, local.getTypeNode());
        return type?.kind === "class" ? (classById.get(type.id) ?? null) : null;
      }
    }
    return null;
  }

  /** True for anything that holds a Prisma client: a variable, `this.prisma`, or a service that extends it. */
  function isPrismaClient(info: FileInfo, node: Node | undefined, depth = 0): boolean {
    const value = unwrapped(node);
    if (!value || depth > 4) return false;
    if (Node.isIdentifier(value) && isPrismaClientIdentifier(info, value, depth)) return true;
    if (sharedReady && Node.isPropertyAccessExpression(value)) {
      const kept = sharedValues.get(sharedName(info, value) ?? "");
      if (kept?.some((item) => expressionIsClient(item.info, item.value, depth + 1))) return true;
    }
    if (Node.isThisExpression(value) || Node.isIdentifier(value) || Node.isPropertyAccessExpression(value)) {
      const holder = instanceClass(info, value);
      if (holder) return isPrismaClass(holder.id);
    }
    if (Node.isPropertyAccessExpression(value)) {
      // `this.prisma`, or `this.users.model` where `users` is an object of the project that keeps the client.
      // `export default { client, query }`, then `prisma.client.user.findMany()`.
      const written = propertyOf(info, value);
      if (written && expressionIsClient(written.info, written.node, depth + 1)) return true;
      const owner = Node.isThisExpression(value.getExpression()) ? enclosingClass(value, info) : instanceClass(info, value.getExpression());
      for (const item of owner ? lineage(owner.id) : []) {
        const held = classProperty(item, value.getName());
        if (!held) continue;
        if (held.type?.kind === "package") return PRISMA_PACKAGE.test(held.type.pkg) && held.type.name === "PrismaClient";
        return held.value ? expressionIsClient(item.info, held.value, depth + 1) : false;
      }
    }
    if (Node.isCallExpression(value)) return expressionIsClient(info, value, depth + 1);
    return false;
  }

  function isPrismaClientIdentifier(info: FileInfo, id: Identifier, depth = 0): boolean {
    if (depth > 4) return false;
    const binding = bindingForIdentifier(info, id);
    if (binding) {
      if (binding.target.type !== "file") return false;
      const resolved = resolveExport(binding.target.file, binding.importedName);
      return resolved !== null && prismaClients.has(resolved);
    }
    const top = topLevelNameForIdentifier(info, id);
    if (top) return prismaClients.has(`${info.path}#${top}`);
    for (const declaration of symbolOf(id)?.getDeclarations() ?? []) {
      if (Node.isVariableDeclaration(declaration)) {
        const initializer = declaration.getInitializer();
        if (initializer && expressionIsClient(info, initializer, depth + 1)) return true;
      }
      if (Node.isParameterDeclaration(declaration)) {
        if (isClientType(info, declaration.getTypeNode(), depth + 1)) return true;
        // `prisma.$transaction(async (tx) => tx.user.create(...))`
        const fn = declaration.getParent();
        const call = fn?.getParent();
        if (call && Node.isCallExpression(call)) {
          const callee = call.getExpression();
          if (Node.isPropertyAccessExpression(callee) && callee.getName() === "$transaction" && call.getArguments()[0] === fn) {
            const object = callee.getExpression();
            if (isPrismaClient(info, object, depth + 1)) return true;
          }
        }
      }
    }
    return false;
  }

  function expressionIsClient(info: FileInfo, node: Node, depth = 0): boolean {
    if (depth > 6) return false;
    if (Node.isNewExpression(node)) {
      const from = packageOf(info, node.getExpression());
      if (from) return PRISMA_PACKAGE.test(from.pkg) && from.name === "PrismaClient";
      const symbol = resolveValue(info, node.getExpression());
      return symbol !== null && classById.has(symbol) && isPrismaClass(symbol);
    }
    if (Node.isIdentifier(node)) return isPrismaClientIdentifier(info, node, depth + 1);
    if (Node.isThisExpression(node) || Node.isPropertyAccessExpression(node)) return isPrismaClient(info, node, depth + 1);
    if (Node.isParenthesizedExpression(node) || Node.isAsExpression(node) || Node.isNonNullExpression(node) || Node.isSatisfiesExpression(node)) return expressionIsClient(info, node.getExpression(), depth + 1);
    if (Node.isBinaryExpression(node)) {
      const operator = node.getOperatorToken().getKind();
      if (operator === SyntaxKind.QuestionQuestionToken || operator === SyntaxKind.BarBarToken) return expressionIsClient(info, node.getLeft(), depth + 1) || expressionIsClient(info, node.getRight(), depth + 1);
      return false;
    }
    if (Node.isConditionalExpression(node)) return expressionIsClient(info, node.getWhenTrue(), depth + 1) || expressionIsClient(info, node.getWhenFalse(), depth + 1);
    if (Node.isCallExpression(node)) {
      const callee = node.getExpression();
      if (Node.isIdentifier(callee)) {
        // A factory: `const make = () => new PrismaClient(); const prisma = make();`
        const binding = bindingForIdentifier(info, callee);
        if (binding?.target.type === "file") {
          const resolved = resolveExport(binding.target.file, binding.importedName);
          return resolved !== null && prismaClients.has(resolved);
        }
        const top = topLevelNameForIdentifier(info, callee);
        return top !== null && prismaClients.has(`${info.path}#${top}`);
      }
      if (Node.isPropertyAccessExpression(callee)) {
        if (callee.getName() === "$extends") return isPrismaClient(info, callee.getExpression(), depth + 1) || expressionIsClient(info, callee.getExpression(), depth + 1);
        // A method that hands out the client: `this.prisma.withSoftDelete().user.findMany()`.
        const holder = instanceClass(info, callee.getExpression());
        const body = holder?.members.get(callee.getName());
        if (holder && body) return depth < 4 && functionReturnsClient(holder.info, body, depth + 2);
      }
    }
    return false;
  }

  /** Values given to a top-level variable after its declaration: `db = connect()`, anywhere in its file. */
  const assignments = new Map<string, { name: string; value: Node; node: Node }[]>();
  function assignedTo(info: FileInfo): { name: string; value: Node; node: Node }[] {
    const known = assignments.get(info.path);
    if (known) return known;
    const found: { name: string; value: Node; node: Node }[] = [];
    for (const item of info.source.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
      if (![SyntaxKind.EqualsToken, SyntaxKind.QuestionQuestionEqualsToken, SyntaxKind.BarBarEqualsToken].includes(item.getOperatorToken().getKind())) continue;
      const left = unwrapExpression(item.getLeft());
      const name = Node.isIdentifier(left) ? topLevelNameForIdentifier(info, left) : null;
      if (name) found.push({ name, value: item.getRight(), node: item });
    }
    assignments.set(info.path, found);
    return found;
  }

  function functionReturnsClient(info: FileInfo, node: Node, depth = 0): boolean {
    const body = Node.isFunctionDeclaration(node) || Node.isArrowFunction(node) || Node.isFunctionExpression(node) || Node.isMethodDeclaration(node) ? node.getBody() : undefined;
    if (!body) return false;
    if (!Node.isBlock(body)) return expressionIsClient(info, body, depth);
    return body.getDescendantsOfKind(SyntaxKind.ReturnStatement).some((statement) => {
      const expression = statement.getExpression();
      return expression ? expressionIsClient(info, expression, depth) : false;
    });
  }

  for (let round = 0; round < 4; round++) {
    const before = prismaClients.size;
    for (const info of infos.values()) {
      for (const { name, value } of assignedTo(info)) {
        // `let prisma: PrismaClient`, then `prisma = new PrismaClient()` inside an `if`.
        if (!prismaClients.has(`${info.path}#${name}`) && expressionIsClient(info, value)) {
          prismaClients.add(`${info.path}#${name}`);
          clientFiles.add(info.path);
        }
      }
      for (const statement of info.source.getStatements()) {
        if (Node.isVariableStatement(statement)) {
          for (const declaration of statement.getDeclarations()) {
            const initializer = declaration.getInitializer();
            if (Node.isIdentifier(declaration.getNameNode()) && isClientType(info, declaration.getTypeNode())) {
              prismaClients.add(`${info.path}#${declaration.getName()}`);
              clientFiles.add(info.path);
            }
            if (!initializer || !Node.isIdentifier(declaration.getNameNode())) continue;
            const isFunction = Node.isArrowFunction(initializer) || Node.isFunctionExpression(initializer);
            if (isFunction ? functionReturnsClient(info, initializer) : expressionIsClient(info, initializer)) {
              prismaClients.add(`${info.path}#${declaration.getName()}`);
              clientFiles.add(info.path);
            }
          }
        } else if (Node.isFunctionDeclaration(statement) && functionReturnsClient(info, statement)) {
          prismaClients.add(`${info.path}#${statement.getName() ?? "default"}`);
          clientFiles.add(info.path);
        }
      }
    }
    if (prismaClients.size === before) break;
  }

  const usesPrisma = prismaClients.size > 0 || [...classById.keys()].some(isPrismaClass) || models.length > 0;
  for (const item of classById.values()) {
    const constructor = item.node.getConstructors().find((candidate) => candidate.getBody());
    constructor?.getParameters().forEach((parameter, index) => {
      if (isClientType(item.info, parameter.getTypeNode())) clientParameters.add(`${item.id}:${index}`);
    });
  }
  for (const info of infos.values()) {
    for (const statement of info.source.getStatements()) {
      const functions: { name: string; node: Node | undefined }[] = Node.isFunctionDeclaration(statement)
        ? [{ name: statement.getName() ?? "default", node: statement }]
        : Node.isVariableStatement(statement)
          ? statement.getDeclarations().map((declaration) => ({ name: declaration.getName(), node: declaration.getInitializer() }))
          : [];
      for (const { name, node } of functions) {
        if (!Node.isFunctionDeclaration(node) && !Node.isArrowFunction(node) && !Node.isFunctionExpression(node)) continue;
        node.getParameters().forEach((parameter, index) => {
          if (Node.isIdentifier(parameter.getNameNode()) && isClientType(info, parameter.getTypeNode())) clientParameters.add(`${info.path}#${name}:${index}`);
        });
      }
    }
  }

  // Tables and collections declared in code.
  const modelsBySymbol = new Map<string, { model: ModelNode; flavour: OrmFlavour }>();
  for (const item of classById.values()) {
    const found = modelFromClass(item.info.path, item.node, (name) => {
      const decorator = item.node.getDecorator(name);
      return decorator ? (packageOf(item.info, decorator.getNameNode())?.pkg ?? null) : null;
    });
    if (!found) continue;
    modelsBySymbol.set(item.id, { ...found, model: context.tables.add(found.model) });
  }
  for (const info of infos.values()) {
    for (const [name, value] of info.values) {
      // `mongoose.models.User ?? mongoose.model("User", schema)` is how Next.js apps avoid declaring it twice.
      const call = [value, ...value.getDescendantsOfKind(SyntaxKind.CallExpression)].find((node) => {
        const callee = unwrapExpression(node);
        const from = Node.isCallExpression(callee) ? packageOf(info, callee.getExpression()) : null;
        return from?.pkg === "mongoose" && from.name === "model";
      });
      const title = call ? constString(info, (unwrapExpression(call) as import("ts-morph").CallExpression).getArguments()[0]) : null;
      if (title) modelsBySymbol.set(`${info.path}#${name}`, { flavour: "mongoose", model: context.tables.known(title, info.path) ?? context.tables.add({ id: "", name: title, table: title, fieldCount: 0, file: info.path, line: value.getStartLineNumber() }) });
    }
  }

  /** The table behind `this.users`, `getRepository(User)` or a Mongoose model. */
  function modelOf(info: FileInfo, node: Node | undefined, depth = 0): { model: ModelNode; flavour: OrmFlavour } | null {
    const value = unwrapped(node);
    if (!value || depth > 4 || modelsBySymbol.size === 0) return null;
    const entity = (home: FileInfo, argument: Node | undefined): { model: ModelNode; flavour: OrmFlavour } | null => {
      const target = argument && Node.isTypeReference(argument) ? argument.getTypeName() : argument;
      const symbol = resolveValue(home, target) ?? (target && Node.isPropertyAccessExpression(target) && target.getName() === "name" ? resolveValue(home, target.getExpression()) : null);
      return symbol ? (modelsBySymbol.get(symbol) ?? null) : null;
    };
    const isHolder = (type: { pkg: string; name: string }) => (packageRoot(type.pkg) === "typeorm" && /Repository$/.test(type.name)) || (packageRoot(type.pkg) === "mongoose" && type.name === "Model");
    if (Node.isCallExpression(value)) {
      const callee = value.getExpression();
      const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText();
      return /^get(Mongo|Tree|Custom)?Repository$/.test(name) ? entity(info, value.getArguments()[0]) : null;
    }
    const holder = instanceClass(info, value);
    if (holder) {
      const base = packageBase(holder.id);
      return base && isHolder(base) ? entity(base.info, base.argument) : null;
    }
    if (Node.isPropertyAccessExpression(value) && Node.isThisExpression(value.getExpression())) {
      const owner = enclosingClass(value, info);
      for (const item of owner ? lineage(owner.id) : []) {
        const held = classProperty(item, value.getName());
        if (!held) continue;
        if (held.type?.kind === "package" && isHolder(held.type)) return entity(item.info, held.injected?.argument) ?? entity(item.info, held.type.argument);
        return held.value ? modelOf(item.info, held.value, depth + 1) : null;
      }
      return null;
    }
    const symbol = resolveValue(info, value);
    if (symbol) {
      const direct = modelsBySymbol.get(symbol);
      if (direct?.flavour === "mongoose" && !classById.has(symbol)) return direct;
      if (direct && packageBase(symbol)?.name === "BaseEntity") return direct;
      const home = infoOf(symbol);
      return home?.values.has(nameOf(symbol)) ? modelOf(home, home.values.get(nameOf(symbol)), depth + 1) : null;
    }
    if (Node.isIdentifier(value)) {
      const local = symbolOf(value)?.getDeclarations()?.[0];
      if (local && Node.isVariableDeclaration(local)) {
        const initial = unwrapped(local.getInitializer());
        // A document made with `new User(...)`: saving it writes to the collection.
        if (initial && Node.isNewExpression(initial)) return null;
        return modelOf(info, initial, depth + 1);
      }
      if (local && Node.isParameterDeclaration(local)) {
        const type = heldType(info, local.getTypeNode());
        return type?.kind === "package" && isHolder(type) ? entity(info, type.argument) : null;
      }
    }
    return null;
  }

  /**
   * The table behind one loaded or new row: `const course = await Course.findById(id)`, then `course.remove()`.
   * It is followed through the functions of the project that load it.
   */
  function documentOf(info: FileInfo, node: Node | undefined, depth = 0): ModelNode | null {
    let value = node ? unwrapExpression(node) : undefined;
    while (value && Node.isAwaitExpression(value)) value = unwrapExpression(value.getExpression());
    if (!value || depth > 4) return null;
    if (Node.isNewExpression(value)) {
      // `new User(...)`, and `new this.userModel(...)` with NestJS.
      const symbol = resolveValue(info, value.getExpression());
      return (symbol ? modelsBySymbol.get(symbol) : modelOf(info, value.getExpression()))?.model ?? null;
    }
    if (Node.isCallExpression(value)) {
      const callee = unwrapExpression(value.getExpression());
      if (Node.isPropertyAccessExpression(callee)) {
        const held = modelOf(info, callee.getExpression());
        // A repository of TypeORM gives plain rows, which have no `save` of their own.
        if (held) return LOADS_ONE.has(callee.getName()) && (held.flavour === "mongoose" || Node.isIdentifier(callee.getExpression())) ? held.model : null;
        if (callee.getName() === "lean") return null;
        const before = documentOf(info, callee.getExpression(), depth + 1);
        if (before) return Node.isCallExpression(unwrapExpression(callee.getExpression())) ? before : null;
      }
      const symbol = resolveValue(info, callee);
      const home = symbol ? infoOf(symbol) : undefined;
      const made = symbol && home ? (home.values.get(nameOf(symbol)) ?? home.source.getFunction(nameOf(symbol))) : undefined;
      const fn = made ? unwrapExpression(made) : undefined;
      if (!home || !fn || !(Node.isArrowFunction(fn) || Node.isFunctionExpression(fn) || Node.isFunctionDeclaration(fn))) return null;
      const body = fn.getBody();
      const results = body && Node.isBlock(body) ? body.getDescendantsOfKind(SyntaxKind.ReturnStatement).map((item) => item.getExpression()) : [body];
      for (const result of results) {
        const found = documentOf(home, result, depth + 1);
        if (found) return found;
      }
      return null;
    }
    if (!Node.isIdentifier(value)) return null;
    const local = symbolOf(value)?.getDeclarations()?.[0];
    if (!local || !Node.isVariableDeclaration(local)) return null;
    const first = documentOf(info, local.getInitializer(), depth + 1);
    if (first || local.getInitializer()) return first;
    const name = value.getText();
    const around = local.getFirstAncestor((item) => isAnyFunction(item));
    for (const item of around?.getDescendantsOfKind(SyntaxKind.BinaryExpression) ?? []) {
      if (item.getOperatorToken().getKind() !== SyntaxKind.EqualsToken || item.getLeft().getText() !== name) continue;
      const found = documentOf(info, item.getRight(), depth + 1);
      if (found) return found;
    }
    return null;
  }

  // Routes are needed before links can be matched against them.
  const startUnknowns: UnknownNote[] = [];
  for (const { path, source } of infos.values()) {
    const { parseDiagnostics } = source.compilerNode as unknown as { parseDiagnostics?: ts.DiagnosticWithLocation[] };
    const first = parseDiagnostics?.[0];
    if (first) startUnknowns.push({ file: path, owner: `${path}#${MODULE_SYMBOL}`, line: source.getLineAndColumnAtPos(first.start).line, reason: "unreadable-code", detail: "Part of this file could not be read" });
  }
  const usedTests = testsUsedByApp(importGraph, (path, isUsed) => classifyFile(path, context.appDir, context.pagesDir, isUsed) === "test");
  const server = discoverServerRoutes({
    isTest: (path) => classifyFile(path, context.appDir, context.pagesDir, usedTests.has(path)) === "test",
    importGraph,
    infos,
    classes: classById,
    packageOf,
    resolveValue,
    constString,
    instanceClass,
    unwrap: unwrapExpression,
    addRegion: (info, name, nodes, line) => {
      addRegion(info, name, nodes, line);
      return `${info.path}#${name}`;
    },
    ignore: (node) => claimed.add(node.compilerNode),
    addUnknown: (file, owner, node, reason, detail) => startUnknowns.push({ file, owner, line: node.getStartLineNumber(), reason, detail }),
  });
  addNextMiddleware();
  routes.push(...server.routes, ...context.otherRoutes);
  nameRoutes(routes);
  const routeMatchers = routes.filter((route) => route.kind !== "metadata").map((route) => ({ route, matcher: routeMatcher(route.url) }));
  /** True when the route has code for this method. Every framework here answers HEAD like GET, and OPTIONS on its own. */
  const answers = (route: RouteNode, method: string | undefined) => {
    if (method === undefined || method === "OPTIONS") return true;
    const wanted = method === "HEAD" ? ["GET", "HEAD"] : [method];
    // A page is read with GET, and its server actions arrive with POST.
    return route.handlers.some((handler) => (handler.method === undefined ? method !== "PUT" && method !== "PATCH" && method !== "DELETE" : handler.method === "ANY" || wanted.includes(handler.method)));
  };
  const sharedFolders = (a: string, b: string) => {
    const left = a.split("/").slice(0, -1);
    const right = b.split("/").slice(0, -1);
    let count = 0;
    while (count < left.length && left[count] === right[count]) count++;
    return count;
  };
  /**
   * The route that serves a path, and whether the code settles it. The most specific one wins. Next.js stops there, and
   * the other frameworks go on to one that answers the method. Paths with a file extension are public assets.
   */
  const matchRoutes = (path: string, method: string | undefined, from: string): { route: RouteNode; state: EdgeState; isAnswered: boolean }[] => {
    if (/\.[a-z0-9]{2,5}$/i.test(path)) return [];
    const matches = routeMatchers.filter(({ matcher }) => matcher.test(path)).map(({ route }) => route);
    matches.sort((a, b) => Number(a.prefixUnknown ?? false) - Number(b.prefixUnknown ?? false) || compareSpecificity(a.url, b.url) || Number(b.framework.startsWith("next-")) - Number(a.framework.startsWith("next-")));
    const first = matches[0];
    if (!first) return [];
    const best = first.framework.startsWith("next-") ? first : (matches.find((route) => answers(route, method) && !route.prefixUnknown) ?? matches.find((route) => answers(route, method)) ?? first);
    const isAnswered = answers(best, method);
    // Two servers of one project can have this address. The one in the caller's own folder is meant.
    const equal = matches.filter((route) => compareSpecificity(route.url, best.url) === 0 && (route.prefixUnknown ?? false) === (best.prefixUnknown ?? false) && answers(route, method) === isAnswered);
    const nearest = Math.max(...equal.map((route) => sharedFolders(route.file, from)));
    const near = equal.filter((route) => sharedFolders(route.file, from) === nearest);
    const found = best.framework.startsWith("next-") && near.includes(best) ? [best] : near;
    // In a folder of examples, code beside one server does not call the server of another example.
    const chosen = found[0] ?? best;
    const hasOwnServer = routes.some((route) => route.framework === chosen.framework && route.app !== chosen.app && sharedFolders(`${route.app}/x`, from) > sharedFolders(`${chosen.app}/x`, from));
    // An address whose start is missing cannot prove that a request reaches it.
    return found.map((route) => ({ route, isAnswered, state: isAnswered && found.length === 1 && !route.prefixUnknown && !hasOwnServer ? "proven" : "unknown" }));
  };
  const matchRoutePattern = (pattern: string) => {
    // A template such as `${BASE}/api/health` only constrains its static pieces.
    // With no named path segment (`${BASE}${path}`), it could be anything: claim nothing.
    if (sanitiseUrlPattern(pattern) === "/*") return routeMatchers.filter(({ route }) => /^\/\[[^\]]+\]$/.test(route.url)).map(({ route }) => route);
    if (!/\/[a-z0-9_-]*[a-z][a-z0-9_-]*/i.test(sanitiseUrlPattern(pattern))) return [];
    const concrete = new RegExp(`^${sanitiseUrlPattern(pattern).split("*").map((piece) => piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^?#]*")}$`);
    return routeMatchers.filter(({ route }) => {
      return concrete.test(samplePath(route.url));
    }).map(({ route }) => route);
  };

  /** `middleware.ts`, or `proxy.ts` since Next.js 16, runs before the pages and routes its `matcher` names. */
  function addNextMiddleware() {
    const plainText = (node: Node | undefined) => (node ? node.getText().replace(/\s+/g, " ") : "");
    const nextRoutes = routes.filter((route) => route.framework.startsWith("next-"));
    const start = (context.appDir ?? context.pagesDir ?? "").startsWith("src/") ? "src/" : "";
    const path = ["proxy", "middleware"].flatMap((name) => ["ts", "js"].map((extension) => `${start}${name}.${extension}`)).find((file) => infos.has(file));
    const info = path ? infos.get(path) : undefined;
    if (nextRoutes.length === 0 || !path || !info) return;
    const exported = exportsOf(path);
    const name = ["proxy", "middleware", "default"].find((item) => exported.includes(item)) ?? MODULE_SYMBOL;
    const entry = `${path}#${name}`;
    const config = unwrapped(info.values.get("config"));
    const property = config && Node.isObjectLiteralExpression(config) ? config.getProperty("matcher") : undefined;
    const given = property && Node.isPropertyAssignment(property) ? unwrapped(property.getInitializer()) : undefined;
    const isRead = !exported.includes("config") || (config !== undefined && Node.isObjectLiteralExpression(config) && (property === undefined || given !== undefined));
    // Null when it runs for every address.
    let rules: AddressRule[] | null = null;
    const only: Coverage = { written: plainText(given ?? property), runs: [], except: [] };
    const sources: string[] = [];
    let isSettled = isRead;
    if (given) {
      rules = [];
      for (const item of Node.isArrayLiteralExpression(given) ? given.getElements() : [given]) {
        const value = unwrapped(item);
        const condition = value && Node.isObjectLiteralExpression(value) ? value : undefined;
        const field = condition?.getProperty("source");
        const source = constString(info, condition ? (field && Node.isPropertyAssignment(field) ? field.getInitializer() : undefined) : value);
        const matcher = source === null ? null : middlewareMatcher(source);
        if (source === null || !matcher) isSettled = false;
        // `has` and `missing` look at headers and cookies, which the address does not tell.
        else {
          const when = ["has", "missing"].flatMap((name) => plainText(condition?.getProperty(name)) || []).join(", ");
          rules.push({ matcher, isSure: when === "" });
          only.runs.push({ matches: matcher.source, ...(when ? { when } : {}) });
          sources.push(when ? `${source} (${when})` : source);
        }
      }
    }
    if (!isSettled) {
      rules = null;
      startUnknowns.push({ file: path, owner: entry, line: property?.getStartLineNumber() ?? 1, reason: "dynamic-url", detail: "The addresses this file runs for are computed, so it is shown on all of them" });
    }
    const addresses = new Addresses();
    const urls = [...new Set(nextRoutes.map((route) => route.url))];
    for (const route of nextRoutes) {
      const runs = rules ? runsFor(addresses, rules, route.url, urls) : "always";
      if (runs === "never") continue;
      const sometimes = !isSettled || runs === "sometimes";
      for (const handler of route.handlers) handler.around = [{ entry, role: "middleware", ...(sometimes ? { sometimes, only: isSettled ? { ...only, written: sources.join(", ") } : { ...only, runs: [], when: only.written } } : {}) }, ...handler.around];
    }
  }

  // ---------- Values kept on the app or the request ----------

  const sharedValues = new Map<string, { info: FileInfo; value: Node }[]>();

  /** The name at the start of `a.b.c`. */
  function startOf(node: Node): Node {
    let current = unwrapExpression(node);
    while (Node.isPropertyAccessExpression(current) || Node.isElementAccessExpression(current) || Node.isCallExpression(current) || Node.isAwaitExpression(current)) current = unwrapExpression(current.getExpression());
    return current;
  }
  const isParameter = (node: Node) => {
    const declaration = Node.isIdentifier(node) ? symbolOf(node)?.getDeclarations()?.[0] : undefined;
    return declaration !== undefined && (Node.isParameterDeclaration(declaration) || (Node.isBindingElement(declaration) && declaration.getFirstAncestor((item) => Node.isParameterDeclaration(item) || Node.isVariableDeclaration(item))?.getKind() === SyntaxKind.Parameter));
  };
  const isRequest = (node: Node) => Node.isIdentifier(node) && /^_?(req|request)$/.test(node.getText()) && isParameter(node);
  const isExpressApp = (info: FileInfo, node: Node): boolean => {
    const value = unwrapExpression(node);
    if (Node.isPropertyAccessExpression(value)) return value.getName() === "app" && isRequest(unwrapExpression(value.getExpression()));
    if (!Node.isIdentifier(value)) return false;
    if (isParameter(value)) return value.getText() === "app";
    const symbol = resolveValue(info, value);
    const local = symbolOf(value)?.getDeclarations()?.[0];
    const home = symbol ? infoOf(symbol) : info;
    const made = unwrapped(symbol ? home?.values.get(nameOf(symbol)) : local && Node.isVariableDeclaration(local) ? local.getInitializer() : undefined);
    return home !== undefined && made !== undefined && Node.isCallExpression(made) && packageOf(home, made.getExpression())?.pkg === "express";
  };
  /** `app.locals`, `req.app.locals` and `res.locals`. */
  const localsOf = (info: FileInfo, node: Node): string | null => {
    const value = unwrapExpression(node);
    if (!Node.isPropertyAccessExpression(value) || value.getName() !== "locals") return null;
    if (isExpressApp(info, value.getExpression())) return "app.locals";
    const holder = unwrapExpression(value.getExpression());
    return Node.isIdentifier(holder) && /^_?(res|response)$/.test(holder.getText()) && isParameter(holder) ? "res.locals" : null;
  };
  /** The name under which the project keeps something on the app or the request: `app.locals.db`, `req.db`, `app.get("pool")`. */
  function sharedName(info: FileInfo, node: Node): string | null {
    if (Node.isPropertyAccessExpression(node)) {
      const locals = localsOf(info, node.getExpression());
      if (locals) return `${locals}.${node.getName()}`;
      const holder = unwrapExpression(node.getExpression());
      if (Node.isIdentifier(holder) && /^(global|globalThis)$/.test(holder.getText()) && !GLOBAL_MEMBERS.has(node.getName())) return `global.${node.getName()}`;
      if (Node.isIdentifier(holder) && /^_?(res|response)$/.test(holder.getText()) && isParameter(holder) && !RESPONSE_MEMBERS.has(node.getName()) && Node.isPropertyAccessExpression(node.getParent())) return `res.${node.getName()}`;
      return isRequest(unwrapExpression(node.getExpression())) && !REQUEST_MEMBERS.has(node.getName()) ? `req.${node.getName()}` : null;
    }
    if (!Node.isCallExpression(node) || node.getArguments().length !== 1) return null;
    const callee = node.getExpression();
    const name = node.getArguments()[0];
    if (!name || !Node.isStringLiteral(name) || !Node.isPropertyAccessExpression(callee) || callee.getName() !== "get") return null;
    return isExpressApp(info, callee.getExpression()) ? `app.get("${name.getLiteralText()}")` : null;
  }

  for (const info of infos.values()) {
    const keep = (key: string, value: Node) => sharedValues.set(key, [...(sharedValues.get(key) ?? []), { info, value }]);
    if (!/\blocals\b|\breq(uest)?\.|\.set\(|\bglobal(This)?\b/.test(info.source.getFullText())) continue;
    for (const item of info.source.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
      if (![SyntaxKind.EqualsToken, SyntaxKind.QuestionQuestionEqualsToken, SyntaxKind.BarBarEqualsToken].includes(item.getOperatorToken().getKind())) continue;
      const key = sharedName(info, unwrapExpression(item.getLeft()));
      if (key) keep(key, item.getRight());
    }
    for (const call of info.source.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const callee = call.getExpression();
      const [name, value] = call.getArguments();
      if (name && value && Node.isPropertyAccessExpression(callee) && callee.getName() === "set" && Node.isStringLiteral(name) && isExpressApp(info, callee.getExpression())) keep(`app.get("${name.getLiteralText()}")`, value);
    }
  }

  sharedReady = true;

  type Kept = { kind: "package"; pkg: string; name: string } | { kind: "class"; owner: ClassInfo } | { kind: "plain" };
  /** What an expression gives: an object of a package, an object of a project class, or plain data. Null when that is not settled. */
  function keptValue(info: FileInfo, node: Node | undefined, depth = 0): Kept | null {
    let value = unwrapped(node);
    if (!value || depth > 8) return null;
    if (Node.isAwaitExpression(value)) value = unwrapExpression(value.getExpression());
    if (Node.isStringLiteral(value) || Node.isNumericLiteral(value) || Node.isTemplateExpression(value) || Node.isNoSubstitutionTemplateLiteral(value) || ["true", "false", "null", "undefined"].includes(value.getText())) return { kind: "plain" };
    const owner = instanceClass(info, value);
    if (owner) return { kind: "class", owner };
    const from = packageOf(info, value);
    if (from) return { kind: "package", ...from };
    if (Node.isNewExpression(value) || Node.isCallExpression(value)) {
      const callee = unwrapExpression(value.getExpression());
      const made = packageOf(info, callee);
      if (made) return { kind: "package", ...made };
      if (Node.isPropertyAccessExpression(callee)) {
        // `client.db("shop")` still belongs to the library that made `client`.
        const holder = keptValue(info, callee.getExpression(), depth + 1);
        if (holder?.kind === "package") return holder;
      }
      const symbol = resolveValue(info, callee);
      const home = symbol ? infoOf(symbol) : undefined;
      const fn = symbol && home ? (home.values.get(nameOf(symbol)) ?? home.source.getFunction(nameOf(symbol))) : undefined;
      if (!home || !fn || !(Node.isFunctionDeclaration(fn) || Node.isArrowFunction(fn) || Node.isFunctionExpression(fn))) return null;
      const body = fn.getBody();
      const results = body && Node.isBlock(body) ? body.getDescendantsOfKind(SyntaxKind.ReturnStatement).map((item) => item.getExpression()) : [body];
      return results.map((result) => keptValue(home, result, depth + 1)).find((result) => result !== null && result.kind !== "plain") ?? null;
    }
    if (Node.isBinaryExpression(value) && [SyntaxKind.QuestionQuestionToken, SyntaxKind.BarBarToken].includes(value.getOperatorToken().getKind())) return keptValue(info, value.getLeft(), depth + 1) ?? keptValue(info, value.getRight(), depth + 1);
    if (Node.isConditionalExpression(value)) return keptValue(info, value.getWhenTrue(), depth + 1) ?? keptValue(info, value.getWhenFalse(), depth + 1);
    if (Node.isPropertyAccessExpression(value)) {
      const holder = keptValue(info, value.getExpression(), depth + 1);
      return holder?.kind === "package" ? holder : null;
    }
    const symbol = resolveValue(info, value);
    const home = symbol ? infoOf(symbol) : undefined;
    if (symbol && home?.values.has(nameOf(symbol))) return keptValue(home, home.values.get(nameOf(symbol)), depth + 1);
    const local = Node.isIdentifier(value) ? symbolOf(value)?.getDeclarations()?.[0] : undefined;
    if (local && Node.isVariableDeclaration(local)) return keptValue(info, local.getInitializer(), depth + 1);
    if (local && Node.isParameterDeclaration(local)) {
      const type = heldType(info, local.getTypeNode());
      return type?.kind === "package" ? { kind: "package", pkg: type.pkg, name: type.name } : null;
    }
    return null;
  }
  /** `new Map()`, `document.createElement("a")` and the like: made by the language or the browser, not by the project. */
  function isBuiltIn(node: Node): boolean {
    let value = unwrapExpression(node);
    if (Node.isAwaitExpression(value)) value = unwrapExpression(value.getExpression());
    if (!Node.isCallExpression(value) && !Node.isNewExpression(value)) return false;
    const start = startOf(value.getExpression());
    return Node.isIdentifier(start) && !/^(global|globalThis|require)$/.test(start.getText()) && !symbolOf(start)?.getDeclarations()?.length;
  }

  /** What is kept under a name, when every assignment agrees. */
  function sharedValue(key: string): Kept | null {
    const kept = (sharedValues.get(key) ?? []).filter(({ value }) => !["null", "undefined"].includes(value.getText())).map(({ info, value }) => keptValue(info, value));
    const first = kept[0];
    const same = (item: Kept | null) => item !== null && first !== undefined && first !== null && item.kind === first.kind && (item.kind !== "package" || item.pkg === (first as { pkg: string }).pkg) && (item.kind !== "class" || item.owner === (first as { owner: ClassInfo }).owner);
    return first && kept.every(same) ? first : null;
  }

  const startup = server.startupFiles;
  /** Holds no syntax node: the nodes of a file are released once it has been read. */
  const suspects: { owner: string; at: Place; symbol: string | null; table?: ModelNode; operation?: string; detail: string; kept: Kept | null }[] = [];

  // Phase C: walk every declaration body and record links, each with file:line evidence.
  const edges = new Map<string, Edge>();
  const unknowns: UnknownNote[] = startUnknowns;
  const services = new Map<string, ServiceNode>();
  const modelsByDelegate = new Map<string, ModelNode[]>();
  for (const model of models) {
    const delegate = delegateName(model.name.replace(/ \(.*/, ""));
    (modelsByDelegate.get(delegate) ?? modelsByDelegate.set(delegate, []).get(delegate))?.push(model);
  }
  /** The file that makes the Prisma client, or the one that uses it. */
  function clientFileOf(info: FileInfo, node: Node): string {
    let start = unwrapExpression(node);
    const holder = instanceClass(info, start);
    if (holder) return holder.info.path;
    while (Node.isCallExpression(start) || Node.isPropertyAccessExpression(start)) start = unwrapExpression(start.getExpression());
    const symbol = resolveValue(info, start);
    return symbol ? symbol.slice(0, symbol.lastIndexOf("#")) : info.path;
  }

  /** The table behind `db.user`, where `client` is `db`. */
  function tableOf(delegate: string, info: FileInfo, client: Node): ModelNode | null {
    const candidates = modelsByDelegate.get(delegate) ?? [];
    if (candidates.length < 2) return candidates[0] ?? null;
    const maker = clientFileOf(info, client);
    const generated = [...(infos.get(maker)?.bindings.values() ?? [])].flatMap(({ target }) => (target.type === "package" && target.client !== undefined ? [target.client] : []));
    return context.tableChoice.choose(candidates, [maker, info.path], generated[0]);
  }

  /** A spot in a file, for links recorded after its nodes are gone. */
  interface Place {
    file: string;
    line: number;
    name: string;
  }
  const lineOf = (at: Node | Place) => ("line" in at ? at.line : at.getStartLineNumber());

  function addEdge(from: string, to: string, kind: EdgeKind, state: EdgeState, node: Node | Place, file: string, detail?: string, method?: string) {
    const key = `${from}|${to}|${kind}|${state}|${detail ?? ""}|${method ?? ""}`;
    if (edges.has(key)) return;
    edges.set(key, { from, to, kind, state, evidence: { file, line: lineOf(node) }, ...(detail ? { detail } : {}), ...(method ? { method } : {}) });
  }

  function addUnknown(file: string, owner: string, node: Node | Place, reason: UnknownReason, detail?: string) {
    unknowns.push({ file, owner, line: lineOf(node), reason, ...(detail ? { detail } : {}) });
  }

  /** `name` is what the code imports from the package. `shown` is the word on the cited line, when it differs. */
  function usePackage(pkg: string, from: string, node: Node | Place, file: string, name?: string, shown = name) {
    if (isRegistry(pkg)) addUnknown(file, from, node, "shared-state", REGISTRY_NOTE(pkg));
    if (/^aws-sdk(\/|$)/.test(pkg) && /DynamoDB/.test(infos.get(file)?.source.getFullText() ?? "")) addUnknown(file, from, node, "dynamic-model-access", "Possibly a database call: this file names DynamoDB");
    // A health check of NestJS that asks the database itself.
    if (pkg === "@nestjs/terminus" && /^(TypeOrm|Mongoose|Sequelize|MikroOrm|Prisma)/.test(name ?? "")) addUnknown(file, from, node, "dynamic-model-access", `${name} asks the database whether it answers`);
    const detail = shown === COMMONJS || shown === "default" ? ("line" in node ? node.name : node.getText().match(/^\w+/)?.[0]) : shown;
    const service = serviceFor(pkg, name === COMMONJS ? "default" : name);
    if (service) {
      services.set(service.id, { id: service.id, pkg, label: service.label, category: service.category });
      addEdge(from, service.id, "uses-service", "proven", node, file, detail);
      return;
    }
    const validation = validationFor(pkg);
    if (validation) addEdge(from, validation, "uses-validation", "proven", node, file, detail);
  }

  /**
   * True when the client is handed to code that could query through it unseen:
   * an argument (`createRepository(prisma)`) or an object field (`{ db: prisma }`).
   * A parameter typed as a Prisma client is followed instead, so it is not reported.
   */
  function clientEscapes(info: FileInfo, id: Node): boolean {
    let node: Node = id;
    let parent = node.getParent();
    while (parent && (Node.isParenthesizedExpression(parent) || Node.isAsExpression(parent) || Node.isNonNullExpression(parent) || Node.isSatisfiesExpression(parent))) {
      node = parent;
      parent = node.getParent();
    }
    if (!parent) return false;
    const isField = Node.isShorthandPropertyAssignment(parent) || (Node.isPropertyAssignment(parent) && parent.getInitializer() === node);
    const position = Node.isCallExpression(parent) || Node.isNewExpression(parent) ? parent.getArguments().indexOf(node) : -1;
    if ((!isField && position === -1) || !isPrismaClient(info, id)) return false;
    if (Node.isCallExpression(parent) || Node.isNewExpression(parent)) {
      const target = resolveValue(info, parent.getExpression());
      if (target && clientParameters.has(`${target}:${position}`)) return false;
    }
    return true;
  }

  const asKind = (node: Node): EdgeKind => {
    const parent = node.getParent();
    return parent && Node.isCallExpression(parent) && parent.getExpression() === node ? "calls" : "references";
  };

  /** Where `holder.member` leads: a method here or in a parent, or the class Nest provides instead. */
  function memberTargets(holder: ClassInfo, member: string): { ids: string[]; several: boolean } | null {
    const replacements = [...(server.providers.get(holder.id) ?? [])].filter((id) => id !== holder.id);
    const search = (classId: string) => lineage(classId).find((item) => item.members.has(member))?.id;
    if (replacements.length > 0) {
      const ids = replacements.map(search).filter((id) => id !== undefined).map((id) => `${id}.${member}`);
      if (ids.length > 0) return { ids: [...new Set(ids)], several: new Set(ids).size > 1 };
    }
    const own = search(holder.id);
    return own ? { ids: [`${own}.${member}`], several: false } : null;
  }

  /** Narrows `object.member` to that one member. Null when the whole object is what the code uses. */
  function narrow(symbol: string, id: Node): string[] | null {
    const parent = id.getParent();
    if (!parent || !Node.isPropertyAccessExpression(parent) || parent.getExpression() !== id) return null;
    const member = parent.getName();
    const statics = classById.get(symbol);
    if (statics) {
      const home = lineage(symbol).find((item) => item.statics.has(member));
      return home ? [`${home.id}.${member}`] : null;
    }
    const home = infoOf(symbol);
    const name = nameOf(symbol);
    if (home?.objects.get(name)?.has(member)) return [`${symbol}.${member}`];
    const value = home?.values.get(name);
    const holder = home && value ? instanceClass(home, value) : null;
    const targets = holder ? memberTargets(holder, member) : null;
    if (!targets || targets.several) return null;
    return home?.symbols.has(`${name}.arguments`) ? [...targets.ids, `${symbol}.arguments`] : targets.ids;
  }

  /** Symbols made for local values that a route inside the same function uses. */
  const aroundRegions = new Map<ts.Node, string>();

  const code: AnalysisResult["code"] = new Map();

  function walkOwner(info: FileInfo, ownerName: string, roots: Node[]) {
    /** Code that will be read later, as a symbol of its own. */
    const kept: Node[] = [];
    const owner = `${info.path}#${ownerName}`;
    const file = info.path;
    (code.get(owner) ?? code.set(owner, []).get(owner))?.push(...roots.map((root): CodeRange => [root.getStart(), root.getEnd()]));
    const visit = (node: Node) => {
      if (!claimed.has(node.compilerNode)) visitNode(node);
    };
    const visitNode = (node: Node) => {
      if (Node.isIdentifier(node)) {
        handleIdentifier(node);
      } else if (Node.isPropertyAccessExpression(node)) {
        if (!handleShared(node) || (usesPrisma && isPrismaClient(info, node.getExpression()))) handlePropertyAccess(node);
      } else if (Node.isElementAccessExpression(node)) {
        handleElementAccess(node);
      } else if (Node.isCallExpression(node)) {
        handleShared(node);
        handleCall(node);
        handleLikelyQuery(node);
      } else if (Node.isVariableDeclaration(node)) {
        handleSharedPattern(node);
      } else if (Node.isJsxAttribute(node)) {
        handleJsxAttribute(node);
      } else if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
        handlePathMention(node);
        if (SQL_TEXT.test(node.getLiteralText())) noteHint(node, "SQL text");
      } else if (Node.isTemplateExpression(node)) {
        if (SQL_TEXT.test(`${node.getHead().getLiteralText()}x ${node.getTemplateSpans().map((span) => span.getLiteral().getLiteralText()).join("x ")}`)) noteHint(node, "SQL text");
      } else if (Node.isPropertyAssignment(node) && CONNECTION_FIELD.test(node.getName()) && !Node.isStringLiteral(node.getInitializerOrThrow())) {
        noteHint(node, `the setting ${node.getName()}`);
      }
      node.forEachChild(visit);
    };

    /** Reads `req.app.locals.db.collection("books")`: nothing on this line names the database. */
    function handleShared(node: import("ts-morph").PropertyAccessExpression | import("ts-morph").CallExpression): boolean {
      const key = sharedName(info, node);
      if (!key) return false;
      let outer: Node = node;
      while (outer.getParent() && unwrapExpression(outer.getParentOrThrow()) === unwrapExpression(outer)) outer = outer.getParentOrThrow();
      const parent = outer.getParent();
      if (parent && Node.isBinaryExpression(parent) && parent.getOperatorToken().getKind() === SyntaxKind.EqualsToken && parent.getLeft() === outer) return true;
      let end: Node = outer;
      let member: import("ts-morph").PropertyAccessExpression | undefined;
      for (let next = end.getParent(); next && (Node.isPropertyAccessExpression(next) || Node.isElementAccessExpression(next) || Node.isNonNullExpression(next)) && next.getExpression() === end; next = end.getParent()) {
        if (!member && Node.isPropertyAccessExpression(next)) member = next;
        end = next;
      }
      const around = end.getParent();
      const isCalled = around !== undefined && Node.isCallExpression(around) && around.getExpression() === end;
      const holder = parent && Node.isCallExpression(parent) && parent.getArguments().includes(outer as never) ? startOf(parent.getExpression()).getText() : null;
      // `res.json(req.user)` only sends the value back.
      const isPassed = holder !== null && !/^_?(res|response|next|console|JSON|String|Number|Boolean|Object)$/.test(holder);
      // `const user = req.user`, then `user.save()`.
      const named = parent && Node.isVariableDeclaration(parent) ? parent.getNameNode() : undefined;
      const isUsed =
        named !== undefined &&
        Node.isIdentifier(named) &&
        (parent?.getFirstAncestor((item) => Node.isBlock(item))?.getDescendantsOfKind(SyntaxKind.CallExpression) ?? []).some((call) => {
          const callee = call.getExpression();
          const start = Node.isPropertyAccessExpression(callee) ? startOf(callee) : undefined;
          return start !== undefined && Node.isIdentifier(start) && start.getText() === named.getText() && !PLAIN_METHODS.has((callee as import("ts-morph").PropertyAccessExpression).getName());
        });
      const isNamed = parent !== undefined && (Node.isVariableDeclaration(parent) || Node.isPropertyAssignment(parent) || Node.isReturnStatement(parent));
      noteShared(key, node, isCalled || isUsed, isPassed || isNamed, member);
      return true;
    }

    function noteShared(key: string, node: Node, isCalled: boolean, isHandedOn: boolean, member?: import("ts-morph").PropertyAccessExpression) {
      if (!isCalled && !isHandedOn) return;
      const kept = sharedValue(key);
      if (kept?.kind === "plain") return;
      const at = member?.getNameNode() ?? node;
      if (kept?.kind === "package" && PRISMA_PACKAGE.test(kept.pkg)) {
        // Each query on it is read where it is written. Only handing it on loses track of it.
        if (isHandedOn) addUnknown(file, owner, node, "client-passed", "The database client is passed on here, and what receives it is not followed");
        return;
      }
      if (kept?.kind === "package") {
        usePackage(kept.pkg, owner, at, file, kept.name, member?.getName() ?? key.match(/\w+(?="?\)?$)/)?.[0]);
        return;
      }
      const targets = kept?.kind === "class" && member && isCalled ? memberTargets(kept.owner, member.getName()) : null;
      if (targets && !targets.several) {
        for (const id of targets.ids) addEdge(owner, id, "calls", "proven", at, file, member?.getName());
        return;
      }
      if (isCalled || DATABASE_NAME.test(key.replace(/"?\)?$/, "")) || (key.startsWith("app.locals") && isHandedOn)) addUnknown(file, owner, node, "shared-state", SHARED_STATE(key));
    }

    /** `const { db } = req.app.locals` and `const { db } = req`. */
    function handleSharedPattern(declaration: import("ts-morph").VariableDeclaration) {
      const pattern = declaration.getNameNode();
      const source = unwrapped(declaration.getInitializer());
      if (!source || !Node.isObjectBindingPattern(pattern)) return;
      const locals = localsOf(info, source) ?? (isRequest(source) ? "req" : null);
      if (!locals) return;
      for (const element of pattern.getElements()) {
        const name = element.getPropertyNameNode()?.getText() ?? element.getName();
        if (locals === "req" && REQUEST_MEMBERS.has(name)) continue;
        noteShared(`${locals}.${name}`, element, false, true);
      }
    }

    /** `db.collection("books").findOne()`, where `db` is a parameter: the caller decides what it is. */
    function handleLikelyQuery(call: import("ts-morph").CallExpression) {
      const callee = call.getExpression();
      if (!Node.isPropertyAccessExpression(callee)) return;
      const start = startOf(callee.getExpression());
      noteSuspect(callee, start);
      // `R.findOne("user")`, from a library that is not in the list of databases.
      const library = Node.isIdentifier(start) ? bindingForIdentifier(info, start)?.target : undefined;
      if (library?.type === "package" && DATABASE_CALLS.has(callee.getName()) && !serviceFor(library.pkg) && !PRISMA_PACKAGE.test(library.pkg) && !NOT_DATABASES.test(library.pkg)) {
        addUnknown(file, owner, call, "dynamic-model-access", `Possibly a database call: ${library.pkg} is not a library the scan knows`);
      }
      if (!isParameter(start) || isRequest(start)) return;
      const declaration = symbolOf(start as Identifier)?.getDeclarations()?.[0];
      const type = declaration && Node.isParameterDeclaration(declaration) ? heldType(info, declaration.getTypeNode()) : null;
      if (type?.kind === "package") {
        usePackage(type.pkg, owner, callee.getNameNode(), file, type.name, callee.getName());
        return;
      }
      if (declaration && isChosenByCaller(callee, declaration, type)) {
        addUnknown(file, owner, call, "injected-dependency", `What ${start.getText()} is depends on the caller, so ${callee.getName()} was not followed`);
        return;
      }
      if (type?.kind === "class" || !DATABASE_CALLS.has(callee.getName())) return;
      if ((usesPrisma && isPrismaClient(info, start)) || modelOf(info, callee.getExpression())) return;
      addUnknown(file, owner, call, "dynamic-model-access", `Possibly a database call: what ${start.getText()} is could not be settled`);
    }

    /** `(store) => router.get("/", () => store.load())`: the route is written here, and what it calls is given from outside. */
    function isChosenByCaller(callee: import("ts-morph").PropertyAccessExpression, declaration: Node, type: ReturnType<typeof heldType>): boolean {
      const name = callee.getName();
      if (type?.kind === "class") {
        const declared = classById.get(type.id)?.node.getInstanceMethod(name);
        return declared !== undefined && !declared.getBody() && declared.isAbstract();
      }
      if (PLAIN_METHODS.has(name) || LOG_METHODS.has(name) || DATABASE_CALLS.has(name)) return false;
      const giver = declaration.getFirstAncestor((node) => isAnyFunction(node));
      if (!giver || callee.getFirstAncestor((node) => isAnyFunction(node)) === giver) return false;
      // In `users.map((user) => ...)`, the value comes from the line itself.
      const place = giver.getParent();
      return !(place && (Node.isCallExpression(place) || Node.isNewExpression(place)));
    }

    /** Something a path without a database would have no use for. */
    function noteHint(node: Node, detail: string) {
      // The text of a seed or of an article is only text. Code hands a query to something.
      const isGiven = node.getFirstAncestor((ancestor) => Node.isCallExpression(ancestor) || Node.isNewExpression(ancestor) || Node.isTaggedTemplateExpression(ancestor) || Node.isFunctionDeclaration(ancestor) || Node.isArrowFunction(ancestor));
      if (detail === "SQL text" && !(isGiven && (Node.isCallExpression(isGiven) || Node.isNewExpression(isGiven)))) return;
      suspects.push({ owner, at: { file, line: node.getStartLineNumber(), name: detail }, kept: null, symbol: null, detail });
    }

    /**
     * A last check, for code that looks like it reaches a database through something the scan did not identify.
     * Whether it matters is decided at the end, once it is known what each symbol reaches.
     */
    function noteSuspect(callee: import("ts-morph").PropertyAccessExpression, start: Node) {
      const object = unwrapExpression(callee.getExpression());
      const table = Node.isPropertyAccessExpression(object) ? (tableOf(object.getName(), info, object.getExpression()) ?? undefined) : undefined;
      const isPrismaShape = table !== undefined && operationKind(callee.getName()) !== null;
      const names: string[] = [];
      for (let current: Node = object; ; ) {
        if (Node.isPropertyAccessExpression(current)) names.push(current.getName());
        else if (Node.isIdentifier(current)) names.push(current.getText());
        if (!Node.isPropertyAccessExpression(current) && !Node.isElementAccessExpression(current) && !Node.isCallExpression(current)) break;
        current = unwrapExpression(current.getExpression());
      }
      const handle = names.find((name) => DATABASE_HANDLE.test(name));
      if (!isPrismaShape && !handle) return;
      if (resolveValue(info, callee)) return; // `db.ping()`, where `db` is a module of the project.
      const binding = Node.isIdentifier(start) ? bindingForIdentifier(info, start) : null;
      if (binding?.target.type === "package" || binding?.target.type === "unresolved") return;
      const top = Node.isIdentifier(start) ? topLevelNameForIdentifier(info, start) : null;
      const symbol = binding?.target.type === "file" ? (resolveExport(binding.target.file, binding.importedName) ?? `${binding.target.file}#${MODULE_SYMBOL}`) : top ? `${file}#${top}` : null;
      const local = Node.isIdentifier(start) ? symbolOf(start)?.getDeclarations()?.[0] : undefined;
      const held = local && Node.isVariableDeclaration(local) ? unwrapped(local.getInitializer()) : undefined;
      // `const db = { books: [] }` is written right here.
      if (held && (Node.isObjectLiteralExpression(held) || Node.isArrayLiteralExpression(held) || isBuiltIn(held))) return;
      suspects.push({ owner, at: { file, line: callee.getStartLineNumber(), name: callee.getName() }, kept: keptValue(info, start), symbol, ...(isPrismaShape && table ? { table, operation: callee.getName() } : {}), detail: handle ?? (object as import("ts-morph").PropertyAccessExpression).getName() });
    }

    function handleIdentifier(id: Identifier) {
      if (isTypePosition(id)) return;
      if (usesPrisma && clientEscapes(info, id)) addUnknown(file, owner, id, "client-passed", "The database client is passed on here, and what receives it is not followed");
      const binding = bindingForIdentifier(info, id);
      if (binding) {
        if (binding.typeOnly) return;
        const usage = classifyUsage(id);
        if (!usage) return;
        const parent = id.getParentOrThrow();
        if (Node.isImportSpecifier(parent) || Node.isImportClause(parent) || Node.isNamespaceImport(parent)) return;
        if (binding.target.type === "package") {
          usePackage(binding.target.pkg, owner, id, file, binding.importedName === "*" ? undefined : binding.importedName);
          return;
        }
        // The import itself belongs to the file. What uses it must say so too, since a startup file is not part of a request.
        if (binding.target.type === "unresolved" && startup.has(file)) addUnknown(file, owner, id, "unresolved-import", binding.target.specifier);
        if (binding.target.type !== "file") return;
        const followed = followObject(binding.target.file, binding.importedName, id);
        if (followed && "file" in followed) {
          // The whole object is handed on, so any of its exports may be used.
          addEdge(owner, `${followed.file}#${MODULE_SYMBOL}`, usage, "proven", id, file);
          const held = infos.get(followed.file);
          for (const name of binding.target.file === followed.file && binding.importedName === "default" ? [] : (held?.exports.keys() ?? [])) {
            const target = resolveExport(followed.file, name);
            if (target && target !== owner) addEdge(owner, target, "references", "proven", id, file);
          }
          return;
        }
        const resolved = followed ? followed.symbol : resolveExport(binding.target.file, binding.importedName);
        const node = followed ? followed.node : id;
        const used = followed ? (classifyMember(node) ?? usage) : usage;
        const detail = binding.importedName === "*" || binding.importedName === COMMONJS ? id.getText() : binding.importedName;
        const targets = resolved ? (narrow(resolved, node) ?? [resolved]) : [`${binding.target.file}#${MODULE_SYMBOL}`];
        if (!resolved && binding.importedName !== "*" && binding.importedName !== COMMONJS) addUnknown(file, owner, id, "unresolved-import", `${binding.importedName} was not found in ${binding.target.file}`);
        if (resolved && linkConstructor(resolved, node)) return;
        for (const target of targets) if (target !== owner) addEdge(owner, target, used, "proven", Node.isPropertyAccessExpression(node) ? node.getNameNode() : id, file, Node.isPropertyAccessExpression(node) ? node.getName() : detail);
        return;
      }
      const top = topLevelNameForIdentifier(info, id);
      if (top && top !== ownerName && !linkConstructor(`${file}#${top}`, id)) {
        const usage = classifyUsage(id);
        const precise = usage ? narrow(`${file}#${top}`, id) : null;
        if (usage && precise) for (const target of precise) if (target !== owner) addEdge(owner, target, usage, "proven", id, file);
        if (usage && !precise) addEdge(owner, `${file}#${top}`, usage, "proven", id, file);
      }
      if (!top) linkAround(id);
    }

    /**
     * `store` in `function build(config) { const store = make(config); router.get("/", () => store.list()); }`.
     * The route is a piece of code of its own, and what the function around it prepares counts for it too.
     */
    function linkAround(id: Identifier) {
      const parent = id.getParent();
      if (!parent || (Node.isPropertyAccessExpression(parent) && parent.getNameNode() === id) || Node.isPropertyAssignment(parent) && parent.getNameNode() === id) return;
      const symbol = Node.isShorthandPropertyAssignment(parent) ? parent.getValueSymbol() : symbolOf(id);
      const declaration = symbol?.getDeclarations()?.[0];
      if (!declaration || declaration.getSourceFile() !== info.source) return;
      if (roots.some((root) => root.getPos() <= declaration.getPos() && declaration.getEnd() <= root.getEnd())) return;
      const held = Node.isBindingElement(declaration) ? declaration.getFirstAncestor((node) => Node.isVariableDeclaration(node) || Node.isParameterDeclaration(node)) : declaration;
      const usage = classifyUsage(id);
      if (!held || !usage) return;

      let nodes: Node[] = [];
      if (Node.isParameterDeclaration(held)) {
        const fn = held.getParent();
        const call = fn?.getParent();
        const callee = call && Node.isCallExpression(call) ? call.getExpression() : undefined;
        // `handlers.forEach((item) => app.get(item.path, item.run))`: each item comes from the list.
        if (callee && Node.isPropertyAccessExpression(callee) && ["forEach", "map", "reduce", "filter", "flatMap", "then"].includes(callee.getName())) nodes = [callee.getExpression()];
        else {
          noteGiven(id, held);
          return;
        }
      } else if (Node.isVariableDeclaration(held)) {
        // `const app = await NestFactory.create(AppModule)`: using the app is not using everything its modules hold.
        if (isServerApp(held.getInitializer())) return;
        const loop = held.getParent()?.getParent();
        const first = held.getInitializer() ?? (loop && (Node.isForOfStatement(loop) || Node.isForInStatement(loop)) ? loop.getExpression() : undefined);
        const body = held.getFirstAncestor((node) => isAnyFunction(node));
        const later = held.getVariableStatement()?.getDeclarationKind() === "const" ? [] : (body?.getDescendantsOfKind(SyntaxKind.BinaryExpression) ?? []).filter((item) => item.getOperatorToken().getKind() === SyntaxKind.EqualsToken && item.getLeft().getText() === id.getText()).map((item) => item.getRight());
        nodes = [...(first ? [first] : []), ...later];
      } else if (Node.isFunctionDeclaration(held) || Node.isClassDeclaration(held)) nodes = [held];
      if (nodes.length === 0) return;
      let region = aroundRegions.get(held.compilerNode);
      if (!region) {
        region = `${id.getText()} (line ${held.getStartLineNumber()})`;
        aroundRegions.set(held.compilerNode, region);
        addSymbol(info, region, held.getStartLineNumber(), false);
        // The code stays part of the function around it, which runs it as well.
        regions.push({ info, name: region, nodes });
        kept.push(...nodes);
      }
      if (region !== ownerName) addEdge(owner, `${file}#${region}`, usage, "proven", id, file, id.getText());
    }

    function isServerApp(value: Node | undefined): boolean {
      let made = value ? unwrapExpression(value) : undefined;
      if (made && Node.isAwaitExpression(made)) made = unwrapExpression(made.getExpression());
      const callee = made && Node.isCallExpression(made) ? unwrapExpression(made.getExpression()) : undefined;
      const maker = callee && Node.isPropertyAccessExpression(callee) ? callee.getExpression() : callee;
      return maker !== undefined && /^(@nestjs\/core|express|fastify)$/.test(packageOf(info, maker)?.pkg ?? "");
    }

    /** A handler that the function around receives, as in `(users) => router.get("/", users.list)`, or calls directly. */
    function noteGiven(id: Identifier, parameter: import("ts-morph").ParameterDeclaration) {
      if (isExpressApp(info, id) || isRequest(id)) return;
      const type = heldType(info, parameter.getTypeNode());
      if (type?.kind === "class" || type?.kind === "package") return;
      let chain: Node = id;
      while (Node.isPropertyAccessExpression(chain.getParent()) && (chain.getParent() as import("ts-morph").PropertyAccessExpression).getExpression() === chain) chain = chain.getParentOrThrow();
      const place = chain.getParent();
      const isCalled = chain === id && place !== undefined && Node.isCallExpression(place) && place.getExpression() === chain;
      // `wrap(users.list)`, with a function of the project around it.
      const isWrapped = place !== undefined && Node.isCallExpression(place) && place.getExpression() !== chain && roots.includes(place) && packageOf(info, place.getExpression()) === null;
      if (isCalled || isWrapped || roots.includes(chain)) addUnknown(file, owner, id, "injected-dependency", `What ${id.getText()} is depends on the caller, so ${chain.getText().slice(0, 60).replace(/\s+/g, " ")} was not followed`);
    }

    /**
     * `new Reader(db).all()`, or a local `reader` the code only ever uses as `reader.something`:
     * building it runs the constructor, and each method is linked where it is called.
     */
    function linkConstructor(symbol: string, id: Node): boolean {
      const made = id.getParent();
      if (!classById.has(symbol) || !made || !Node.isNewExpression(made) || made.getExpression() !== id) return false;
      let outer: Node = made;
      while (outer.getParent() && (Node.isParenthesizedExpression(outer.getParentOrThrow()) || Node.isAsExpression(outer.getParentOrThrow()))) outer = outer.getParentOrThrow();
      const parent = outer.getParent();
      const direct = parent !== undefined && Node.isPropertyAccessExpression(parent) && parent.getExpression() === outer;
      if (!direct) {
        const name = parent && Node.isVariableDeclaration(parent) ? parent.getNameNode() : undefined;
        const body = parent?.getFirstAncestor((ancestor) => Node.isArrowFunction(ancestor) || Node.isFunctionDeclaration(ancestor) || Node.isFunctionExpression(ancestor) || Node.isMethodDeclaration(ancestor));
        if (!name || !Node.isIdentifier(name) || !body) return false;
        const followed = body.getDescendantsOfKind(SyntaxKind.Identifier).every((other) => {
          if (other === name || other.getText() !== name.getText()) return true;
          const use = other.getParent();
          return use !== undefined && Node.isPropertyAccessExpression(use);
        });
        if (!followed) return false;
      }
      const builder = lineage(symbol).find((item) => item.info.symbols.has(`${item.name}.constructor`));
      if (builder) addEdge(owner, `${builder.id}.constructor`, "instantiates", "proven", id, file, nameOf(symbol));
      // A class that extends a library one may reach it from its parent's own methods.
      const base = packageBase(symbol);
      if (base) usePackage(base.pkg, owner, id, file, base.name, nameOf(symbol));
      return true;
    }

    function handlePropertyAccess(access: import("ts-morph").PropertyAccessExpression) {
      const object = unwrapExpression(access.getExpression());
      const name = access.getName();
      // process.env.NAME and import.meta.env.NAME. Only the name is kept, never a value.
      const objectText = object.getText();
      if (objectText === "process.env" || objectText === "import.meta.env") {
        addEdge(owner, `env:${name}`, "reads-env", "proven", access, file);
        return;
      }
      if (usesPrisma && clientEscapes(info, access)) addUnknown(file, owner, access, "client-passed", "The database client is passed on here, and what receives it is not followed");
      if (!usesPrisma || !isPrismaClient(info, object)) {
        handleMember(access, object, name);
        return;
      }
      if (RAW_SQL.has(name)) {
        addEdge(owner, "database:raw", "raw-sql", "proven", access, file, name);
        addUnknown(file, owner, access, "raw-sql", "Tables touched by raw SQL are not analysed");
        return;
      }
      if (name.startsWith("$")) return;
      const candidates = modelsByDelegate.get(name) ?? [];
      const model = tableOf(name, info, object);
      const holder = model ? null : instanceClass(info, object);
      if (holder && memberTargets(holder, name)) {
        handleMember(access, object, name);
        return;
      }
      if (!model) {
        addUnknown(file, owner, access, "unknown-model", candidates.length > 1 ? `Several schemas have a table called ${name}, and which one this is could not be settled` : name);
        return;
      }
      const parent = access.getParent();
      if (Node.isPropertyAccessExpression(parent) && parent.getExpression() === access) {
        const operation = parent.getName();
        const kind = operationKind(operation);
        if (kind) addEdge(owner, model.id, kind === "read" ? "reads-model" : "writes-model", "proven", access, file, operation);
        else addUnknown(file, owner, access, "dynamic-model-access", `${model.name}.${operation}`);
      } else {
        addUnknown(file, owner, access, "dynamic-model-access", model.name);
      }
    }

    /** `this.users.find()`, `repository.save()` and `User.findById()`. */
    function handleMember(access: import("ts-morph").PropertyAccessExpression, object: Node, name: string) {
      const parent = access.getParent();
      const isCall = parent !== undefined && Node.isCallExpression(parent) && parent.getExpression() === access;
      if (isCall && isRegistry(METRICS_PACKAGE, name)) {
        // `register.metrics()`, with the register imported here or kept in another file.
        let start: Node = object;
        while (Node.isPropertyAccessExpression(start)) start = start.getExpression();
        const symbol = resolveValue(info, start);
        const isMetrics = [info, symbol ? infoOf(symbol) : undefined].some((home) => [...(home?.bindings.values() ?? [])].some((binding) => binding.target.type === "package" && binding.target.pkg === METRICS_PACKAGE));
        if (isMetrics) addUnknown(file, owner, access, "shared-state", REGISTRY_NOTE(METRICS_PACKAGE));
      }
      if (isCall && modelsBySymbol.size > 0) {
        const held = modelOf(info, object);
        if (held) {
          let operation = name;
          // A query builder reads, unless the next call says otherwise.
          const next = parent.getParent();
          if (name === "createQueryBuilder" && next && Node.isPropertyAccessExpression(next) && ["delete", "update", "insert", "softDelete"].includes(next.getName())) operation = next.getName();
          const kind = ormOperation(held.flavour, operation);
          if (kind === "read" || kind === "write") addEdge(owner, held.model.id, kind === "read" ? "reads-model" : "writes-model", "proven", access.getNameNode(), file, name);
          if (kind === "read" || kind === "write" || kind === "inert") return;
          const holder = instanceClass(info, object);
          if (!holder || !memberTargets(holder, name)) addUnknown(file, owner, access, "dynamic-model-access", `${held.model.name}.${name}`);
        } else if (DOCUMENT_WRITES.has(name)) {
          const model = documentOf(info, object);
          if (model) addEdge(owner, model.id, "writes-model", "proven", access.getNameNode(), file, name);
        }
      }
      const self = selfOf(object);
      if (self) {
        handleSelf(access, self, name, isCall);
        return;
      }
      if (Node.isPropertyAccessExpression(object) && isCall && handleKept(access, object, name)) return;
      if (classById.size === 0) return;
      // Top-level names are narrowed where the identifier itself is read.
      const isProperty = Node.isPropertyAccessExpression(object) && Node.isThisExpression(object.getExpression());
      if (!isProperty && !Node.isNewExpression(object) && !(Node.isIdentifier(object) && !resolveValue(info, object))) return;
      const around = isProperty ? enclosingClass(object, info) : null;
      const held = around && Node.isPropertyAccessExpression(object) ? lineage(around.id).map((item) => classProperty(item, object.getName())).find((item) => item !== null) : undefined;
      const token = held?.injected?.argument && around ? (resolveValue(around.info, held.injected.argument) ?? `token:${constString(around.info, held.injected.argument) ?? ""}`) : null;
      const provided = token ? [...(server.providers.get(token) ?? [])] : [];
      const holder = provided.length === 1 ? (classById.get(provided[0] as string) ?? null) : instanceClass(info, object);
      if (holder) {
        const targets = memberTargets(holder, name);
        if (targets?.several) {
          for (const id of targets.ids) addEdge(owner, id, asKind(access), "unknown", access.getNameNode(), file, name);
          addUnknown(file, owner, access, "injected-dependency", `${holder.name} has several implementations, and which one runs is decided at startup`);
        } else if (targets) {
          for (const id of targets.ids) addEdge(owner, id, asKind(access), "proven", access.getNameNode(), file, name);
        } else if (isCall) {
          const base = packageBase(holder.id);
          if (holder.node.getInstanceMethod(name)) addUnknown(file, owner, access, "injected-dependency", `No class that provides ${holder.name} was found`);
          else if (base) usePackage(base.pkg, owner, access.getNameNode(), file, base.name, name);
          addEdge(owner, holder.id, "references", "proven", access, file);
        }
        return;
      }
      if (held?.type?.kind === "package") usePackage(held.type.pkg, owner, access.getNameNode(), file, held.type.name, name);
      else if (isCall && (held?.type?.kind === "unresolved" || (held?.injected && held.type === null))) {
        // Built-in types such as Map have no declaration here, so only the project's own interfaces are reported.
        const declared = held.type?.kind === "unresolved" ? isProjectType(around as ClassInfo, held.type.name) : true;
        if (declared) addUnknown(file, owner, access, "injected-dependency", `What provides ${held.type?.kind === "unresolved" ? held.type.name : "this dependency"} was not found`);
      }
    }

    /** `this`, `super`, or a name that only stands for `this`. */
    function selfOf(object: Node): Node | null {
      if (Node.isThisExpression(object) || Node.isSuperExpression(object)) return object;
      const declaration = Node.isIdentifier(object) ? symbolOf(object)?.getDeclarations()?.[0] : undefined;
      const value = declaration && Node.isVariableDeclaration(declaration) ? unwrapped(declaration.getInitializer()) : undefined;
      return value && Node.isThisExpression(value) ? value : null;
    }

    /** The object `this` stands for, when the function around is written inside one: `{ all() { return this.get(); } }`. */
    function objectAround(self: Node): { literal: import("ts-morph").ObjectLiteralExpression; name: string | undefined } | null {
      const body = self.getFirstAncestor((node) => isAnyFunction(node) && !Node.isArrowFunction(node));
      const literal = Node.isMethodDeclaration(body) || Node.isGetAccessorDeclaration(body) || Node.isSetAccessorDeclaration(body) ? body.getParent() : Node.isPropertyAssignment(body?.getParent()) ? body?.getParent()?.getParent() : undefined;
      if (!literal || !Node.isObjectLiteralExpression(literal)) return null;
      return { literal, name: [...info.objects].find(([, members]) => [...members.values()].includes(body as Node))?.[0] };
    }

    /** `this.get()`: a method of the same class or of the same object, or of a parent with `super`. */
    function handleSelf(access: import("ts-morph").PropertyAccessExpression, self: Node, name: string, isCall: boolean) {
      const link = (target: string) => {
        if (target !== owner) addEdge(owner, target, asKind(access), "proven", access.getNameNode(), file, name);
      };
      const missing = () => {
        if (isCall && !PLAIN_METHODS.has(name) && !LOG_METHODS.has(name)) addUnknown(file, owner, access, "injected-dependency", `Where this.${name} is written was not found`);
      };
      const object = objectAround(self);
      if (object) {
        if (object.name && info.objects.get(object.name)?.has(name)) link(`${file}#${object.name}.${name}`);
        else if (!object.literal.getProperty(name)) missing();
        else if (object.name) link(`${file}#${object.name}`);
        return;
      }
      const home = enclosingClass(self, info);
      if (!home) {
        missing();
        return;
      }
      const made = access.getParent();
      if (made && Node.isNewExpression(made) && made.getExpression() === access) {
        const type = lineage(home.id).map((item) => classProperty(item, name)).find((item) => item !== null)?.type;
        if (type?.kind === "package") usePackage(type.pkg, owner, access.getNameNode(), file, type.name, name);
        return;
      }
      const isParent = Node.isSuperExpression(self);
      const found = lineage(home.id).slice(isParent ? 1 : 0).find((item) => item.members.has(name));
      if (found) {
        link(`${found.id}.${name}`);
        return;
      }
      if (!isCall) return;
      const base = packageBase(home.id);
      if (base) {
        usePackage(base.pkg, owner, access.getNameNode(), file, base.name, name);
        return;
      }
      // A class such as Error or HTMLElement comes with the language or the browser.
      const top = unwrapped(baseOf(lineage(home.id).at(-1) as ClassInfo));
      if (top && Node.isIdentifier(top) && !symbolOf(top)?.getDeclarations()?.length) return;
      const kept = lineage(home.id).map((item) => classProperty(item, name)).find((item) => item !== null);
      // `this.load = wrap(load)` was read with the rest of the constructor.
      if (!kept?.value) missing();
    }

    /** `this.store.load()`, where what is kept in `this.store` was given from outside, or is nowhere to be seen. */
    function handleKept(access: import("ts-morph").PropertyAccessExpression, object: import("ts-morph").PropertyAccessExpression, name: string): boolean {
      const self = selfOf(unwrapExpression(object.getExpression()));
      if (!self || PLAIN_METHODS.has(name) || LOG_METHODS.has(name)) return false;
      const around = objectAround(self);
      if (around) {
        if (around.literal.getProperty(object.getName())) return false;
      } else {
        const home = enclosingClass(self, info);
        if (home) {
          if (lineage(home.id).some((item) => item.members.has(object.getName())) || packageBase(home.id)) return false;
          const kept = lineage(home.id).map((item) => ({ item, held: classProperty(item, object.getName()) })).find(({ held }) => held !== null);
          // With a type, what is known of it decides.
          if (!kept || kept.held?.type || kept.held?.value || kept.held?.injected || !/\.[cm]?jsx?$/.test(kept.item.info.path)) return false;
        }
      }
      addUnknown(file, owner, access, "injected-dependency", `What this.${object.getName()} is depends on the caller, so ${name} was not followed`);
      return true;
    }

    function isProjectType(home: ClassInfo, name: string): boolean {
      const first = name.split(".")[0] as string;
      if (home.info.source.getInterface(first) || home.info.source.getTypeAlias(first)) return true;
      return [...home.info.bindings.values()].some((binding) => binding.target.type === "file" && bindingLocalName(home.info, binding) === first);
    }

    function handleElementAccess(access: import("ts-morph").ElementAccessExpression) {
      const object = unwrapExpression(access.getExpression());
      if (object.getText() === "process.env") {
        const argument = access.getArgumentExpression();
        if (argument && (Node.isStringLiteral(argument) || Node.isNoSubstitutionTemplateLiteral(argument))) addEdge(owner, `env:${argument.getLiteralText()}`, "reads-env", "proven", access, file);
        return;
      }
      if (usesPrisma && isPrismaClient(info, object)) addUnknown(file, owner, access, "dynamic-model-access");
    }

    function handleCall(call: import("ts-morph").CallExpression) {
      const callee = call.getExpression();
      const firstArgument = call.getArguments()[0];

      // import("./x") and require("./x")
      const isDynamicImport = callee.getKind() === SyntaxKind.ImportKeyword;
      // In JavaScript files TypeScript gives `require` a synthetic symbol with no declaration.
      const isRequire = Node.isIdentifier(callee) && callee.getText() === "require" && !callee.getSymbol()?.getDeclarations()?.length;
      if (isDynamicImport || isRequire) {
        const pattern = firstArgument ? staticPattern(firstArgument) : null;
        if (!pattern?.literal) {
          addUnknown(file, owner, call, "dynamic-import");
          return;
        }
        const target = resolveSpecifier(pattern.text, file);
        if (target.type === "file") {
          importGraph.get(file)?.add(target.file);
          const targetInfo = infos.get(target.file);
          const hasDefault = targetInfo?.exports.has("default");
          if (boundLoads.has(call.compilerNode)) {
            addEdge(owner, `${target.file}#${MODULE_SYMBOL}`, "dynamic-import", "proven", call, file);
            return;
          }
          const destinations = hasDefault ? ["default"] : [...(targetInfo?.exports.keys() ?? [])];
          if (destinations.length === 0) addEdge(owner, `${target.file}#${MODULE_SYMBOL}`, "dynamic-import", "proven", call, file);
          for (const name of destinations) addEdge(owner, resolveExport(target.file, name) ?? `${target.file}#${MODULE_SYMBOL}`, "dynamic-import", "proven", call, file, name);
        } else if (target.type === "package") {
          usePackage(target.pkg, owner, call, file);
        } else if (target.type === "unresolved") {
          addUnknown(file, owner, call, "unresolved-import", target.specifier);
        }
        return;
      }

      // fetch(...) and axios
      const isGlobalFetch = Node.isIdentifier(callee) && callee.getText() === "fetch" && !callee.getSymbol()?.getDeclarations().length;
      let isAxios = false;
      if (Node.isIdentifier(callee)) isAxios = bindingForIdentifier(info, callee)?.target.type === "package" && (bindingForIdentifier(info, callee)?.target as { pkg: string }).pkg === "axios";
      if (Node.isPropertyAccessExpression(callee) && Node.isIdentifier(callee.getExpression())) {
        const binding = bindingForIdentifier(info, callee.getExpression() as Identifier);
        isAxios = binding?.target.type === "package" && binding.target.pkg === "axios" && ["get", "post", "put", "patch", "delete", "request"].includes(callee.getName());
      }
      if (isGlobalFetch || isAxios) {
        const shorthand = Node.isPropertyAccessExpression(callee) && callee.getName() !== "request" ? callee.getName().toUpperCase() : undefined;
        handleUrl(call, firstArgument, "fetches-route", shorthand ?? methodFromOptions(call.getArguments()[1]));
        return;
      }

      // router.push("/x"), redirect("/x")
      if (Node.isPropertyAccessExpression(callee) && ["push", "replace", "prefetch"].includes(callee.getName()) && /router$/i.test(callee.getExpression().getText())) {
        handleNavigation(call, firstArgument);
      } else if (Node.isIdentifier(callee) && ["redirect", "permanentRedirect"].includes(callee.getText())) {
        const binding = bindingForIdentifier(info, callee);
        if (binding?.target.type === "package" && binding.target.pkg === "next/navigation") handleNavigation(call, firstArgument);
      }
    }

    function handleUrl(call: Node, argument: Node | undefined, kind: "fetches-route", method: string | undefined) {
      const pattern = argument ? staticPattern(argument) : null;
      if (!pattern) {
        addUnknown(file, owner, call, "dynamic-url");
        return;
      }
      const host = externalHost(pattern.text);
      if (host) {
        addEdge(owner, `external:${host}`, "fetches-external", "proven", call, file);
        return;
      }
      if (pattern.literal && pattern.text.startsWith("/")) {
        const matches = matchRoutes(sanitiseUrlPattern(pattern.text), method, file);
        for (const { route, state } of matches) addEdge(owner, route.id, kind, state, call, file, sanitiseUrlPattern(pattern.text), method);
        const refused = matches.find((match) => !match.isAnswered)?.route;
        if (refused) addUnknown(file, owner, call, "dynamic-url", `${method} ${sanitiseUrlPattern(pattern.text)} matches a route that only answers ${refused.methods.join(", ") || "GET"}`);
        if (matches.length === 0) addUnknown(file, owner, call, "dynamic-url", `No route matches ${sanitiseUrlPattern(pattern.text)}`);
        return;
      }
      const candidates = matchRoutePattern(pattern.text);
      for (const route of candidates) addEdge(owner, route.id, kind, "unknown", call, file, sanitiseUrlPattern(pattern.text), method);
      addUnknown(file, owner, call, "dynamic-url", sanitiseUrlPattern(pattern.text));
    }

    function handleNavigation(node: Node, argument: Node | undefined) {
      const pattern = argument ? staticPattern(argument) : null;
      if (!pattern) {
        addUnknown(file, owner, node, "dynamic-navigation");
        return;
      }
      if (pattern.literal) {
        if (!pattern.text.startsWith("/")) return;
        const clean = sanitiseUrlPattern(pattern.text);
        for (const { route, state } of matchRoutes(clean, "GET", file)) addEdge(owner, route.id, "links-to-route", state, node, file, clean, "GET");
        return;
      }
      const candidates = matchRoutePattern(pattern.text);
      for (const route of candidates) addEdge(owner, route.id, "links-to-route", "unknown", node, file, sanitiseUrlPattern(pattern.text), "GET");
      if (candidates.length === 0 && pattern.text.startsWith("*")) addUnknown(file, owner, node, "dynamic-navigation", sanitiseUrlPattern(pattern.text));
    }

    function handleJsxAttribute(attribute: import("ts-morph").JsxAttribute) {
      if (attribute.getNameNode().getText() !== "href") return;
      const element = attribute.getParent()?.getParent();
      if (!element || !(Node.isJsxOpeningElement(element) || Node.isJsxSelfClosingElement(element))) return;
      const tag = element.getTagNameNode().getText();
      if (tag !== "Link" && tag !== "a") return;
      const initializer = attribute.getInitializer();
      if (!initializer) return;
      if (Node.isStringLiteral(initializer)) {
        handleNavigation(attribute, initializer);
      } else if (Node.isJsxExpression(initializer)) {
        const expression = initializer.getExpression();
        if (expression && (staticPattern(expression) !== null)) handleNavigation(attribute, expression);
      }
    }

    function handlePathMention(literal: import("ts-morph").StringLiteral | import("ts-morph").NoSubstitutionTemplateLiteral) {
      const text = literal.getLiteralText();
      if (!text.startsWith("/") || text.length > 200 || /\s/.test(text)) return;
      const parent = literal.getParent();
      // Already handled precisely, or part of an import.
      if (Node.isImportDeclaration(parent) || Node.isExportDeclaration(parent)) return;
      const attribute = Node.isJsxAttribute(parent) ? parent : Node.isJsxExpression(parent) && Node.isJsxAttribute(parent.getParent()) ? parent.getParent() : null;
      if (attribute && Node.isJsxAttribute(attribute) && attribute.getNameNode().getText() === "href") {
        const element = attribute.getParent()?.getParent();
        const tag = element && (Node.isJsxOpeningElement(element) || Node.isJsxSelfClosingElement(element)) ? element.getTagNameNode().getText() : "";
        if (tag === "Link" || tag === "a") return; // Already recorded as a proven link.
      }
      if (Node.isCallExpression(parent)) {
        const callee = parent.getExpression();
        const name = Node.isPropertyAccessExpression(callee) ? callee.getName() : callee.getText();
        if (["fetch", "redirect", "permanentRedirect", "push", "replace", "prefetch", "require", "get", "post", "put", "patch", "delete"].includes(name)) return;
      }
      for (const { route } of matchRoutes(sanitiseUrlPattern(text), undefined, file)) {
        if (route.file === file) continue;
        const kind: EdgeKind = route.kind === "api" ? "fetches-route" : "links-to-route";
        addEdge(owner, route.id, kind, "unknown", literal, file, sanitiseUrlPattern(text));
      }
    }

    project.forgetNodesCreatedInBlock((remember) => {
      for (const root of roots) visitNode(root);
      remember(...kept);
    });
  }

  // Links that come from how classes and objects are built, not from a line that uses them.
  for (const info of infos.values()) {
    for (const [name, value] of info.values) {
      const made = unwrapped(value);
      if (made && Node.isNewExpression(made) && made.getArguments().length > 0 && instanceClass(info, made)) {
        addRegion(info, `${name}.arguments`, made.getArguments(), made.getStartLineNumber());
        addEdge(`${info.path}#${name}`, `${info.path}#${name}.arguments`, "references", "proven", made, info.path, "new");
      }
    }
    for (const [name, members] of info.objects) for (const [member, node] of members) addEdge(`${info.path}#${name}`, `${info.path}#${name}.${member}`, "references", "proven", node.getParentIfKind(SyntaxKind.PropertyAssignment) ?? node, info.path, member);
    for (const item of info.classes.values()) {
      const builder = lineage(item.id).find((candidate) => candidate.info.symbols.has(`${candidate.name}.constructor`));
      const setup = builder ? `${builder.id}.constructor` : null;
      const setupNode = builder?.node.getConstructors()[0] ?? builder?.node;
      const parent = resolveValue(info, baseOf(item));
      for (const [member, body] of item.members) {
        const named = Node.isMethodDeclaration(body) || Node.isGetAccessorDeclaration(body) || Node.isSetAccessorDeclaration(body) ? body.getNameNode() : (body.getParent() ?? body);
        addEdge(item.id, `${item.id}.${member}`, "references", "proven", named, info.path, member);
        // A method runs on an object that was built first.
        if (setup && setupNode && builder && !item.statics.has(member)) addEdge(`${item.id}.${member}`, setup, "references", "proven", setupNode, builder.info.path, setupNode === builder.node ? builder.name : "constructor");
      }
      if (setup && setupNode && builder) addEdge(item.id, setup, "references", "proven", setupNode, builder.info.path, setupNode === builder.node ? builder.name : "constructor");
      if (parent && classById.has(parent)) addEdge(item.id, parent, "references", "proven", baseOf(item) as Node, info.path);
    }
  }
  for (const { info, name, nodes } of regions) walkOwner(info, name, nodes);

  // `let client`, then `client = new MongoClient()` or `state.client = ...`: what the name holds is what it was given.
  const settled = new Set<string>();
  for (const info of infos.values()) {
    const given = assignedTo(info).map(({ name, value, node }) => ({ target: `${info.path}#${name}`, value, node }));
    for (const item of info.source.getDescendantsOfKind(SyntaxKind.BinaryExpression)) {
      if (item.getOperatorToken().getKind() !== SyntaxKind.EqualsToken) continue;
      const left = unwrapExpression(item.getLeft());
      if (!Node.isPropertyAccessExpression(left)) continue;
      const start = startOf(left);
      if (!Node.isIdentifier(start) || /^(module|exports|window|document|global|globalThis|process)$/.test(start.getText())) continue;
      const target = resolveValue(info, start);
      if (target) given.push({ target, value: item.getRight(), node: item });
    }
    for (const { target, value, node } of given) {
      const made = unwrapExpression(value);
      if (!value.getDescendantsOfKind(SyntaxKind.CallExpression).length && !Node.isCallExpression(made) && !Node.isNewExpression(made) && !value.getDescendantsOfKind(SyntaxKind.NewExpression).length) continue;
      const kept = keptValue(info, value);
      if (kept?.kind === "plain" || target.endsWith(`#${MODULE_SYMBOL}`)) continue;
      if (kept?.kind === "package") {
        // Other services are linked where they are created. A database must be linked from every name that holds it.
        if (serviceFor(kept.pkg, kept.name)?.category === "database" || isRegistry(kept.pkg)) usePackage(kept.pkg, target, node, info.path, kept.name, nameOf(target));
      } else if (kept?.kind === "class") {
        addEdge(target, kept.owner.id, "references", "proven", node, info.path, nameOf(target));
      } else if (!prismaClients.has(target) && !isBuiltIn(value)) {
        const key = `${target}|${info.path}`;
        if (settled.has(key)) continue;
        settled.add(key);
        addUnknown(info.path, target, node, "shared-state", SHARED_STATE(nameOf(target)));
      }
    }
  }

  for (const info of infos.values()) {
    const moduleOwner = MODULE_SYMBOL;
    for (const statement of info.source.getStatements()) {
      if (Node.isImportDeclaration(statement)) {
        const specifier = specifierOf(statement);
        if (specifier === null) continue;
        const hasClause = statement.getImportClause() !== undefined;
        if (!hasClause) {
          // import "./setup"; runs the target file.
          const target = resolveSpecifier(specifier, info.path);
          if (target.type === "file") addEdge(`${info.path}#${moduleOwner}`, `${target.file}#${MODULE_SYMBOL}`, "side-effect-import", "proven", statement, info.path);
          else if (target.type === "package") usePackage(target.pkg, `${info.path}#${moduleOwner}`, statement, info.path);
        }
        const target = resolveSpecifier(specifier, info.path);
        if (target.type === "unresolved" && !statement.isTypeOnly()) addUnknown(info.path, `${info.path}#${moduleOwner}`, statement, "unresolved-import", target.specifier);
      } else if (Node.isExportDeclaration(statement)) {
        const specifier = specifierOf(statement);
        if (specifier) {
          const target = resolveSpecifier(specifier, info.path);
          if (target.type === "unresolved" && !statement.isTypeOnly()) addUnknown(info.path, `${info.path}#${moduleOwner}`, statement, "unresolved-import", target.specifier);
        }
      } else if (Node.isVariableStatement(statement)) {
        for (const declaration of statement.getDeclarations()) {
          const nameNode = declaration.getNameNode();
          const owner = Node.isIdentifier(nameNode) ? nameNode.getText() : moduleOwner;
          const initializer = declaration.getInitializer();
          if (!initializer || claimed.has(declaration.compilerNode)) continue;
          walkOwner(info, owner, [initializer]);
          if (!Node.isIdentifier(nameNode)) {
            // Destructured top-level names all depend on the same initialiser.
            for (const element of namesIn(nameNode)) walkOwner(info, element.getName(), [initializer]);
          }
        }
      } else if (Node.isClassDeclaration(statement)) {
        // Methods and the constructor are symbols of their own.
        const properties = statement.getMembers().filter((member) => Node.isPropertyDeclaration(member));
        const parent = statement.getExtends();
        walkOwner(info, statement.getName() ?? "default", [...statement.getDecorators(), ...(parent ? [parent.getExpression()] : []), ...properties.flatMap((member) => member.getDecorators()), ...statement.getStaticBlocks()]);
      } else if (Node.isFunctionDeclaration(statement)) {
        walkOwner(info, statement.getName() ?? "default", [statement]);
      } else if (Node.isEnumDeclaration(statement)) {
        walkOwner(info, statement.getName(), [statement]);
      } else if (Node.isExportAssignment(statement)) {
        const expression = statement.getExpression();
        if (!Node.isIdentifier(expression)) walkOwner(info, "default", [expression]);
      } else if (!Node.isInterfaceDeclaration(statement) && !Node.isTypeAliasDeclaration(statement) && !Node.isModuleDeclaration(statement)) {
        if (!claimed.has(statement.compilerNode)) walkOwner(info, moduleOwner, [statement]);
      }
    }
  }

  // Code that looks like a query on something not identified only matters where no database was found.
  const followed = new Map<string, string[]>();
  const direct = new Set<string>();
  for (const edge of edges.values()) {
    if (edge.state !== "proven") continue;
    if (edge.kind === "reads-model" || edge.kind === "writes-model" || edge.kind === "raw-sql" || (edge.kind === "uses-service" && services.get(edge.to)?.category === "database")) direct.add(edge.from);
    else if (FOLLOWED.has(edge.kind)) (followed.get(edge.from) ?? followed.set(edge.from, []).get(edge.from))?.push(edge.to);
  }
  const reaching = new Map<string, boolean>();
  const reachesDatabase = (start: string): boolean => {
    const known = reaching.get(start);
    if (known !== undefined) return known;
    const seen = new Set([start]);
    const queue = [start];
    let found = false;
    while (queue.length > 0 && !found) {
      const current = queue.pop() as string;
      found = direct.has(current);
      for (const next of followed.get(current) ?? []) {
        if (seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    reaching.set(start, found);
    return found;
  };
  for (const { owner, at, symbol, table, operation, detail, kept } of suspects) {
    if (direct.has(owner) || (symbol && reachesDatabase(symbol))) continue;
    if (!table && (kept?.kind === "class" || kept?.kind === "plain")) continue;
    if (!table && kept?.kind === "package") {
      usePackage(kept.pkg, owner, at, at.file, kept.name, at.name);
      continue;
    }
    if (!table && reachesDatabase(owner)) continue;
    if (table) addEdge(owner, table.id, operationKind(operation as string) === "read" ? "reads-model" : "writes-model", "unknown", at, at.file, operation);
    addUnknown(at.file, owner, at, "dynamic-model-access", detail === "SQL text" ? "SQL text is handed to something the scan does not know" : detail.startsWith("the setting ") ? `${detail.replace("the", "The")} names a connection, and what uses it is not known` : `Possibly a database call: what ${detail} is could not be settled`);
  }

  const symbols = [...infos.values()].flatMap((info) => [...info.symbols.values()]);
  // `export default function BlogPage` is declared as BlogPage, so entry points resolve through exports.
  const symbolForExport = (file: string, name: string) => resolveExport(file, name) ?? `${file}#${MODULE_SYMBOL}`;
  // Same for every route, whichever framework serves it.
  const declared = (entry: string) => {
    const hash = entry.lastIndexOf("#");
    const file = entry.slice(0, hash);
    const name = entry.slice(hash + 1);
    const found = resolveExport(file, name);
    // Without the code that answers, nothing can be said about the request.
    if (!found && name !== MODULE_SYMBOL) unknowns.push({ file, owner: `${file}#${MODULE_SYMBOL}`, line: 1, reason: "shared-state", detail: `The code behind ${name} could not be found` });
    return found ?? `${file}#${MODULE_SYMBOL}`;
  };
  for (const route of routes) {
    if (!route.framework.startsWith("next-")) continue; // Those already name their symbols.
    route.entrySymbols = route.entrySymbols.map(declared);
    for (const handler of route.handlers) {
      handler.entries = handler.entries.map(declared);
      for (const item of handler.around) item.entry = declared(item.entry);
    }
  }
  const reexportingFiles = new Set([...infos.values()].filter((info) => info.starExports.length > 0 || [...info.exports.values()].some((entry) => entry.type === "reexport")).map((info) => info.path));
  return {
    symbolForExport,
    reexportingFiles,
    edges: [...edges.values()],
    unknowns,
    symbols,
    routes,
    services: [...services.values()],
    importGraph,
    exportsByFile,
    clientFiles,
    useClientFiles,
    unsupportedRouteFiles: unsupported,
    models: [...new Map([...modelsBySymbol.values()].map(({ model }) => [model.id, model])).values()],
    startupFiles: server.startupFiles,
    backgroundEntries: server.backgroundEntries,
    usedTests,
    limits: server.limits,
    code,
  };
}
