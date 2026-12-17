import type { ArchitectureDiff, Change, ChangedRequest, RequestChange } from "./diff.js";
import { isCheck } from "./snapshot.js";
import type { Evidence } from "./types.js";

/** Past this many, requests are counted instead of listed. The JSON file holds them all. */
const MOST_NAMES = 6;
const MOST_READ = 10;
const at = ({ file, line }: Evidence) => `${file}:${line}`;
export const count = (number: number, one: string, many = `${one}s`) => `${number} ${number === 1 ? one : many}`;
const list = (names: string[]) => (names.length > MOST_NAMES ? `${names.slice(0, MOST_NAMES).join(", ")} and ${names.length - MOST_NAMES} more` : names.join(", "));

export const ROLES: Record<string, string> = { middleware: "middleware", layout: "layout", guard: "guard", dependency: "dependency", interceptor: "interceptor", pipe: "pipe", check: "check, by its name" };

/** `say` writes the names that come from the project, which a terminal shows as they are. */
export function sentence(change: Change, say: (name: string) => string = (name) => name): string {
  const name = say(change.name);
  const role = change.role ? ` (${ROLES[change.role]})` : "";
  if (change.about === "protection") {
    if (change.how === "order") return `What runs before the code runs in another order`;
    if (change.how === "other-addresses") return `${name}${role} runs for some addresses only, and they are not the same`;
    if (change.how === "sometimes") return `${name}${role} now runs for some requests only`;
    if (change.how === "always") return `${name}${role} now runs for every request`;
    return change.how === "found" ? `${name}${role} now runs around` : `${name}${role} is no longer found around`;
  }
  if (change.about === "check") return change.how === "found" ? `${name} is now called by` : `${name} is no longer found in`;
  const verb = change.access === "reads" ? "read" : change.access === "writes" ? "write to" : "use";
  return change.how === "found" ? `Now ${verb} ${name}` : `No longer seen to ${verb} ${name}`;
}

/** Why something missing on one side could still be there. */
export const UNREAD = {
  before: "the earlier version could not be read in full",
  all: "this code could not be read in full",
  some: (number: number) => `the code of ${number} of them could not be read in full`,
};
export const isAboutProtection = (change: Change) => (change.about === "protection" || change.about === "check") && !change.onlyDraws;
/** A layout that only draws what is around a page. */
export const isAboutLayout = (change: Change) => change.onlyDraws === true;
const isAboutData = (change: Change) => !isAboutProtection(change) && !isAboutLayout(change);
export const dataChanges = (requests: ChangedRequest[]) => group(requests, isAboutData);
export const isLoss = (change: Change) => change.how !== "found" && change.how !== "always";
export const folderName = (app: string) => app || "the root";

/** The numbers that say at a glance what a change does. A guard that is gone from ten requests counts once. */
export function summarise(diff: ArchitectureDiff) {
  const { requests, tables, services } = diff;
  const accesses = (how: Change["how"]) => dataChanges(requests.changed).filter(({ change }) => change.how === how).length;
  return {
    protectionsToCheck: group(requests.changed, (change) => isAboutProtection(change) && isLoss(change)).length,
    /** New requests that reach data or a service, with nothing around them that seems to decide who may call them. */
    requestsToCheck: requests.added.filter((item) => item.isExposed).length,
    handlersToRead: requests.toRead.length,
    functionsToRead: diff.functionsToRead.length,
    requestsAdded: requests.added.length,
    /** How many of those could have been there before, in a part that was not read. */
    requestsMaybeNew: requests.added.filter((item) => !item.isCertain).length,
    requestsGone: requests.gone.length,
    requestsMoved: requests.moved.length,
    dataAdded: accesses("found"),
    dataGone: accesses("not-found"),
    protectionsAdded: group(requests.changed, (change) => isAboutProtection(change) && !isLoss(change)).length,
    protectionsChanged: diff.protectionCode.filter(isProtection).length,
    /** Such as a pipe or a logger. */
    middlewareChanged: diff.protectionCode.filter((item) => !isProtection(item)).length,
    layoutsChanged: new Set(requests.changed.flatMap((request) => request.changes.filter(isAboutLayout).map((change) => change.name))).size,
    tablesChanged: tables.added.length + tables.gone.length + tables.moved.length + tables.renamed.length,
    servicesAdded: services.added.length,
    servicesGone: services.gone.length,
  };
}

