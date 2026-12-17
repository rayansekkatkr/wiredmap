import type { ArchitectureDiff, RequestChange } from "./diff.js";
import { count, folderName, group, isAboutProtection, isLoss, ROLES, sentence, summarise, UNREAD } from "./diffText.js";
import type { Evidence } from "./types.js";

/** Past these, items are counted. The JSON file holds them all. */
const MOST_NAMES = 6;
const MOST_ITEMS = 20;
/** GitHub refuses a comment of more than 65,536 characters. */
const LONGEST = 60_000;

/**
 * Text that comes from the project, such as the name of a file. Whoever opens a pull request chooses it, so it
 * only ever appears as code: nothing in it can become a link, a mention of someone, an image or a hidden comment.
 */
export function code(text: string): string {
  const line = text.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim();
  const short = line.length > 160 ? `${line.slice(0, 159)}…` : line;
  const fence = "`".repeat(Math.max(0, ...[...short.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
  return short === "" ? "` `" : fence.length > 1 ? `${fence} ${short} ${fence}` : `\`${short}\``;
}
/** A sentence of the scan, which can hold names of the project. Words that are not plain ones are written as code. */
const plain = (text: string) =>
  text
    .split(/\s+/)
    .map((word) => {
      const [, start = "", inside = "", end = ""] = word.match(/^([("]*)(.*?)([)",.;:]*)$/) ?? [];
      return /^[A-Za-z0-9'-]*(\(s\)?)?$/.test(inside) ? word : `${start}${code(inside)}${end}`;
    })
    .join(" ");

export interface Place {
  /** Address of the repository on GitHub, when it is known. */
  repository: string | null;
  /** The commits compared. Files that are not committed have no link. */
  from: string | null;
  to: string | null;
  /** Folder that was scanned, inside the repository. */
  folder: string;
  toolVersion: string;
}

/** The result for a pull request: what to check first, and the rest folded. */
export function diffMarkdown(diff: ArchitectureDiff, place: Place): string {
  const names = (list: string[]) => `${list.slice(0, MOST_NAMES).map(code).join(", ")}${list.length > MOST_NAMES ? ` and ${list.length - MOST_NAMES} more` : ""}`;
  const at = ({ file, line }: Evidence, side: "before" | "after" = "after", lines = [line]) => {
    const label = code(`${file}:${lines.slice(0, MOST_NAMES).join(", ")}`);
    const commit = side === "before" ? place.from : place.to;
    if (!place.repository || !commit) return label;
    const path = [...place.folder.split("/").filter(Boolean), ...file.split("/")].map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)).join("/");
    return `[${label}](${place.repository}/blob/${commit}/${path}#L${lines[0] ?? line})`;
  };
  const items = (list: string[]) => [...list.slice(0, MOST_ITEMS), ...(list.length > MOST_ITEMS ? [`- and ${list.length - MOST_ITEMS} more, in \`diff.json\``] : [])].join("\n");
  const { requests, tables, services } = diff;

  const protections = group(requests.changed, isAboutProtection).map((item) => {
    const { change, labels, unsure, lines } = item;
    const details = [
      ...(change.was !== undefined && change.now !== undefined ? [change.how === "order" ? `It was ${code(change.was)}, and is now ${code(change.now)}.` : `It was for ${code(change.was)}, and is now for ${code(change.now)}.`] : change.now ? [`It is now for ${code(change.now)}.`] : []),
      `${change.in === "before" ? "It was at" : "See"} ${at(change.evidence, change.in, lines)}.`,
      ...(unsure === 0 ? [] : [change.how === "found" ? `It may not be new: ${UNREAD.before}.` : `It may still run: ${unsure === labels.length ? UNREAD.all : UNREAD.some(unsure)}.`]),
    ];
    return { isLoss: isLoss(change), text: `- ${sentence(change, code)}${change.how === "found" || change.how === "not-found" ? ` ${count(labels.length, "request")}` : ""}: ${names(labels)}  \n  ${details.join(" ")}` };
  });
  const request = (side: "before" | "after") => (item: RequestChange) =>
    `- ${code(item.label)} at ${at(item.evidence, side)}${item.isCertain ? "" : side === "after" ? " (may not be new)" : " (may still exist)"}  \n  ${item.touches.length > 0 ? `Reaches ${names(item.touches)}` : "No table or service found"}, ${item.protections.length > 0 ? `behind ${names(item.protections)}` : "**no protection found around it**"}.${item.isRead ? "" : " Part of its code could not be read."}`;
  const table = ({ name, app }: { name: string; app: string }) => (app ? `${code(name)} of ${code(app)}` : code(name));

  const sections: { title: string; list: string[]; isFolded?: boolean }[] = [
    { title: "Protections and middleware to check", list: protections.filter((item) => item.isLoss).map((item) => item.text) },
    { title: "Requests added", list: requests.added.map(request("after")) },
    { title: "Requests no longer found", list: requests.gone.map(request("before")) },
    { title: "Requests that moved", list: requests.moved.map(({ before, after }) => `- ${code(before.label)}${before.app === after.app ? ` is now ${code(after.label)}` : ` of ${code(folderName(before.app))} is now ${after.label === before.label ? "" : `${code(after.label)} `}in ${code(folderName(after.app))}`} at ${at(after.evidence)}`) },
    { title: "Services", list: [...services.added.map((name) => `- ${code(name)} is now used`), ...services.gone.map((name) => `- ${code(name)} is no longer seen in the code`)] },
    { title: "Protections and middleware added", isFolded: true, list: protections.filter((item) => !item.isLoss).map((item) => item.text) },
    {
      title: "Protections and middleware whose code changed",
      isFolded: true,
      list: diff.protectionCode.map(({ name, role, evidence, changed, requests: labels }) => `- ${code(name)} (${ROLES[role]}), around ${count(labels.length, "request")}, at ${at(evidence)}${changed.length === 1 && changed[0] === name ? "" : `  \n  Changed: ${names(changed)}`}`),
    },
    {
      title: "Data and services reached",
      isFolded: true,
      list: group(requests.changed, (change) => !isAboutProtection(change)).map(({ change, labels, unsure, lines }) => `- ${sentence(change, code)}: ${names(labels)}  \n  ${change.in === "before" ? "It was at" : "See"} ${at(change.evidence, change.in, lines)}.${unsure === 0 ? "" : change.how === "found" ? " It may not be new." : " It may still happen."}`),
    },
    {
      title: "Tables",
      isFolded: true,
      list: [
        ...tables.added.map((item) => `- ${table(item)} is new, at ${at(item.evidence)}`),
        ...tables.gone.map((item) => `- ${table(item)} is no longer declared. It was at ${at(item.evidence, "before")}`),
        ...tables.moved.map(({ name, before, after }) => `- ${code(name)} of ${code(folderName(before.app))} is now declared in ${code(folderName(after.app))}, at ${at(after.evidence)}`),
        ...tables.renamed.map((item) => `- ${table(item)} is stored in ${code(item.after)} instead of ${code(item.before)}`),
      ],
    },
    { title: "Handlers to read yourself", isFolded: true, list: requests.toRead.map((item) => `- ${code(item.label)} at ${at(item.evidence)}`) },
    { title: "Not compared", isFolded: true, list: diff.notCompared.map((limit) => `- ${plain(limit)}`) },
  ];

  const { protectionsToCheck, requestsAdded, requestsGone, dataAdded } = summarise(diff);
  const facts = [
    ...(protectionsToCheck > 0 ? [`**${count(protectionsToCheck, "protection")} to check**`] : []),
    ...(requestsAdded > 0 ? [`${count(requestsAdded, "request")} added`] : []),
    ...(requestsGone > 0 ? [`${count(requestsGone, "request")} no longer found`] : []),
    ...(dataAdded > 0 ? [`${count(dataAdded, "new access", "new accesses")} to data or services`] : []),
  ];
  const top = `## ${diff.hasChanges ? "What this change does to the app" : "No change to the architecture found"}\n\n${diff.hasChanges ? (facts.length > 0 ? facts.join(" · ") : "Some code around the requests changed.") : "Requests, protections, data and services are the same as before."}`;
  const short = (commit: string | null) => (commit ? `\`${commit.slice(0, 7)}\`` : "your files");
  const bottom = `<sub>"No longer found" is not proof that something was removed: only what the scan can read is compared. ${short(place.from)} → ${short(place.to)}${place.folder ? `, in ${code(place.folder)}` : ""} · Made by <a href="https://github.com/rayansekkatkr/wiredmap">Wiredmap</a> ${place.toolVersion}</sub>`;

  const parts = [top];
  let length = top.length + bottom.length;
  for (const { title, list, isFolded } of sections) {
    if (list.length === 0) continue;
    const hint = title === "Handlers to read yourself" ? "Their own code changed. A condition written there, such as a test on the owner of a row, is not compared.\n\n" : "";
    const text = isFolded ? `<details>\n<summary>${title} (${list.length})</summary>\n\n${hint}${items(list)}\n\n</details>` : `### ${title}\n\n${items(list)}`;
    length += text.length + 2;
    if (length > LONGEST) {
      parts.push("This report is too long to be shown whole. The rest is in `diff.json`.");
      break;
    }
    parts.push(text);
  }
  return `${[...parts, bottom].join("\n\n")}\n`;
}
