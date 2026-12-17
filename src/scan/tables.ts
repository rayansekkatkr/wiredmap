import type { ModelNode } from "../types.js";

/** The folder of the nearest `package.json`, empty at the root. */
export function packageFinder(manifests: string[]): (file: string) => string {
  const folders = new Set(manifests.map((path) => path.split("/").slice(0, -1).join("/")));
  return (file) => {
    for (let folder = file.split("/").slice(0, -1); folder.length > 0; folder = folder.slice(0, -1)) if (folders.has(folder.join("/"))) return folder.join("/");
    return "";
  };
}

/**
 * Gives every table an identifier of its own. Two services of a monorepo can each have a `User`, and the second
 * one is then named with its folder, as routes are.
 */
export class TableNames {
  private readonly taken = new Map<string, ModelNode>();
  constructor(private readonly packageOf: (file: string) => string) {}

  add(found: Omit<ModelNode, "app">): ModelNode {
    const app = this.packageOf(found.file);
    const names = [found.name, `${found.name} (${app || found.file})`, `${found.name} (${found.file})`, `${found.name} (${found.file}:${found.line})`];
    const name = names.find((item) => !this.taken.has(item)) ?? (names.at(-1) as string);
    const model = { ...found, id: `model:${name}`, name, app };
    this.taken.set(name, model);
    return model;
  }
  /** `mongoose.model("User")` written twice in one package names one collection. */
  known(name: string, file: string): ModelNode | undefined {
    const app = this.packageOf(file);
    return [...this.taken.values()].find((model) => model.app === app && (model.name === name || model.name.startsWith(`${name} (`)));
  }
}

const USUAL_SCHEMA = /(^|\/)(schema\.prisma$|prisma\/)/;
const folderOf = (file: string) => file.split("/").slice(0, -1).join("/");
const holds = (folder: string, path: string) => folder === "" || path === folder || path.startsWith(`${folder}/`);

/** Tells which of the tables called `User` a piece of code uses, when a monorepo has several. */
export class TableChoice {
  /** `generated` gives, for each schema file, the folders that its clients go to. */
  constructor(private readonly packageOf: (file: string) => string, private readonly generated: Map<string, string[]>) {}

  /**
   * `files` starts with the file that makes the database client, then the one that uses it. `client` is the folder
   * that the first of them imports its client from, when a schema says so. Null when several tables remain possible.
   */
  choose(candidates: ModelNode[], files: string[], client?: string): ModelNode | null {
    if (candidates.length < 2) return candidates[0] ?? null;
    const single = (items: ModelNode[]) => (items.length === 1 ? (items[0] as ModelNode) : null);
    const pick = (items: ModelNode[]) => single(items) ?? single(items.filter((model) => USUAL_SCHEMA.test(model.file)));
    if (client !== undefined) {
      const sources = [...this.generated].filter(([, folders]) => folders.includes(client)).map(([file]) => folderOf(file));
      const own = sources.length > 0 ? pick(candidates.filter((model) => sources.some((folder) => holds(folder, model.file)))) : null;
      if (own) return own;
    }
    for (const file of files) {
      const own = pick(candidates.filter((model) => model.app === this.packageOf(file)));
      if (own) return own;
    }
    // Some monorepos have one `package.json` for all. `apps/shop/prisma/schema.prisma` is then the schema of `apps/shop`.
    for (const file of files) {
      const homeOf = (model: ModelNode) => {
        const folder = folderOf(model.file).replace(/(^|\/)prisma(\/.*)?$/, "");
        // A package called `prisma` is not the schema of the folder that holds all packages.
        return folder.length < model.app.length ? model.app : folder;
      };
      const around = candidates.map((model) => ({ model, home: homeOf(model) })).filter(({ home }) => holds(home, file));
      const nearest = Math.max(...around.map(({ home }) => home.length));
      const own = pick(around.filter(({ home }) => home.length === nearest).map(({ model }) => model));
      if (own) return own;
    }
    return pick(candidates);
  }
}
