import { type Access, isCheck, type RequestSnapshot, type Snapshot, type Surrounding, type Touched } from "./snapshot.js";
import type { AroundRef, Evidence } from "./types.js";

/**
 * Compares two versions from what their scans hold. It reads no file and runs no command.
 *
 * Something found in one version and not in the other is reported as found or not found, never as proof that it was
 * added or removed, unless the request could be read in full in the version that does not show it.
 */
export interface ArchitectureDiff {
  requests: {
    added: RequestChange[];
    /** Addresses that are no longer found. */
    gone: RequestChange[];
    /** Same code, at another address. */
    moved: { before: RequestName; after: RequestName }[];
    changed: ChangedRequest[];
    /** Requests whose own code changed, when nothing else here says so. A condition written in it is not compared. */
    toRead: RequestName[];
  };
  /** Protections that run the same way, with code that is not the same. */
  protectionCode: { role: AroundRef["role"] | "check"; name: string; evidence: Evidence; changed: string[]; requests: string[] }[];
  tables: { added: TableName[]; gone: TableName[]; renamed: { name: string; app: string; before: string; after: string }[] };
  services: { added: string[]; gone: string[] };
  /** False when nothing above holds anything. */
  hasChanges: boolean;
  compared: { before: number; after: number };
  /** Requests that the scan knows about and does not show, so that a change to them is not here either. */
  notCompared: string[];
}
export interface RequestName {
  label: string;
  app: string;
  evidence: Evidence;
}
export interface RequestChange extends RequestName {
  touches: string[];
  /** What runs around it, and the checks it calls. */
  protections: string[];
  /** False when a part of its code could not be read, so that the two lists above may miss something. */
  isRead: boolean;
  /** False when the other version left some routes unread, so that this one could have been there, or still be. */
  isCertain: boolean;
}
export interface TableName {
  name: string;
  app: string;
  evidence: Evidence;
}
export interface ChangedRequest extends RequestName {
  changes: Change[];
}
export interface Change {
  about: "protection" | "check" | Touched["kind"];
  how: "found" | "not-found" | "sometimes" | "always";
  name: string;
  role?: AroundRef["role"];
  access?: Access;
  /** Where it is written, in the version that shows it. */
  evidence: Evidence;
  in: "before" | "after";
  /** False when the version that does not show it could not be read in full. */
  isCertain: boolean;
}

