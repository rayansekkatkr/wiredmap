import type { SyntaxNode } from "@lezer/common";
import { parser } from "@lezer/python";

/** Thin readers over the Python syntax tree. Nothing here runs or imports the code. */

export function parsePython(text: string): { top: SyntaxNode; hasErrors: boolean } {
  const tree = parser.parse(text);
  let hasErrors = false;
  tree.iterate({
    enter(node) {
      if (node.type.isError) hasErrors = true;
    },
  });
  return { top: tree.topNode, hasErrors };
}

export function children(node: SyntaxNode): SyntaxNode[] {
  const found: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) found.push(child);
  return found;
}

export const childOf = (node: SyntaxNode, ...names: string[]) => children(node).find((child) => names.includes(child.name));

export function descendants(node: SyntaxNode, name: string): SyntaxNode[] {
  const found: SyntaxNode[] = [];
  const visit = (current: SyntaxNode) => {
    if (current.name === name) found.push(current);
    for (const child of children(current)) visit(child);
  };
  visit(node);
  return found;
}

const PUNCTUATION = new Set(["(", ")", "[", "]", "{", "}", ",", ":", ";", "Comment"]);

/** Parentheses, `await` and comments around an expression change nothing about what it names. */
export function unwrap(node: SyntaxNode): SyntaxNode {
  let current = node;
  while (current.name === "ParenthesizedExpression" || current.name === "AwaitExpression") {
    const inner = children(current).find((child) => !PUNCTUATION.has(child.name) && child.name !== "await");
    if (!inner) break;
    current = inner;
  }
  return current;
}

/** `a.b.c` as its parts, with the node that starts the chain. Null once a call or an index is in the middle. */
export function dotted(node: SyntaxNode, text: string): { base: SyntaxNode; names: string[] } {
  const names: string[] = [];
  let current = unwrap(node);
  while (current.name === "MemberExpression") {
    const property = childOf(current, "PropertyName");
    if (!property) break;
    names.unshift(text.slice(property.from, property.to));
    current = unwrap(current.firstChild as SyntaxNode);
  }
  if (current.name === "VariableName") names.unshift(text.slice(current.from, current.to));
  return { base: current, names };
}

export interface Arguments {
  positional: SyntaxNode[];
  named: Map<string, SyntaxNode>;
  /** True when `*args` or `**kwargs` hide part of the call. */
  hasSplat: boolean;
}

export function readArguments(list: SyntaxNode | undefined, text: string): Arguments {
  const found: Arguments = { positional: [], named: new Map(), hasSplat: false };
  const parts = list ? children(list).filter((child) => !["(", ")", "Comment"].includes(child.name)) : [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index] as SyntaxNode;
    if (part.name === ",") continue;
    if (part.name === "*" || part.name === "**") {
      found.hasSplat = true;
      index++;
    } else if (part.name === "VariableName" && parts[index + 1]?.name === "AssignOp" && parts[index + 2]) {
      found.named.set(text.slice(part.from, part.to), parts[index + 2] as SyntaxNode);
      index += 2;
    } else {
      found.positional.push(part);
    }
  }
  return found;
}

export interface Parameter {
  name: string;
  node: SyntaxNode;
  type?: SyntaxNode;
  value?: SyntaxNode;
}

export function readParameters(list: SyntaxNode | undefined, text: string): Parameter[] {
  const found: Parameter[] = [];
  const parts = list ? children(list) : [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index] as SyntaxNode;
    if (part.name !== "VariableName") continue;
    const parameter: Parameter = { name: text.slice(part.from, part.to), node: part };
    if (parts[index + 1]?.name === "TypeDef") parameter.type = annotation(parts[++index] as SyntaxNode);
    if (parts[index + 1]?.name === "AssignOp") {
      parameter.value = parts[index + 2];
      index += 2;
    }
    found.push(parameter);
  }
  return found;
}

/** The expression inside a `: Type` or `-> Type`. */
export function annotation(node: SyntaxNode | undefined): SyntaxNode | undefined {
  return node ? children(node).find((child) => !PUNCTUATION.has(child.name) && child.name !== "->") : undefined;
}

export interface Assignment {
  targets: SyntaxNode[];
  type?: SyntaxNode;
  values: SyntaxNode[];
}

export function readAssignment(node: SyntaxNode): Assignment {
  const parts = children(node);
  const lastOperator = parts.map((part) => part.name).lastIndexOf("AssignOp");
  const before = lastOperator === -1 ? parts : parts.slice(0, lastOperator);
  const after = lastOperator === -1 ? [] : parts.slice(lastOperator + 1);
  const typed = before.find((part) => part.name === "TypeDef");
  const type = annotation(typed);
  return {
    targets: before.filter((part) => part.name !== "TypeDef" && part.name !== "AssignOp" && !PUNCTUATION.has(part.name)),
    ...(type ? { type } : {}),
    values: after.filter((part) => !PUNCTUATION.has(part.name)),
  };
}

export interface ImportedName {
  /** Dots and module, such as `..db` or `app.core`. */
  module: string;
  /** The name taken from the module, `*` for all, or null for `import module`. */
  name: string | null;
  as: string;
  node: SyntaxNode;
}

export function readImport(node: SyntaxNode, text: string): ImportedName[] {
  const parts = children(node).filter((part) => !["(", ")", "Comment"].includes(part.name));
  const word = (part: SyntaxNode) => text.slice(part.from, part.to);
  const found: ImportedName[] = [];
  if (parts[0]?.name === "from") {
    const split = parts.findIndex((part) => part.name === "import");
    const module = parts.slice(1, split).map(word).join("");
    const names = parts.slice(split + 1);
    for (let index = 0; index < names.length; index++) {
      const part = names[index] as SyntaxNode;
      if (part.name === "*") found.push({ module, name: "*", as: "*", node: part });
      if (part.name !== "VariableName") continue;
      const renamed = names[index + 1]?.name === "as" ? names[index + 2] : undefined;
      found.push({ module, name: word(part), as: word(renamed ?? part), node: part });
      if (renamed) index += 2;
    }
    return found;
  }
  let current: SyntaxNode[] = [];
  const rest = parts.slice(1);
  for (let index = 0; index <= rest.length; index++) {
    const part = rest[index];
    if (part && part.name !== "," && part.name !== "as") {
      current.push(part);
      continue;
    }
    if (current.length === 0) continue;
    const module = current.map(word).join("");
    if (part?.name === "as") {
      const renamed = rest[++index] as SyntaxNode;
      found.push({ module, name: null, as: word(renamed), node: current[0] as SyntaxNode });
    } else {
      // `import a.b` binds `a`, and the code then writes `a.b.name`.
      found.push({ module, name: null, as: module, node: current[0] as SyntaxNode });
    }
    current = [];
  }
  return found;
}

/** The fixed text of a string, or null for an f-string and anything else. */
export function stringValue(node: SyntaxNode, text: string): string | null {
  const value = unwrap(node);
  if (value.name === "ContinuedString") {
    const parts = children(value).map((part) => stringValue(part, text));
    return parts.every((part): part is string => part !== null) ? parts.join("") : null;
  }
  if (value.name !== "String") return null;
  const raw = text.slice(value.from, value.to);
  const match = raw.match(/^[rRuUbB]{0,2}("""|'''|"|')([\s\S]*)\1$/);
  return match ? (match[2] as string) : null;
}
