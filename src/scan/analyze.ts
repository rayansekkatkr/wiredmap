import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Node, Project, SyntaxKind, ts, type Identifier, type SourceFile, type Symbol as MorphSymbol } from "ts-morph";
import type { Edge, EdgeKind, EdgeState, ModelNode, RouteNode, ServiceNode, SymbolNode, UnknownNote, UnknownReason } from "../types.js";
import { serviceFor, validationFor } from "./packages.js";
import { buildPagesRoutes, buildRoutes, compareSpecificity, HTTP_METHODS, routeMatcher, samplePath } from "./next.js";
import { delegateName, isInside, operationKind } from "./prismaSchema.js";

export const MODULE_SYMBOL = "<module>";
const ASSET_SPECIFIER = /\.(css|scss|sass|less|json|png|jpe?g|gif|webp|avif|svg|ico|woff2?|ttf|otf|mp4|webm|mp3|wav|pdf|txt|md|mdx)(\?.*)?$/i;
const PRISMA_PACKAGE = /^@prisma\/client(\/(edge|wasm))?$/;
const RAW_SQL = new Set(["$queryRaw", "$queryRawUnsafe", "$executeRaw", "$executeRawUnsafe"]);

type ImportTarget = { type: "file"; file: string } | { type: "package"; pkg: string } | { type: "asset" } | { type: "unresolved"; specifier: string };

interface ImportBinding {
  target: ImportTarget;
  /** Name in the target module: an export name, `default`, or `*` for a namespace. */
  importedName: string;
  typeOnly: boolean;
}

type ExportEntry = { type: "local"; name: string } | { type: "reexport"; target: ImportTarget; name: string };

interface FileInfo {
  path: string;
  source: SourceFile;
  bindings: Map<ts.Node, ImportBinding>;
  topLevel: Map<ts.Node, string>;
  symbols: Map<string, SymbolNode>;
  exports: Map<string, ExportEntry>;
  starExports: ImportTarget[];
}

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
}

function readProjectCompilerOptions(root: string): ts.CompilerOptions {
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
  const configPath = join(root, "tsconfig.json");
  if (!existsSync(configPath)) return base;
  const parsed = ts.readConfigFile(configPath, ts.sys.readFile);
  if (parsed.error) return base;
  // Only path mapping is taken from the project: `include` globs and plugins are ignored.
  const content = ts.parseJsonConfigFileContent({ compilerOptions: parsed.config.compilerOptions ?? {}, extends: parsed.config.extends, files: [] }, ts.sys, root, undefined, configPath);
  return { ...base, paths: content.options.paths, baseUrl: content.options.baseUrl ?? (content.options.paths ? root : undefined) };
}

function matchesPathAlias(specifier: string, options: ts.CompilerOptions): boolean {
  return Object.keys(options.paths ?? {}).some((pattern) => {
    const star = pattern.indexOf("*");
    return star === -1 ? pattern === specifier : specifier.startsWith(pattern.slice(0, star)) && specifier.endsWith(pattern.slice(star + 1));
  });
}

export interface ProjectContext {
  appDir: string | null;
  pagesDir: string | null;
  /** Folders Prisma generates its client into, relative to the root. */
  generatedClients: string[];
  /** Dependencies whose code is in the same monorepo, outside the scanned folder. */
  workspacePackages: Set<string>;
}

/** Where an internal specifier points before checking that anything exists there. */
function candidatePaths(specifier: string, fromFile: string, root: string, options: ts.CompilerOptions): string[] {
  const toRelative = (path: string) => relative(root, path).split(sep).join("/");
  if (specifier.startsWith(".")) return [toRelative(resolve(root, dirname(fromFile), specifier))];
  return Object.entries(options.paths ?? {}).flatMap(([pattern, targets]) => {
    const star = pattern.indexOf("*");
    if (star === -1) return pattern === specifier ? targets.map((target) => toRelative(resolve(options.baseUrl ?? root, target))) : [];
    const suffix = pattern.slice(star + 1);
    if (!specifier.startsWith(pattern.slice(0, star)) || !specifier.endsWith(suffix)) return [];
    const matched = specifier.slice(star, specifier.length - suffix.length);
    return targets.map((target) => toRelative(resolve(options.baseUrl ?? root, target.replace("*", () => matched))));
  });
}