/** Whether something decides who may go on, as far as its role and its name tell. The others parse or log. A layout is only here when a check in it changed. */
export const isProtection = ({ role, name }: ArchitectureDiff["protectionCode"][number]) => role === "guard" || role === "check" || role === "layout" || isCheck(name) || (role === "middleware" && name === "middleware");

/** `inconclusive` is for a project where no request is found: that nothing differs then says nothing about it. */
export type Status = "changes" | "to-read" | "no-changes" | "inconclusive";
export function statusOf(diff: ArchitectureDiff): Status {
  if (diff.compared.before + diff.compared.after === 0) return "inconclusive";
  if (diff.hasChanges) return "changes";
  return diff.requests.toRead.length + diff.functionsToRead.length > 0 ? "to-read" : "no-changes";
}
export const FRAMEWORKS = "Next.js, Express, NestJS and FastAPI";
/** What to know before reading anything else, when one version has no request or neither has. */
export function warningOf({ compared }: ArchitectureDiff): string | null {
  if (compared.before + compared.after === 0) return `No request was found in either version, so nothing is known about protections or data. Wiredmap reads ${FRAMEWORKS}. In a repository with several apps, choose the folder of one of them.`;
  if (compared.after === 0) return "No request is found any more in the new version. Either they are all gone, or they are now written in a way that the scan does not read.";
  if (compared.before === 0) return "No request was found in the earlier version, so all of them are shown as added.";
  return null;
}

/** The same change often touches many requests, such as a guard taken off a controller. */
export function group(requests: ChangedRequest[], about: (change: Change) => boolean) {
  const groups = new Map<string, { change: Change; labels: string[]; lines: Set<number>; unsure: number }>();
  for (const request of requests) {
    for (const change of request.changes.filter(about)) {
      const key = `${sentence(change)} ${change.was} ${change.now} ${change.in} ${change.evidence.file}`;
      const known = groups.get(key) ?? { change, labels: [], lines: new Set<number>(), unsure: 0 };
      known.labels.push(request.label);
      known.lines.add(change.evidence.line);
      if (!change.isCertain) known.unsure++;
      groups.set(key, known);
    }
  }
  return [...groups.values()]
    .map(({ change, labels, lines, unsure }) => ({ change, labels, unsure, lines: [...lines].sort((a, b) => a - b), place: `${change.evidence.file}:${list([...lines].sort((a, b) => a - b).map(String))}` }))
    .sort((a, b) => b.labels.length - a.labels.length);
}

/** Those to look at first: what writes, then what reads. */
export function exposedFirst(added: RequestChange[]): RequestChange[] {
  const isWriting = (item: RequestChange) => item.touches.some((touch) => touch.startsWith("writes "));
  return [...added.filter((item) => item.isExposed && isWriting(item)), ...added.filter((item) => item.isExposed && !isWriting(item))];
}

