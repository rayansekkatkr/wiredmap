import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { packGraph } from "./pack.js";
import { withoutSecrets } from "./scan/shared.js";
import type { Explanations, Graph } from "./types.js";

/** Embeds JSON in a script tag so that file names or agent text can never close it. */
export function safeJson(value: unknown): string {
  const lineSeparator = String.fromCharCode(0x2028);
  const paragraphSeparator = String.fromCharCode(0x2029);
  return withoutSecrets(JSON.stringify(value))
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .split(lineSeparator).join("\\u2028")
    .split(paragraphSeparator).join("\\u2029");
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);
}

/**
 * The page ships with a policy that forbids network access. Opening a report can
 * never leak the project or load anything: the guarantee comes from the browser.
 */
export const CONTENT_SECURITY_POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'";

export function renderHtml(graph: Graph, explanations: Explanations, assets: { script: string; style: string }): string {
  const title = `${graph.project.name} map`;
  const script = assets.script.replace(/<\/script/gi, "<\\/script");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="${CONTENT_SECURITY_POLICY}">
<meta name="generator" content="wiredmap ${escapeHtml(graph.tool.version)}">
<title>${escapeHtml(title)}</title>
<style>${assets.style}</style>
</head>
<body>
<div id="root"></div>
<script type="application/json" id="wiredmap-graph">${safeJson(packGraph(graph))}</script>
<script type="application/json" id="wiredmap-explanations">${safeJson(explanations)}</script>
<script>${script}</script>
</body>
</html>
`;
}

export function loadViewerAssets(): { script: string; style: string } {
  const here = dirname(fileURLToPath(import.meta.url));
  return {
    script: readFileSync(join(here, "viewer.js"), "utf8"),
    style: readFileSync(join(here, "viewer.css"), "utf8"),
  };
}