function createResolver(root: string, options: ts.CompilerOptions, scanned: Set<string>, context: ProjectContext) {
  const inside = (path: string) => !relative(root, path).startsWith("..");
  const host: ts.ModuleResolutionHost = {
    fileExists: (path) => inside(path) && existsSync(path) && statSync(path).isFile(),
    readFile: (path) => (inside(path) ? readFileSync(path, "utf8") : undefined),
    directoryExists: (path) => inside(path) && existsSync(path) && statSync(path).isDirectory(),
  };
  const cache = new Map<string, ImportTarget>();
  return (specifier: string, fromFile: string): ImportTarget => {
    const key = `${dirname(fromFile)}\0${specifier}`;
    const cached = cache.get(key);
    if (cached) return cached;
    let result: ImportTarget;
    const internal = specifier.startsWith(".") || specifier.startsWith("/") || matchesPathAlias(specifier, options);
    const packageName = specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/");
    if (internal && context.generatedClients.length > 0 && candidatePaths(specifier, fromFile, root, options).some((path) => isInside(path, context.generatedClients))) {
      // Generated code is usually ignored by Git, so recognise it by where the schema says it goes.
      result = { type: "package", pkg: "@prisma/client" };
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
  return node.getSymbol();
}

/** `(db as any)` and `db!` are still `db`. */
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
  return text.split(/[?#]/)[0] ?? "";
}

function externalHost(text: string): string | null {
  const match = text.match(/^https?:\/\/([a-z0-9.-]+\.[a-z]{2,})(?::\d+)?(\/|$)/i);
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

  // Phase A: declarations, imports and exports of every file.
  // Every file is added before any is read: adding one makes TypeScript rebuild its whole program.
  const sources = codeFiles.map((path) => ({ path, source: project.addSourceFileAtPath(join(absoluteRoot, path)) }));
  for (const { path, source } of sources) {
    const info: FileInfo = { path, source, bindings: new Map(), topLevel: new Map(), symbols: new Map(), exports: new Map(), starExports: [] };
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

  function noteImport(from: string, target: ImportTarget) {
    if (target.type === "file") importGraph.get(from)?.add(target.file);
  }

  function collectFile(info: FileInfo) {
    const { source, path } = info;
    addSymbol(info, MODULE_SYMBOL, 1, false);
    for (const statement of source.getStatements()) {
      if (Node.isImportDeclaration(statement)) {
        const target = resolveSpecifier(statement.getModuleSpecifierValue(), path);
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
        const specifier = statement.getModuleSpecifierValue();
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
        if (statement.isExported()) info.exports.set(isDefault ? "default" : name, { type: "local", name });
      } else if (Node.isVariableStatement(statement)) {
        for (const declaration of statement.getDeclarations()) {
          const nameNode = declaration.getNameNode();
          if (Node.isIdentifier(nameNode)) {
            const name = nameNode.getText();
            info.topLevel.set(declaration.compilerNode, name);
            addSymbol(info, name, declaration.getStartLineNumber(), statement.isExported());
            if (statement.isExported()) info.exports.set(name, { type: "local", name });
          } else {
            // `const { a, b } = x`: each name resolves to its binding element.
            for (const element of nameNode.getElements()) {
              if (!Node.isBindingElement(element)) continue;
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
        }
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

  function bindingLocalName(info: FileInfo, binding: ImportBinding): string | null {
    for (const [node, candidate] of info.bindings) {
      if (candidate !== binding) continue;
      if (ts.isImportSpecifier(node)) return node.name.text;
      if (ts.isImportClause(node)) return node.name?.text ?? null;
      if (ts.isNamespaceImport(node)) return node.name.text;
    }
    return null;
  }

  // Routes are needed before links can be matched against them.
  const exportsByFile = new Map<string, string[]>();
  for (const [path, info] of infos) exportsByFile.set(path, [...info.exports.keys()]);
  const exportsOf = (file: string) => exportsByFile.get(file) ?? [];
  const { routes, unsupported } = buildRoutes(codeFiles, context.appDir, exportsOf);
  // The App Router wins when both folders define the same address.
  const taken = new Set(routes.map((route) => route.url));
  routes.push(...buildPagesRoutes(codeFiles, context.pagesDir, exportsOf, (file) => checkedMethods(infos.get(file))).filter((route) => !taken.has(route.url)));
  const routeMatchers = routes.filter((route) => route.kind !== "metadata").map((route) => ({ route, matcher: routeMatcher(route.url) }));
  // Next.js serves the most specific route, and paths with a file extension are public assets.
  const matchRoutes = (path: string) => {
    if (/\.[a-z0-9]{2,5}$/i.test(path)) return [];
    const matches = routeMatchers.filter(({ matcher }) => matcher.test(path)).map(({ route }) => route);
    return matches.sort((a, b) => compareSpecificity(a.url, b.url)).slice(0, 1);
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

  // Phase B: find every Prisma client, following factories and re-exports to a fixed point.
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
    return (symbolOf(name)?.getDeclarations() ?? []).some((declaration) => Node.isTypeAliasDeclaration(declaration) && isClientType(info, declaration.getTypeNode(), depth + 1));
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
            if (Node.isIdentifier(object) && isPrismaClientIdentifier(info, object, depth + 1)) return true;
          }
        }
      }
    }
    return false;
  }

  function expressionIsClient(info: FileInfo, node: Node, depth = 0): boolean {
    if (depth > 6) return false;
    if (Node.isNewExpression(node)) {
      const callee = node.getExpression();
      if (!Node.isIdentifier(callee)) return false;
      const binding = bindingForIdentifier(info, callee);
      return binding?.target.type === "package" && PRISMA_PACKAGE.test(binding.target.pkg) && binding.importedName === "PrismaClient";
    }
    if (Node.isIdentifier(node)) return isPrismaClientIdentifier(info, node, depth + 1);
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
      if (Node.isPropertyAccessExpression(callee) && callee.getName() === "$extends") return expressionIsClient(info, callee.getExpression(), depth + 1);
    }
    return false;
  }

  function functionReturnsClient(info: FileInfo, node: Node): boolean {
    const body = Node.isFunctionDeclaration(node) || Node.isArrowFunction(node) || Node.isFunctionExpression(node) ? node.getBody() : undefined;
    if (!body) return false;
    if (!Node.isBlock(body)) return expressionIsClient(info, body);
    return body.getDescendantsOfKind(SyntaxKind.ReturnStatement).some((statement) => {
      const expression = statement.getExpression();
      return expression ? expressionIsClient(info, expression) : false;
    });
  }

  for (let round = 0; round < 4; round++) {
    const before = prismaClients.size;
    for (const info of infos.values()) {
      for (const statement of info.source.getStatements()) {
        if (Node.isVariableStatement(statement)) {
          for (const declaration of statement.getDeclarations()) {
            const initializer = declaration.getInitializer();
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

  // Phase C: walk every declaration body and record links, each with file:line evidence.
  const edges = new Map<string, Edge>();
  const unknowns: UnknownNote[] = [];
  const services = new Map<string, ServiceNode>();
  const modelByDelegate = new Map(models.map((model) => [delegateName(model.name), model]));

  function addEdge(from: string, to: string, kind: EdgeKind, state: EdgeState, node: Node, file: string, detail?: string, method?: string) {
    const key = `${from}|${to}|${kind}|${state}|${detail ?? ""}|${method ?? ""}`;
    if (edges.has(key)) return;
    edges.set(key, { from, to, kind, state, evidence: { file, line: node.getStartLineNumber() }, ...(detail ? { detail } : {}), ...(method ? { method } : {}) });
  }

  function addUnknown(file: string, owner: string, node: Node, reason: UnknownReason, detail?: string) {
    unknowns.push({ file, owner, line: node.getStartLineNumber(), reason, ...(detail ? { detail } : {}) });
  }

  function usePackage(pkg: string, from: string, node: Node, file: string, detail?: string) {
    const service = serviceFor(pkg);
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
  function clientEscapes(info: FileInfo, id: Identifier): boolean {
    let node: Node = id;
    let parent = node.getParent();
    while (parent && (Node.isParenthesizedExpression(parent) || Node.isAsExpression(parent) || Node.isNonNullExpression(parent) || Node.isSatisfiesExpression(parent))) {
      node = parent;
      parent = node.getParent();
    }
    if (!parent) return false;
    const isField = Node.isShorthandPropertyAssignment(parent) || (Node.isPropertyAssignment(parent) && parent.getInitializer() === node);
    const position = Node.isCallExpression(parent) || Node.isNewExpression(parent) ? parent.getArguments().indexOf(node) : -1;
    if ((!isField && position === -1) || !isPrismaClientIdentifier(info, id)) return false;
    if (Node.isCallExpression(parent)) {
      const callee = parent.getExpression();
      if (Node.isIdentifier(callee)) {
        const binding = bindingForIdentifier(info, callee);
        const top = topLevelNameForIdentifier(info, callee);
        const target = binding?.target.type === "file" ? resolveExport(binding.target.file, binding.importedName) : top ? `${info.path}#${top}` : null;
        if (target && clientParameters.has(`${target}:${position}`)) return false;
      }
    }
    return true;
  }

  function walkOwner(info: FileInfo, ownerName: string, body: Node) {
    const owner = `${info.path}#${ownerName}`;
    const file = info.path;
    const visit = (node: Node) => {
      if (Node.isIdentifier(node)) {
        handleIdentifier(node);
      } else if (Node.isPropertyAccessExpression(node)) {
        handlePropertyAccess(node);
      } else if (Node.isElementAccessExpression(node)) {
        handleElementAccess(node);
      } else if (Node.isCallExpression(node)) {
        handleCall(node);
      } else if (Node.isJsxAttribute(node)) {
        handleJsxAttribute(node);
      } else if (Node.isStringLiteral(node) || Node.isNoSubstitutionTemplateLiteral(node)) {
        handlePathMention(node);
      }
      node.forEachChild(visit);
    };

    function handleIdentifier(id: Identifier) {
      if (isTypePosition(id)) return;
      if (prismaClients.size > 0 && clientEscapes(info, id)) addUnknown(file, owner, id, "client-passed", "The database client is passed on here, and what receives it is not followed");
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
        if (binding.target.type !== "file") return;
        let exportName = binding.importedName;
        if (exportName === "*" && Node.isPropertyAccessExpression(parent) && parent.getExpression() === id) exportName = parent.getName();
        const resolved = exportName === "*" ? `${binding.target.file}#${MODULE_SYMBOL}` : resolveExport(binding.target.file, exportName) ?? `${binding.target.file}#${MODULE_SYMBOL}`;
        if (resolved !== owner) addEdge(owner, resolved, usage, "proven", id, file, exportName === "*" ? undefined : exportName);
        return;
      }
      const top = topLevelNameForIdentifier(info, id);
      if (top && top !== ownerName) {
        const usage = classifyUsage(id);
        if (usage) addEdge(owner, `${file}#${top}`, usage, "proven", id, file);
      }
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
      if (prismaClients.size === 0 || !Node.isIdentifier(object) || !isPrismaClientIdentifier(info, object)) return;
      if (RAW_SQL.has(name)) {
        addEdge(owner, "database:raw", "raw-sql", "proven", access, file, name);
        addUnknown(file, owner, access, "raw-sql", "Tables touched by raw SQL are not analysed");
        return;
      }
      if (name.startsWith("$")) return;
      const model = modelByDelegate.get(name);
      if (!model) {
        addUnknown(file, owner, access, "unknown-model", name);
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

    function handleElementAccess(access: import("ts-morph").ElementAccessExpression) {
      const object = unwrapExpression(access.getExpression());
      if (object.getText() === "process.env") {
        const argument = access.getArgumentExpression();
        if (argument && (Node.isStringLiteral(argument) || Node.isNoSubstitutionTemplateLiteral(argument))) addEdge(owner, `env:${argument.getLiteralText()}`, "reads-env", "proven", access, file);
        return;
      }
      if (prismaClients.size > 0 && Node.isIdentifier(object) && isPrismaClientIdentifier(info, object)) addUnknown(file, owner, access, "dynamic-model-access");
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
        const matches = matchRoutes(sanitiseUrlPattern(pattern.text));
        for (const route of matches) addEdge(owner, route.id, kind, "proven", call, file, sanitiseUrlPattern(pattern.text), method);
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
        for (const route of matchRoutes(clean)) addEdge(owner, route.id, "links-to-route", "proven", node, file, clean, "GET");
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
      for (const route of matchRoutes(sanitiseUrlPattern(text))) {
        if (route.file === file) continue;
        const kind: EdgeKind = route.kind === "api" ? "fetches-route" : "links-to-route";
        addEdge(owner, route.id, kind, "unknown", literal, file, sanitiseUrlPattern(text));
      }
    }

    body.forEachChild(visit);
  }

  for (const info of infos.values()) {
    const moduleOwner = MODULE_SYMBOL;
    for (const statement of info.source.getStatements()) {
      if (Node.isImportDeclaration(statement)) {
        const hasClause = statement.getImportClause() !== undefined;
        if (!hasClause) {
          // import "./setup"; runs the target file.
          const target = resolveSpecifier(statement.getModuleSpecifierValue(), info.path);
          if (target.type === "file") addEdge(`${info.path}#${moduleOwner}`, `${target.file}#${MODULE_SYMBOL}`, "side-effect-import", "proven", statement, info.path);
          else if (target.type === "package") usePackage(target.pkg, `${info.path}#${moduleOwner}`, statement, info.path);
        }
        const target = resolveSpecifier(statement.getModuleSpecifierValue(), info.path);
        if (target.type === "unresolved" && !statement.isTypeOnly()) addUnknown(info.path, `${info.path}#${moduleOwner}`, statement, "unresolved-import", target.specifier);
      } else if (Node.isExportDeclaration(statement)) {
        const specifier = statement.getModuleSpecifierValue();
        if (specifier) {
          const target = resolveSpecifier(specifier, info.path);
          if (target.type === "unresolved" && !statement.isTypeOnly()) addUnknown(info.path, `${info.path}#${moduleOwner}`, statement, "unresolved-import", target.specifier);
        }
      } else if (Node.isVariableStatement(statement)) {
        for (const declaration of statement.getDeclarations()) {
          const nameNode = declaration.getNameNode();
          const owner = Node.isIdentifier(nameNode) ? nameNode.getText() : moduleOwner;
          const initializer = declaration.getInitializer();
          if (!initializer) continue;
          walkOwnerWithRoot(info, owner, initializer);
          if (!Node.isIdentifier(nameNode)) {
            // Destructured top-level names all depend on the same initialiser.
            for (const element of nameNode.getElements()) {
              if (Node.isBindingElement(element)) walkOwnerWithRoot(info, element.getName(), initializer);
            }
          }
        }
      } else if (Node.isFunctionDeclaration(statement) || Node.isClassDeclaration(statement)) {
        walkOwner(info, statement.getName() ?? "default", statement);
      } else if (Node.isEnumDeclaration(statement)) {
        walkOwner(info, statement.getName(), statement);
      } else if (Node.isExportAssignment(statement)) {
        const expression = statement.getExpression();
        if (!Node.isIdentifier(expression)) walkOwnerWithRoot(info, "default", expression);
      } else if (!Node.isInterfaceDeclaration(statement) && !Node.isTypeAliasDeclaration(statement) && !Node.isModuleDeclaration(statement)) {
        walkOwner(info, moduleOwner, statement);
      }
    }
  }

  /** Walks an expression including the expression node itself, not just its children. */
  function walkOwnerWithRoot(info: FileInfo, ownerName: string, root: Node) {
    const single = { forEachChild: (callback: (node: Node) => void) => callback(root) } as unknown as Node;
    walkOwner(info, ownerName, single);
  }

  const symbols = [...infos.values()].flatMap((info) => [...info.symbols.values()]);
  // `export default function BlogPage` is declared as BlogPage, so entry points resolve through exports.
  const symbolForExport = (file: string, name: string) => resolveExport(file, name) ?? `${file}#${MODULE_SYMBOL}`;
  // Same for every route, whichever framework serves it.
  const declared = (entry: string) => {
    const hash = entry.lastIndexOf("#");
    return symbolForExport(entry.slice(0, hash), entry.slice(hash + 1));
  };
  for (const route of routes) {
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
  };
}