export function diffText(diff: ArchitectureDiff): string[] {
  const lines: string[] = [];
  const section = (title: string, content: string[]) => {
    if (content.length > 0) lines.push("", title, ...content.map((line) => `  ${line}`));
  };
  const { requests, tables, services } = diff;
  const warning = warningOf(diff);
  if (warning) lines.push("", warning);
  const status = statusOf(diff);
  if (status === "no-changes") lines.push("", `No difference found in what could be compared: requests, protections, data, tables and services.`);
  if (status === "to-read") lines.push("", "No difference found in what could be compared, but some code has to be read.");

  const protections = group(requests.changed, isAboutProtection);
  const lost = protections.filter(({ change }) => isLoss(change));
  const write = ({ change, labels, unsure, place }: (typeof protections)[number]): string[] => [
    `${!isLoss(change) ? "+" : isAboutLayout(change) ? "-" : "!"} ${sentence(change)}${change.how === "found" || change.how === "not-found" ? ` ${count(labels.length, "request")}` : ""}: ${list(labels)}`,
    ...(change.was !== undefined && change.now !== undefined ? [change.how === "order" ? `    it was ${change.was}, and is now ${change.now}` : `    it was for ${change.was}, and is now for ${change.now}`] : change.now ? [`    it is now for ${change.now}`] : []),
    `    ${change.in === "before" ? "it was at" : "see"} ${place}`,
    ...(unsure === 0 ? [] : change.how === "found" ? [`    it may not be new: ${UNREAD.before}`] : [`    it may still run: ${unsure === labels.length ? UNREAD.all : UNREAD.some(unsure)}`]),
  ];
  section("Protections and middleware to check", lost.flatMap(write));
  section("Protections and middleware added", protections.filter(({ change }) => !isLoss(change)).flatMap(write));
  section(
    "Protections and middleware whose code changed",
    diff.protectionCode.map(({ name, role, evidence, changed, requests: labels }) => `~ ${name} (${ROLES[role]}), ${count(labels.length, "request")}: ${at(evidence)}${changed.length === 1 && changed[0] === name ? "" : `\n      changed: ${list(changed)}`}`).flatMap((line) => line.split("\n"))
  );

  const request = (sign: string) => (item: RequestChange): string[] => [
    `${sign === "+" && item.isExposed ? "!" : sign} ${item.label}  ${at(item.evidence)}${item.isCertain ? "" : sign === "+" ? "  (may not be new)" : "  (may still exist)"}`,
    `    ${item.touches.length > 0 ? list(item.touches) : "no table or service found"}; ${item.protections.length > 0 ? `behind ${list(item.protections)}` : "no protection found around it"}${item.isExposed && item.protections.length > 0 ? ", none of which is recognised as a protection" : ""}${item.isRead ? "" : "; part of its code could not be read"}`,
  ];
  section("New requests that reach data or a service, with no protection recognised", exposedFirst(requests.added).flatMap(request("+")));
  section("Requests added", requests.added.filter((item) => !item.isExposed).flatMap(request("+")));
  section("Requests no longer found", requests.gone.flatMap(request("-")));
  const folder = folderName;
  section("Requests that moved", requests.moved.map(({ before, after }) => `~ ${before.label}${before.app === after.app ? ` is now ${after.label}` : ` of ${folder(before.app)} is now ${after.label === before.label ? "" : `${after.label} `}in ${folder(after.app)}`}  ${at(after.evidence)}`));

  section(
    "Data and services reached",
    dataChanges(requests.changed).flatMap(({ change, labels, unsure, place }) => [
      `${change.how === "found" ? "+" : "-"} ${sentence(change)}: ${list(labels)}`,
      `    ${change.in === "before" ? "it was at" : "see"} ${place}${unsure === 0 ? "" : change.how === "found" ? ", and it may not be new" : ", and it may still happen"}`,
    ])
  );
  section("Layouts that changed, in which no check was recognised", group(requests.changed, isAboutLayout).flatMap(write));
  const table = ({ name, app }: { name: string; app: string }) => (app ? `${name} (${app})` : name);
  section("Tables", [
    ...tables.added.map((item) => `+ ${table(item)}  ${at(item.evidence)}`),
    ...tables.gone.map((item) => `- ${table(item)}, no longer declared  it was at ${at(item.evidence)}`),
    ...tables.moved.map(({ name, before, after }) => `~ ${name} of ${folder(before.app)} is now declared in ${folder(after.app)}  ${at(after.evidence)}`),
    ...tables.renamed.map((item) => `~ ${table(item)} is stored in ${item.after} instead of ${item.before}`),
  ]);
  section("Services", [...services.added.map((name) => `+ ${name}`), ...services.gone.map((name) => `- ${name}, no longer seen in the code`)]);
  section("Requests to read: their own code changed, and a condition written there is not compared", [
    ...requests.toRead.slice(0, MOST_READ).map((item) => `~ ${item.label}  ${at(item.evidence)}`),
    ...(requests.toRead.length > MOST_READ ? [`  and ${requests.toRead.length - MOST_READ} more, in diff.json`] : []),
  ]);
  section("Functions to read: they use data, and their code changed", [
    ...diff.functionsToRead.slice(0, MOST_READ).map((item) => `~ ${item.name}  ${at(item.evidence)}, run by ${list(item.requests)}`),
    ...(diff.functionsToRead.length > MOST_READ ? [`  and ${diff.functionsToRead.length - MOST_READ} more, in diff.json`] : []),
  ]);
  section("Not compared", diff.notCompared.map((limit) => `? ${limit}`));
  return lines;
}