/** `/users/:id`, `/users/[id]` and `/users/{user_id}` are the same address. */
const addressOf = (url: string) =>
  url
    .split("/")
    .map((segment) => (/^\[\[\.\.\.|^\*|^\{\*|^:\w+\*$|^\{\w+:path\}$|^\[\.\.\./.test(segment) ? "**" : /^(:|\[|\{)/.test(segment) ? segment.replace(/^(:\w+|\[\w+\]|\{\w+(:\w+)?\})/, "*") : segment))
    .join("/");
const fileOf = (key: string) => key.slice(0, key.lastIndexOf("#"));
const nameOf = (key: string) => key.slice(key.lastIndexOf("#") + 1);

export function compareSnapshots(before: Snapshot, after: Snapshot, renamed: Map<string, string> = new Map()): ArchitectureDiff {
  const newFile = (file: string) => renamed.get(file) ?? file;
  const newKey = (key: string) => (key.includes("#") ? `${newFile(fileOf(key))}#${nameOf(key)}` : key);

  // ---------- Which request of one version is which of the other ----------

  const pairs: [RequestSnapshot, RequestSnapshot][] = [];
  const moved: ArchitectureDiff["requests"]["moved"] = [];
  let left = before.requests;
  let right = after.requests;
  const aroundOf = (item: RequestSnapshot) => JSON.stringify(item.around.map(({ role, name, setup, sometimes }) => [role, name, setup, sometimes]));
  const pair = (keyBefore: (item: RequestSnapshot) => string | null, keyAfter: (item: RequestSnapshot) => string | null, rule: { single: boolean; done?: (a: RequestSnapshot, b: RequestSnapshot) => void }) => {
    const group = (items: RequestSnapshot[], key: (item: RequestSnapshot) => string | null) => {
      const groups = new Map<string, RequestSnapshot[]>();
      for (const item of items) {
        const name = key(item);
        if (name !== null) (groups.get(name) ?? groups.set(name, []).get(name))?.push(item);
      }
      return groups;
    };
    const ours = group(left, keyBefore);
    const theirs = group(right, keyAfter);
    const used = new Set<RequestSnapshot>();
    for (const [name, items] of ours) {
      const others = theirs.get(name) ?? [];
      if (rule.single && (items.length !== 1 || others.length !== 1)) continue;
      // Several handlers can share an address: the same code goes first, then the same place.
      const waiting = [...others];
      const take = (test: (a: RequestSnapshot, b: RequestSnapshot) => boolean) => {
        for (const item of items) {
          if (used.has(item)) continue;
          const index = waiting.findIndex((other) => test(item, other));
          if (index === -1) continue;
          const [other] = waiting.splice(index, 1) as [RequestSnapshot];
          used.add(item).add(other);
          pairs.push([item, other]);
          rule.done?.(item, other);
        }
      };
      // Two servers can even share the code, and then differ by what runs around it.
      take((a, b) => newKey(a.entry) === b.entry && a.code === b.code && aroundOf(a) === aroundOf(b));
      take((a, b) => newKey(a.entry) === b.entry && a.code === b.code);
      take((a, b) => newKey(a.entry) === b.entry);
      take(() => true);
    }
    left = left.filter((item) => !used.has(item));
    right = right.filter((item) => !used.has(item));
  };
  const place = (item: RequestSnapshot) => `${item.method} ${addressOf(item.url)} ${item.isStartUnknown}`;
  const asMoved = (a: RequestSnapshot, b: RequestSnapshot) => {
    // An address that is now read from its start did not change.
    if (a.isStartUnknown === b.isStartUnknown && addressOf(a.url) !== addressOf(b.url)) moved.push({ before: describe(a), after: describe(b) });
  };
  pair((item) => `${item.app} ${place(item)}`, (item) => `${item.app} ${place(item)}`, { single: false });
  // The folder of the server was renamed, or the file that starts it moved.
  pair((item) => `${newFile(item.file)} ${place(item)}`, (item) => `${item.file} ${place(item)}`, { single: true });
  pair(place, place, { single: true });
  // The same code at another address.
  const isNamed = (item: RequestSnapshot) => !nameOf(item.entry).startsWith(`${item.method} `);
  pair((item) => (isNamed(item) ? `${item.method} ${newKey(item.entry)}` : null), (item) => (isNamed(item) ? `${item.method} ${item.entry}` : null), { single: true, done: asMoved });
  pair((item) => `${item.method} ${newFile(item.file)} ${item.code}`, (item) => `${item.method} ${item.file} ${item.code}`, { single: true, done: asMoved });

  // ---------- Tables ----------

  type Table = Snapshot["tables"][number];
  /** Each old table with the new one it became, through a renamed file or folder. */
  const became = new Map<string, Table>();
  const taken = new Set<Table>();
  const follow = (isSame: (old: Table, now: Table) => boolean, single = false) => {
    const free = after.tables.filter((item) => !taken.has(item));
    const waiting = before.tables.filter((item) => !became.has(item.key));
    for (const item of waiting) {
      const found = free.filter((other) => !taken.has(other) && isSame(item, other));
      const next = single && (found.length > 1 || waiting.filter((other) => isSame(other, found[0] ?? other)).length > 1) ? undefined : found[0];
      if (!next) continue;
      became.set(item.key, next);
      taken.add(next);
    }
  };
  follow((old, now) => old.key === now.key);
  follow((old, now) => old.name === now.name && newFile(old.file) === now.file);
  follow((old, now) => old.name === now.name && old.app === now.app, true);
  follow((old, now) => old.name === now.name, true);
  const addedTables = after.tables.filter((item) => !taken.has(item));
  const goneTables = before.tables.filter((item) => !became.has(item.key));

  // ---------- What changed inside each ----------

  const changed: ChangedRequest[] = [];
  const toRead: RequestName[] = [];
  const codeChanges = new Map<string, ArchitectureDiff["protectionCode"][number]>();
  const codeBefore = new Map(Object.entries(before.code).map(([key, hash]) => [newKey(key), hash]));
  const differing = (a: string[], b: string[]): string[] => {
    const ours = new Set(a.map(newKey));
    const theirs = new Set(b);
    const names = [...new Set([...ours, ...theirs])].filter((key) => !ours.has(key) || !theirs.has(key) || codeBefore.get(key) !== after.code[key]);
    // A function that only moved to another file is the same one.
    const gone = names.filter((key) => !theirs.has(key));
    const come = names.filter((key) => !ours.has(key));
    const isMoved = (key: string) => (theirs.has(key) ? gone.some((other) => nameOf(other) === nameOf(key) && codeBefore.get(other) === after.code[key]) : come.some((other) => nameOf(other) === nameOf(key) && after.code[other] === codeBefore.get(key)));
    return names.filter((key) => (ours.has(key) && theirs.has(key)) || !isMoved(key)).map(nameOf);
  };
  const noteCode = (role: AroundRef["role"] | "check", name: string, evidence: Evidence, names: string[], label: string) => {
    const key = `${role} ${name} ${evidence.file} ${names.join()}`;
    const known = codeChanges.get(key) ?? { role, name, evidence, changed: [...new Set(names)].sort(), requests: [] };
    if (!known.requests.includes(label)) known.requests.push(label);
    codeChanges.set(key, known);
  };

  for (const [a, b] of pairs) {
    const changes: Change[] = [];
    // What is missing on one side could be in a part of that side that was not read.
    const isRead = { before: a.unread === 0, after: b.unread === 0 };
    const isReadAround = { before: isRead.before && a.unreadAround === 0, after: isRead.after && b.unreadAround === 0 };

    const key = (item: Touched) => `${item.kind} ${item.key} ${item.access}`;
    const ours = new Map(a.touches.map((item) => [key(item.kind === "table" && became.has(item.key) ? { ...item, key: (became.get(item.key) as Table).key } : item), item]));
    const theirs = new Map(b.touches.map((item) => [key(item), item]));
    for (const [name, item] of theirs) if (!ours.has(name)) changes.push({ about: item.kind, how: "found", name: item.name, access: item.access, evidence: item.evidence, in: "after", isCertain: isRead.before });
    for (const [name, item] of ours) if (!theirs.has(name)) changes.push({ about: item.kind, how: "not-found", name: item.name, access: item.access, evidence: item.evidence, in: "before", isCertain: isRead.after });

    for (const [old, now] of matchSurroundings(a.around, b.around, newFile)) {
      if (old && now) {
        if (old.sometimes !== now.sometimes) changes.push({ about: "protection", how: now.sometimes ? "sometimes" : "always", name: now.name, role: now.role, evidence: now.evidence, in: "after", isCertain: true });
        const names = [...differing(old.runs, now.runs), ...(old.setup === now.setup ? [] : [now.setup && now.name !== "inline function" ? now.setup.slice(0, 80) : now.name])];
        // A layout draws the page around another, so only what checks something in it counts.
        if (names.length > 0 && (now.role !== "layout" || names.some(isCheck))) noteCode(now.role, now.name, now.evidence, now.role === "layout" ? names.filter(isCheck) : names, b.label);
      } else if (now) changes.push({ about: "protection", how: "found", name: now.name, role: now.role, evidence: now.evidence, in: "after", isCertain: isReadAround.before });
      else if (old) changes.push({ about: "protection", how: "not-found", name: old.name, role: old.role, evidence: old.evidence, in: "before", isCertain: isReadAround.after });
    }

    const last = (name: string) => name.split(".").at(-1) as string;
    const had = new Set([...a.allChecks.map(last), ...a.around.map((item) => last(item.name))]);
    const has = new Set([...b.allChecks.map(last), ...b.around.map((item) => last(item.name))]);
    for (const check of b.checks) if (!had.has(last(check.name))) changes.push({ about: "check", how: "found", name: check.name, evidence: check.evidence, in: "after", isCertain: isRead.before });
    for (const check of a.checks) if (!has.has(last(check.name))) changes.push({ about: "check", how: "not-found", name: check.name, evidence: check.evidence, in: "before", isCertain: isRead.after });
    for (const check of b.checks) {
      const old = a.checks.find((item) => item.name === check.name);
      const [was, is] = [old && codeBefore.get(newKey(`${old.evidence.file}#${old.name}`)), after.code[`${check.evidence.file}#${check.name}`]];
      if (was && is && was !== is) noteCode("check", check.name, check.evidence, [check.name], b.label);
    }
    if (changes.length > 0) changed.push({ ...describe(b), changes });
    else if (a.body !== b.body && !b.isPage) toRead.push(describe(b));
  }

  const actions = new Set(before.actions.map((item) => newKey(item.key)));
  for (const { name, key, file, line } of after.actions) if (actions.has(key) && codeBefore.get(key) !== after.code[key]) toRead.push({ label: `Server Action ${name}`, app: "", evidence: { file, line } });

  const table = ({ name, app, file, line }: Snapshot["tables"][number]): TableName => ({ name, app, evidence: { file, line } });
  const services = (from: Snapshot, other: Snapshot) => from.services.filter((item) => !other.services.some(({ id }) => id === item.id)).map((item) => item.label).sort();

  const byLabel = (a: RequestName, b: RequestName) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
  const diff: Omit<ArchitectureDiff, "hasChanges"> = {
    requests: {
      added: right.map((item) => ({ ...describe(item), ...summary(item), isCertain: !before.hasUnreadRoutes })).sort(byLabel),
      gone: left.map((item) => ({ ...describe(item), ...summary(item), isCertain: !after.hasUnreadRoutes })).sort(byLabel),
      moved: moved.sort((a, b) => byLabel(a.after, b.after)),
      changed: changed.sort(byLabel),
      toRead: toRead.sort(byLabel),
    },
    protectionCode: [...codeChanges.values()].sort((a, b) => b.requests.length - a.requests.length || (a.name < b.name ? -1 : 1)),
    tables: {
      added: addedTables.map(table),
      gone: goneTables.map(table),
      renamed: before.tables.flatMap((old) => {
        const item = became.get(old.key);
        return item && old.table !== item.table ? [{ name: item.name, app: item.app, before: old.table, after: item.table }] : [];
      }),
    },
    services: { added: services(after, before), gone: services(before, after) },
    compared: { before: before.requests.length, after: after.requests.length },
    // The same limit in both versions is said once, with the numbers of the later one.
    notCompared: [...new Map([...before.limits, ...after.limits].filter((limit) => /\b(not shown|not analysed|[Oo]nly the first is shown)\b/.test(limit)).map((limit) => [limit.replace(/\d+/g, "#"), limit])).values()],
  };
  const { requests, tables } = diff;
  return { ...diff, hasChanges: [requests.added, requests.gone, requests.moved, requests.changed, diff.protectionCode, tables.added, tables.gone, tables.renamed, diff.services.added, diff.services.gone].some((list) => list.length > 0) };
}

const describe = (item: RequestSnapshot): RequestName => ({ label: item.label, app: item.app, evidence: { file: item.file, line: item.line } });
const summary = (item: RequestSnapshot) => ({
  isRead: item.unread === 0 && item.unreadAround === 0,
  touches: [...new Set(item.touches.map(({ access, name }) => (access === "uses" ? name : `${access} ${name}`)))].sort(),
  // A layout draws the page around it, and says little about who may see it.
  protections: [...new Set([...item.around.filter(({ role }) => role !== "layout").map(({ name }) => name), ...item.checks.map(({ name }) => name)])],
});

/** Pairs what runs around a request in both versions. The same guard can be given twice, with other settings. */
function matchSurroundings(before: Surrounding[], after: Surrounding[], newFile: (file: string) => string): [Surrounding | null, Surrounding | null][] {
  const found: [Surrounding | null, Surrounding | null][] = [];
  let left = before;
  let right = after;
  const name = (item: Surrounding, isOld: boolean) => `${item.role} ${item.role === "layout" && isOld ? newFile(item.name) : item.name}`;
  const take = (test: (a: Surrounding, b: Surrounding) => boolean) => {
    for (const item of [...left]) {
      const other = right.find((candidate) => name(item, true) === name(candidate, false) && test(item, candidate));
      if (!other) continue;
      found.push([item, other]);
      left = left.filter((candidate) => candidate !== item);
      right = right.filter((candidate) => candidate !== other);
    }
  };
  take((a, b) => a.setup === b.setup && a.sometimes === b.sometimes && newFile(a.evidence.file) === b.evidence.file);
  take((a, b) => a.setup === b.setup && newFile(a.evidence.file) === b.evidence.file);
  take((a, b) => a.setup === b.setup);
  // Two unnamed functions that differ are only the same one when their place is.
  take((a, b) => newFile(a.evidence.file) === b.evidence.file);
  take((a) => a.name !== "inline function");
  return [...found, ...left.map((item): [Surrounding, null] => [item, null]), ...right.map((item): [null, Surrounding] => [null, item])];
}
