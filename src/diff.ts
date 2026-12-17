import { type Access, isCheck, type RequestSnapshot, type Snapshot, type Surrounding, type Touched } from "./snapshot.js";
import { isSameCoverage } from "./scan/next.js";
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
    /** At another address, or the same code in another service. */
    moved: { before: RequestName; after: RequestName }[];
    changed: ChangedRequest[];
    /** Requests whose own code changed. A condition written in it, such as a test on the owner of a row, is not compared. */
    toRead: RequestName[];
  };
  /** Protections that run the same way, with code that is not the same. */
  protectionCode: { role: AroundRef["role"] | "check"; name: string; evidence: Evidence; changed: string[]; requests: string[] }[];
  tables: { added: TableName[]; gone: TableName[]; /** Same table, declared in another package. */ moved: { name: string; before: TableName; after: TableName }[]; renamed: { name: string; app: string; before: string; after: string }[] };
  services: { added: string[]; gone: string[] };
  /** Functions behind requests whose code changed and that use data themselves, for the same reason. */
  functionsToRead: { name: string; evidence: Evidence; requests: string[] }[];
  /** False when nothing is different in what is compared. There can still be code to read, or nothing that could be compared. */
  hasChanges: boolean;
  /** Number of requests, and how many of the later ones have code that could not be read in full. */
  compared: { before: number; after: number; unread: number };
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
  /** True when it reaches data or a service, and nothing seems to decide who may call it. */
  isExposed: boolean;
}
export interface TableName {
  name: string;
  app: string;
  evidence: Evidence;
}
export interface ChangedRequest extends RequestName {
  isExposed: boolean;
  changes: Change[];
}
export interface Change {
  about: "protection" | "check" | Touched["kind"];
  /** `other-addresses` is for what still runs for a part of the requests, and no longer for the same part. */
  how: "found" | "not-found" | "sometimes" | "always" | "other-addresses" | "order";
  /** For `other-addresses` and `order`: how each version has it. */
  was?: string;
  now?: string;
  name: string;
  role?: AroundRef["role"];
  access?: Access;
  /** True for a layout in which nothing seems to decide who may see the page. */
  onlyDraws?: true;
  /** Where it is written, in the version that shows it. */
  evidence: Evidence;
  in: "before" | "after";
  /** False when the version that does not show it could not be read in full. */
  isCertain: boolean;
}

