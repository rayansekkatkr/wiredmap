import type { ArchitectureDiff, RequestChange } from "./diff.js";
import { count, dataChanges, exposedFirst, folderName, group, isAboutLayout, isAboutProtection, isLoss, isProtection, ROLES, sentence, statusOf, summarise, UNREAD, warningOf } from "./diffText.js";
import type { Evidence } from "./types.js";

/** Past these, items are counted. The JSON file holds them all. */
const MOST_NAMES = 6;
const MOST_ITEMS = 20;
/** How many of the others still have their name written. */
const MOST_NAMED = 60;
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

/** One line of a section, and the name that stands for it when there is no room for the line. */
interface Item {
  name: string;
  text: string;
}

/** The result for a pull request: what to check first, and the rest folded. */
export function diffMarkdown(diff: ArchitectureDiff, place: Place): string {
  const names = (list: string[]): string => `${list.slice(0, MOST_NAMES).map(code).join(", ")}${list.length > MOST_NAMES ? ` and ${list.length - MOST_NAMES} more` : ""}`;
  const at = ({ file, line }: Evidence, side: "before" | "after" = "after", lines = [line]) => {
    const label = code(`${file}:${lines.slice(0, MOST_NAMES).join(", ")}`);
    const commit = side === "before" ? place.from : place.to;
    if (!place.repository || !commit) return label;
    const path = [...place.folder.split("/").filter(Boolean), ...file.split("/")].map((part) => encodeURIComponent(part).replace(/[!'()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)).join("/");
    return `[${label}](${place.repository}/blob/${commit}/${path}#L${lines[0] ?? line})`;
  };
  const { requests, tables, services } = diff;

  const around = (item: ReturnType<typeof group>[number]) => {
    const { change, labels, unsure, lines } = item;
    const details = [
      ...(change.was !== undefined && change.now !== undefined ? [change.how === "order" ? `It was ${code(change.was)}, and is now ${code(change.now)}.` : `It was for ${code(change.was)}, and is now for ${code(change.now)}.`] : change.now ? [`It is now for ${code(change.now)}.`] : []),
      `${change.in === "before" ? "It was at" : "See"} ${at(change.evidence, change.in, lines)}.`,
      ...(unsure === 0 ? [] : [change.how === "found" ? `It may not be new: ${UNREAD.before}.` : `It may still run: ${unsure === labels.length ? UNREAD.all : UNREAD.some(unsure)}.`]),
    ];
    return { isLoss: isLoss(change), name: change.name, text: `- ${sentence(change, code)}${change.how === "found" || change.how === "not-found" ? ` ${count(labels.length, "request")}` : ""}: ${names(labels)}  \n  ${details.join(" ")}` };
  };
  const protections = group(requests.changed, isAboutProtection).map(around);
  const request = (side: "before" | "after") => (item: RequestChange): Item => ({
    name: item.label,
    text: `- ${code(item.label)} at ${at(item.evidence, side)}${item.isCertain ? "" : side === "after" ? " (may not be new)" : " (may still exist)"}  \n  ${item.touches.length > 0 ? `Reaches ${names(item.touches)}.` : "No table or service found."} ${item.protections.length > 0 ? `${side === "after" ? "It runs" : "It ran"} behind ${names(item.protections)}.` : "No protection was recognised around it."}${item.isRead ? "" : " Part of its code could not be read."}`,
  });
  const table = ({ name, app }: { name: string; app: string }) => (app ? `${code(name)} of ${code(app)}` : code(name));

  const changedCode = ({ name, role, evidence, changed, requests: labels }: ArchitectureDiff["protectionCode"][number]): Item => ({
    name,
    text: `- ${code(name)} (${ROLES[role]}), around ${count(labels.length, "request")}, at ${at(evidence)}${changed.length === 1 && changed[0] === name ? "" : `  \n  Changed: ${names(changed)}`}`,
  });

  const sections: { title: string; list: Item[]; hint?: string; isFolded?: boolean }[] = [
    { title: "Protections and middleware to check", list: protections.filter((item) => item.isLoss) },
    { title: "New requests that reach data or a service, with no protection recognised", list: exposedFirst(requests.added).map(request("after")) },
    { title: "Protections whose code changed", list: diff.protectionCode.filter(isProtection).map(changedCode) },
    {
      title: "Code to read yourself",
      hint: "This code changed. A condition written in it, such as a test on the owner of a row, is not compared.",
      list: [
        ...requests.toRead.map((item) => ({ name: item.label, text: `- ${code(item.label)} at ${at(item.evidence)}` })),
        ...diff.functionsToRead.map((item) => ({ name: item.name, text: `- ${code(item.name)} at ${at(item.evidence)}, run by ${names(item.requests)}` })),
      ],
    },
    { title: "Requests added", list: requests.added.filter((item) => !item.isExposed).map(request("after")) },
    { title: "Requests no longer found", list: requests.gone.map(request("before")) },
    { title: "Requests that moved", list: requests.moved.map(({ before, after }) => ({ name: after.label, text: `- ${code(before.label)}${before.app === after.app ? ` is now ${code(after.label)}` : ` of ${code(folderName(before.app))} is now ${after.label === before.label ? "" : `${code(after.label)} `}in ${code(folderName(after.app))}`} at ${at(after.evidence)}` })) },
    {
      title: "Data and services reached",
      list: dataChanges(requests.changed)
        .sort((a, b) => Number(b.change.how === "found") - Number(a.change.how === "found"))
        .map(({ change, labels, unsure, lines }) => {
          const open = change.how === "found" ? labels.filter((label) => requests.changed.some((item) => item.label === label && item.isExposed)) : [];
          return { name: change.name, text: `- ${sentence(change, code)}: ${names(labels)}  \n  ${change.in === "before" ? "It was at" : "See"} ${at(change.evidence, change.in, lines)}.${unsure === 0 ? "" : change.how === "found" ? " It may not be new." : " It may still happen."}${open.length === 0 ? "" : ` No protection was recognised around ${open.length === labels.length ? (open.length === 1 ? "this request" : "these requests") : names(open)}.`}` };
        }),
    },
    { title: "Services", list: [...services.added.map((name) => ({ name, text: `- ${code(name)} is now used` })), ...services.gone.map((name) => ({ name, text: `- ${code(name)} is no longer seen in the code` }))] },
    { title: "Protections and middleware added", isFolded: true, list: protections.filter((item) => !item.isLoss) },
    { title: "Middleware whose code changed", isFolded: true, list: diff.protectionCode.filter((item) => !isProtection(item)).map(changedCode) },
    { title: "Layouts that changed, in which no check was recognised", isFolded: true, list: group(requests.changed, isAboutLayout).map(around) },
    {
      title: "Tables",
      isFolded: true,
      list: [
        ...tables.added.map((item) => ({ name: item.name, text: `- ${table(item)} is new, at ${at(item.evidence)}` })),
        ...tables.gone.map((item) => ({ name: item.name, text: `- ${table(item)} is no longer declared. It was at ${at(item.evidence, "before")}` })),
        ...tables.moved.map(({ name, before, after }) => ({ name, text: `- ${code(name)} of ${code(folderName(before.app))} is now declared in ${code(folderName(after.app))}, at ${at(after.evidence)}` })),
        ...tables.renamed.map((item) => ({ name: item.name, text: `- ${table(item)} is stored in ${code(item.after)} instead of ${code(item.before)}` })),
      ],
    },
    { title: "Not compared", isFolded: true, list: diff.notCompared.map((limit) => ({ name: limit, text: `- ${plain(limit)}` })) },
  ];

  const status = statusOf(diff);
  const numbers = summarise(diff);
  const { before, after, unread } = diff.compared;
  const some = (number: number, text: string) => (number > 0 ? [text] : []);
  const toRead = [...some(numbers.handlersToRead, count(numbers.handlersToRead, "handler")), ...some(numbers.functionsToRead, count(numbers.functionsToRead, "function"))].join(" and ");
  const isNew = numbers.requestsAdded - numbers.requestsMaybeNew;
  const facts = [
    ...some(numbers.protectionsToCheck, `**${count(numbers.protectionsToCheck, "protection")} to check**`),
    ...some(numbers.requestsToCheck, `**${count(numbers.requestsToCheck, "new request")} to check**`),
    ...some(numbers.protectionsChanged, `**the code of ${count(numbers.protectionsChanged, "protection")} changed**`),
    ...(toRead ? [`**${toRead} to read**`] : []),
    ...some(isNew, `${count(isNew, "request")} added`),
    ...some(numbers.requestsMaybeNew, `${count(numbers.requestsMaybeNew, "request")} found that may not be new`),
    ...some(numbers.requestsGone, `${count(numbers.requestsGone, "request")} no longer found`),
    ...some(numbers.requestsMoved, `${count(numbers.requestsMoved, "request")} moved`),
    ...some(numbers.dataAdded, `${count(numbers.dataAdded, "new access", "new accesses")} to data or services`),
    ...some(numbers.dataGone, `${count(numbers.dataGone, "access", "accesses")} to data or services no longer seen`),
    ...some(numbers.servicesAdded, `New ${numbers.servicesAdded === 1 ? "service" : "services"}: ${names(services.added)}`),
    ...some(numbers.servicesGone, `${numbers.servicesGone === 1 ? "Service" : "Services"} no longer seen: ${names(services.gone)}`),
    ...some(numbers.protectionsAdded, `${count(numbers.protectionsAdded, "protection")} added`),
    ...some(numbers.middlewareChanged, `the code of ${count(numbers.middlewareChanged, "middleware", "middlewares")} changed`),
    ...some(numbers.layoutsChanged, `${count(numbers.layoutsChanged, "layout")} changed`),
    ...some(numbers.tablesChanged, `${count(numbers.tablesChanged, "table")} changed`),
  ];
  const titles = { changes: "What this change does to the app", "to-read": "No change found in what could be compared, but some code to read", "no-changes": "No change found in what could be compared", inconclusive: "Nothing could be compared" };
  const warning = warningOf(diff);
  const top = [
    `## ${status === "inconclusive" && diff.hasChanges ? "No request could be compared" : titles[status]}`,
    ...(facts.length > 0 ? [facts.join(" · ")] : []),
    ...(warning ? [`> [!WARNING]\n> ${warning}`] : []),
    ...(after > 0 && status !== "changes" ? [`${count(Math.max(before, after), "request")} compared: no difference was found in what runs around them or in the data and services they reach.${unread > 0 ? ` Part of the code of ${unread === after ? "each of them" : `${unread} of them`} could not be read, and something could differ there.` : ""}`] : []),
  ].join("\n\n");
  const short = (commit: string | null) => (commit ? `\`${commit.slice(0, 7)}\`` : "your files");
  const bottom = `<sub>This is a static analysis to help a review, not to replace it. "No longer found" is not proof that something was removed. ${short(place.from)} → ${short(place.to)}${place.folder ? `, in ${code(place.folder)}` : ""} · Made by <a href="https://github.com/rayansekkatkr/wiredmap">Wiredmap</a> ${place.toolVersion}</sub>`;

  const parts = [top];
  const left: string[] = [];
  let length = top.length + bottom.length + 500;
  for (const { title, list, hint, isFolded } of sections) {
    if (list.length === 0) continue;
    // With less room, fewer are explained and more are only named.
    const written = [MOST_ITEMS, 8, 3].map((most) => {
      const named = list.slice(most, most + MOST_NAMED);
      const others = list.length - most - named.length;
      const items = [...list.slice(0, most).map((item) => item.text), ...(named.length > 0 ? [`- and ${named.length} more: ${named.map((item) => code(item.name)).join(", ")}${others > 0 ? `, then ${others} others in \`diff.json\`` : ""}`] : [])].join("\n");
      const body = `${hint ? `${hint}\n\n` : ""}${items}`;
      return isFolded ? `<details>\n<summary>${title} (${list.length})</summary>\n\n${body}\n\n</details>` : `### ${title}\n\n${body}`;
    });
    const text = written.find((item) => length + item.length + 2 <= LONGEST);
    if (text === undefined) left.push(`${title} (${list.length})`);
    else {
      length += text.length + 2;
      parts.push(text);
    }
  }
  if (left.length > 0) parts.push(`Not shown here, because GitHub limits the length of a comment: ${left.join(", ")}. All of it is in \`diff.json\`.`);
  return `${[...parts, bottom].join("\n\n")}\n`;
}
