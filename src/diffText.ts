import type { ArchitectureDiff, Change, ChangedRequest, RequestChange } from "./diff.js";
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
export const isAboutProtection = (change: Change) => change.about === "protection" || change.about === "check";
export const isLoss = (change: Change) => change.how !== "found" && change.how !== "always";
export const folderName = (app: string) => app || "the root";

/** The numbers that say at a glance what a change does. A guard that is gone from ten requests counts once. */
export function summarise(diff: ArchitectureDiff) {
  return {
    protectionsToCheck: group(diff.requests.changed, (change) => isAboutProtection(change) && isLoss(change)).length,
    requestsAdded: diff.requests.added.length,
    requestsGone: diff.requests.gone.length,
    dataAdded: group(diff.requests.changed, (change) => !isAboutProtection(change) && change.how === "found").length,
  };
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

export function diffText(diff: ArchitectureDiff): string[] {
  const lines: string[] = [];
  const section = (title: string, content: string[]) => {
    if (content.length > 0) lines.push("", title, ...content.map((line) => `  ${line}`));
  };
  const { requests, tables, services } = diff;
  if (!diff.hasChanges) lines.push("", "No difference found in requests, protections, data, tables or services.");

  const protections = group(requests.changed, isAboutProtection);
  const lost = protections.filter(({ change }) => isLoss(change));
  const write = ({ change, labels, unsure, place }: (typeof protections)[number]): string[] => [
    `${isLoss(change) ? "!" : "+"} ${sentence(change)}${change.how === "found" || change.how === "not-found" ? ` ${count(labels.length, "request")}` : ""}: ${list(labels)}`,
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
    `${sign} ${item.label}  ${at(item.evidence)}${item.isCertain ? "" : sign === "+" ? "  (may not be new)" : "  (may still exist)"}`,
    `    ${item.touches.length > 0 ? list(item.touches) : "no table or service found"}; ${item.protections.length > 0 ? `behind ${list(item.protections)}` : "no protection found around it"}${item.isRead ? "" : "; part of its code could not be read"}`,
  ];
  section("Requests added", requests.added.flatMap(request("+")));
  section("Requests no longer found", requests.gone.flatMap(request("-")));
  const folder = folderName;
  section("Requests that moved", requests.moved.map(({ before, after }) => `~ ${before.label}${before.app === after.app ? ` is now ${after.label}` : ` of ${folder(before.app)} is now ${after.label === before.label ? "" : `${after.label} `}in ${folder(after.app)}`}  ${at(after.evidence)}`));

  section(
    "Data and services reached",
    group(requests.changed, (change) => !isAboutProtection(change)).flatMap(({ change, labels, unsure, place }) => [
      `${change.how === "found" ? "+" : "-"} ${sentence(change)}: ${list(labels)}`,
      `    ${change.in === "before" ? "it was at" : "see"} ${place}${unsure === 0 ? "" : change.how === "found" ? ", and it may not be new" : ", and it may still happen"}`,
    ])
  );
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
  section("Not compared", diff.notCompared.map((limit) => `? ${limit}`));
  return lines;
}