/** `/users/:id`, `/users/[id]` and `/users/{user_id}` are the same address. `/docs/[[...slug]]` also answers `/docs`, and `/docs/[...slug]` does not. */
const addressOf = (url: string) =>
  url
    .split("/")
    .map((segment) => (/^\[\[\.\.\.|^\{\*|^:\w+\*$/.test(segment) ? "**?" : /^\*|^\{\w+:path\}$|^\[\.\.\./.test(segment) ? "**" : /^(:|\[|\{)/.test(segment) ? segment.replace(/^(:\w+|\[\w+\]|\{\w+(:\w+)?\})/, "*") : segment))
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
  const aroundOf = (item: RequestSnapshot) => JSON.stringify(item.around.map(({ role, name, setup, sometimes, only }) => [role, name, setup, sometimes, only]));

  const [oldFolders, newFolders] = [before, after].map(({ files }) => new Set(files.flatMap((file) => [...file.matchAll(/\//g)].map(({ index }) => file.slice(0, index))))) as [Set<string>, Set<string>];
  /** `apps/shop` became `apps/store`: its files went there, and nothing is left or was there before. */
  const isRenamedFolder = (old: string, now: string) => {
    const key = `${old}|${now}`;
    const known = renamedFolders.get(key) ?? wasRenamed(old, now);
    renamedFolders.set(key, known);
    return known;
  };
  const renamedFolders = new Map<string, boolean>();
  const wasRenamed = (old: string, now: string) =>
    old !== now && (old === "" || !newFolders.has(old)) && (now === "" || !oldFolders.has(now)) && [...renamed].some(([from, to]) => from.startsWith(old && `${old}/`) && to === `${now && `${now}/`}${old === "" ? from : from.slice(old.length + 1)}`);
  const [oldServices, newServices] = [before, after].map(({ requests }) => new Set(requests.map((item) => item.app))) as [Set<string>, Set<string>];
  /** Two services of a monorepo can have the same addresses, and a route of one is not a route of the other. */
  const isSameService = (a: RequestSnapshot, b: RequestSnapshot) => a.app === b.app || isRenamedFolder(a.app, b.app) || (a.file === b.file && !newServices.has(a.app) && !oldServices.has(b.app));
  const pair = (keyBefore: (item: RequestSnapshot) => string | null, keyAfter: (item: RequestSnapshot) => string | null, rule: { single: boolean; test?: (a: RequestSnapshot, b: RequestSnapshot) => boolean; done?: (a: RequestSnapshot, b: RequestSnapshot) => void }) => {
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
      const take = (isPair: (a: RequestSnapshot, b: RequestSnapshot) => boolean) => {
        for (const item of items) {
          if (used.has(item)) continue;
          const index = waiting.findIndex((other) => (rule.test?.(item, other) ?? true) && isPair(item, other));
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
    if ((a.isStartUnknown === b.isStartUnknown && addressOf(a.url) !== addressOf(b.url)) || !isSameService(a, b)) moved.push({ before: describe(a), after: describe(b) });
  };
  pair((item) => `${item.app} ${place(item)}`, (item) => `${item.app} ${place(item)}`, { single: false });
  // The folder of the server was renamed, or the file that starts it moved.
  pair((item) => `${newFile(item.file)} ${place(item)}`, (item) => `${item.file} ${place(item)}`, { single: true, done: asMoved });
  pair(place, place, { single: true, test: (a, b) => isSameService(a, b) || a.code === b.code, done: asMoved });
  // `[...slug]` became `[[...slug]]`.
  const loosePlace = (item: RequestSnapshot) => place(item).replace("**?", "**");
  pair(loosePlace, loosePlace, { single: true, test: isSameService, done: asMoved });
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
  follow((old, now) => old.name === now.name && (isRenamedFolder(old.app, now.app) || (old.table === now.table && old.fieldCount === now.fieldCount)), true);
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

  // Next.js gives an address to the most precise route that answers it. Elsewhere the first one wins.
  const urls = new Map(["next-app-router", "next-pages-router"].map((framework) => [framework as RequestSnapshot["framework"], [...new Set(after.requests.filter((item) => item.framework?.startsWith("next")).map((item) => item.url))]]));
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

    const together = matchSurroundings(a.around, b.around, newFile);
    changes.push(...changedOrder(a, b, together));
    for (const [old, now] of together) {
      if (old && now) {
        // Half of the addresses of `/blog/[slug]` can stay half while being the other half.
        if (old.sometimes && now.sometimes && old.only && now.only && !isSameCoverage(b.url, old.only, now.only, urls.get(b.framework) ?? [])) changes.push({ about: "protection", how: "other-addresses", name: now.name, role: now.role, was: old.only.written, now: now.only.written, evidence: now.evidence, in: "after", isCertain: true });
        if (old.sometimes !== now.sometimes) changes.push({ about: "protection", how: now.sometimes ? "sometimes" : "always", name: now.name, role: now.role, ...(now.only ? { now: now.only.written } : {}), evidence: now.evidence, in: "after", isCertain: true });
        const names = [...differing(old.runs, now.runs), ...(old.setup === now.setup ? [] : [now.setup && now.name !== "inline function" ? now.setup.slice(0, 80) : now.name])];
        // A layout draws the page around another, so only what checks something in it counts.
        const asked = now.role === "layout" ? [...new Set([...names.filter(isCheck), ...differentWords(old.gates, now.gates)])] : names;
        if (asked.length > 0) noteCode(now.role, now.name, now.evidence, asked, b.label);
      } else if (now) changes.push({ about: "protection", how: "found", name: now.name, role: now.role, ...(now.onlyDraws ? { onlyDraws: true } : {}), evidence: now.evidence, in: "after", isCertain: isReadAround.before });
      else if (old) changes.push({ about: "protection", how: "not-found", name: old.name, role: old.role, ...(old.onlyDraws ? { onlyDraws: true } : {}), evidence: old.evidence, in: "before", isCertain: isReadAround.after });
    }

    const last = (name: string) => name.split(".").at(-1) as string;
    const had = new Set([...a.checks.map((item) => last(item.name)), ...a.checksAround.map(last), ...a.around.map((item) => last(item.name))]);
    const has = new Set([...b.checks.map((item) => last(item.name)), ...b.checksAround.map(last), ...b.around.map((item) => last(item.name))]);
    for (const check of b.checks) if (!had.has(last(check.name))) changes.push({ about: "check", how: "found", name: check.name, evidence: check.evidence, in: "after", isCertain: isRead.before });
    for (const check of a.checks) if (!has.has(last(check.name))) changes.push({ about: "check", how: "not-found", name: check.name, evidence: check.evidence, in: "before", isCertain: isRead.after });
    for (const check of b.checks) {
      const old = a.checks.find((item) => item.name === check.name);
      const [was, is] = [old && codeBefore.get(newKey(`${old.evidence.file}#${old.name}`)), after.code[`${check.evidence.file}#${check.name}`]];
      if (was && is && was !== is) noteCode("check", check.name, check.evidence, [check.name], b.label);
    }
    if (changes.length > 0) changed.push({ ...describe(b), isExposed: isExposed(b, after), changes });
    // Most of what changes in a page is how it looks, unless it opens the data itself or asks who is there.
    if (a.body !== b.body && (!b.isPage || a.usesData || b.usesData || differentWords(a.gates, b.gates).length > 0)) toRead.push(describe(b));
  }

  const actions = new Set(before.actions.map((item) => newKey(item.key)));
  for (const { name, key, file, line } of after.actions) if (actions.has(key) && codeBefore.get(key) !== after.code[key]) toRead.push({ label: `Server Action ${name}`, app: "", evidence: { file, line } });

  // Handlers and Server Actions are listed as such.
  const listed = new Set([...after.requests.flatMap((item) => item.bodyKeys), ...after.actions.map((item) => item.key)]);
  const functionsToRead = after.functions
    .filter(({ key }) => !listed.has(key) && codeBefore.has(key) && codeBefore.get(key) !== after.code[key])
    .map(({ name, evidence, requests }) => ({ name, evidence, requests: [...requests].sort() }))
    .sort((a, b) => b.requests.length - a.requests.length || (a.name < b.name ? -1 : 1));

  const table = ({ name, app, file, line }: Snapshot["tables"][number]): TableName => ({ name, app, evidence: { file, line } });
  const services = (from: Snapshot, other: Snapshot) => from.services.filter((item) => !other.services.some(({ id }) => id === item.id)).map((item) => item.label).sort();

  const byLabel = (a: RequestName, b: RequestName) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);
  const diff: Omit<ArchitectureDiff, "hasChanges"> = {
    requests: {
      added: right.map((item) => ({ ...describe(item), ...summary(item), isCertain: !before.hasUnreadRoutes, isExposed: isExposed(item, after) })).sort(byLabel),
      gone: left.map((item) => ({ ...describe(item), ...summary(item), isCertain: !after.hasUnreadRoutes, isExposed: isExposed(item, before) })).sort(byLabel),
      moved: moved.sort((a, b) => byLabel(a.after, b.after)),
      changed: changed.sort(byLabel),
      toRead: toRead.sort(byLabel),
    },
    protectionCode: [...codeChanges.values()].sort((a, b) => b.requests.length - a.requests.length || (a.name < b.name ? -1 : 1)),
    tables: {
      added: addedTables.map(table),
      gone: goneTables.map(table),
      moved: before.tables.flatMap((old) => {
        const item = became.get(old.key);
        return item && old.app !== item.app && old.file !== item.file && !isRenamedFolder(old.app, item.app) ? [{ name: item.name, before: table(old), after: table(item) }] : [];
      }),
      renamed: before.tables.flatMap((old) => {
        const item = became.get(old.key);
        return item && old.table !== item.table ? [{ name: item.name, app: item.app, before: old.table, after: item.table }] : [];
      }),
    },
    services: { added: services(after, before), gone: services(before, after) },
    functionsToRead,
    compared: { before: before.requests.length, after: after.requests.length, unread: after.requests.filter((item) => item.unread > 0 || item.unreadAround > 0).length },
    // The same limit in both versions is said once, with the numbers of the later one.
    notCompared: [...new Map([...before.limits, ...after.limits].filter((limit) => /\b(not shown|not analysed|[Oo]nly the first is shown)\b/.test(limit)).map((limit) => [limit.replace(/\d+/g, "#"), limit])).values()],
  };
  const { requests, tables } = diff;
  return { ...diff, hasChanges: [requests.added, requests.gone, requests.moved, requests.changed, diff.protectionCode, tables.added, tables.gone, tables.moved, tables.renamed, diff.services.added, diff.services.gone].some((list) => list.length > 0) };
}

/** Words that only one of the two versions has. */
const differentWords = (a: string[] = [], b: string[] = []) => [...a.filter((word) => !b.includes(word)), ...b.filter((word) => !a.includes(word))].sort();

/** Reading a table or calling a payment service counts. Sending a measure or checking the shape of data does not. */
const isExposed = (item: RequestSnapshot, { services }: Snapshot) =>
  !item.isGuarded && item.touches.some(({ kind, key }) => kind === "table" || kind === "raw-sql" || (kind === "service" && !/^(auth|analytics|monitoring)$/.test(services.find(({ id }) => id === key)?.category ?? "")));
const describe = (item: RequestSnapshot): RequestName => ({ label: item.label, app: item.app, evidence: { file: item.file, line: item.line } });
const summary = (item: RequestSnapshot) => ({
  isRead: item.unread === 0 && item.unreadAround === 0,
  touches: [...new Set(item.touches.map(({ access, name }) => (access === "uses" ? name : `${access} ${name}`)))].sort(),
  // A layout draws the page around it, and says little about who may see it.
  protections: [...new Set([...item.around.filter(({ role }) => role !== "layout").map(({ name }) => name), ...item.checks.filter(({ isNear }) => isNear).map(({ name }) => name)])],
});

/** What runs around both versions of a request, when it no longer runs in the same order. */
function changedOrder(a: RequestSnapshot, b: RequestSnapshot, together: [Surrounding | null, Surrounding | null][]): Change[] {
  const kept = together.flatMap(([old, now]) => (old && now ? [{ old, now, was: a.around.indexOf(old), is: b.around.indexOf(now) }] : [])).sort((x, y) => x.was - y.was);
  return [...new Set(kept.map(({ now }) => now.role))].flatMap((role): Change[] => {
    // How layouts are nested is told by their folders.
    const same = role === "layout" ? [] : kept.filter(({ now }) => now.role === role);
    // Outside Express, the order between two files is not read from the code.
    const isOrdered = (x: (typeof kept)[number], y: (typeof kept)[number]) => b.framework === "express" || (x.old.evidence.file === y.old.evidence.file && x.now.evidence.file === y.now.evidence.file);
    const turned = same.filter((x) => same.some((y) => x !== y && isOrdered(x, y) && x.was < y.was !== x.is < y.is));
    if (turned.length === 0) return [];
    const now = [...turned].sort((x, y) => x.is - y.is);
    const names = (list: typeof kept) => list.map((item) => item.now.name).join(", ");
    return [{ about: "protection", how: "order", name: names(now), role, was: names(turned), now: names(now), evidence: (now[0] as (typeof kept)[number]).now.evidence, in: "after", isCertain: true }];
  });
}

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
