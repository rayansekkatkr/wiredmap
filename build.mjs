import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { build } from "esbuild";

mkdirSync("dist", { recursive: true });

await build({
  entryPoints: ["src/cli.ts"],
  outfile: "dist/cli.js",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  packages: "external",
});
chmodSync("dist/cli.js", 0o755);

await build({
  entryPoints: ["viewer/main.tsx"],
  outfile: "dist/viewer.js",
  bundle: true,
  platform: "browser",
  format: "iife",
  target: "es2020",
  minify: true,
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  legalComments: "none",
});

// Fonts are embedded so the page renders the same offline and needs no network.
const font = (family, weight, file) => `@font-face{font-family:"${family}";font-weight:${weight};font-style:normal;font-display:swap;src:url(data:font/woff2;base64,${readFileSync(file).toString("base64")}) format("woff2")}`;
const fonts = [
  font("Barlow", 400, "node_modules/@fontsource/barlow/files/barlow-latin-400-normal.woff2"),
  font("Barlow", 600, "node_modules/@fontsource/barlow/files/barlow-latin-600-normal.woff2"),
  font("JetBrains Mono", 400, "node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2"),
].join("\n");
const flowCss = readFileSync("node_modules/@xyflow/react/dist/style.css", "utf8");
const ownCss = readFileSync("viewer/styles.css", "utf8");
writeFileSync("dist/viewer.css", `${fonts}\n${flowCss}\n${ownCss}`);

