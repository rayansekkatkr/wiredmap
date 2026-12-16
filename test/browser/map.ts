import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { type Browser, type Page, chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Builds a map with the command line, opens it from the disk as a reader would, and checks what is on screen.
 * Uses the Chrome of the machine, or the browser that WIREDMAP_BROWSER names.
 */
const HOSTILE = "</script><script>window.hacked=1</script><img src=x onerror=window.hacked=1>";
const PROJECT = {
  "package.json": '{"name":"shop","dependencies":{"express":"5","pg":"8","stripe":"1"}}',
  "db.js": "import { Pool } from 'pg';\nconst pool = new Pool();\nexport const orders = () => pool.query('select 1');",
  "guard.js": "import { orders } from './db.js';\nexport async function onlyAdmins(req, res, next) { await orders(); next(); }",
  "app.js": [
    "import express from 'express';",
    "import Stripe from 'stripe';",
    "import { orders } from './db.js';",
    "import { onlyAdmins } from './guard.js';",
    "const app = express();",
    "const stripe = new Stripe('x');",
    "app.get('/plain', (req, res) => res.send('x'));",
    "app.get('/orders', async (req, res) => res.json(await orders()));",
    "const build = (one, two) => { app.get('/unsure', (req, res) => { one.run(); two.run(); one.go(); two.go(); }); };",
    "build({}, {});",
    "app.get('/also-unsure', (req, res) => import(req.query.name));",
    `app.get('/${HOSTILE}', (req, res) => stripe.charges.list());`,
    "app.use(onlyAdmins);",
    "app.delete('/orders', async (req, res) => res.json(await orders()));",
    "app.listen(3000);",
  ].join("\n"),
};

const folder = mkdtempSync(join(tmpdir(), "wiredmap-browser-"));
let browser: Browser;
let url = "";
beforeAll(async () => {
  for (const [path, text] of Object.entries(PROJECT)) {
    mkdirSync(dirname(join(folder, path)), { recursive: true });
    writeFileSync(join(folder, path), text);
  }
  execFileSync(process.execPath, ["build.mjs"]);
  execFileSync(process.execPath, ["dist/cli.js", "map", folder]);
  url = pathToFileURL(join(folder, ".wiredmap", "map.html")).href;
  const executablePath = process.env["WIREDMAP_BROWSER"];
  browser = await chromium.launch(executablePath ? { executablePath } : { channel: "chrome" });
});
afterAll(async () => {
  await browser?.close();
  rmSync(folder, { recursive: true, force: true });
});

/** Opens the map. The errors and the addresses asked for while the page is open are kept. */
async function open(width = 1440, height = 900): Promise<{ page: Page; errors: string[]; asked: string[] }> {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  const errors: string[] = [];
  const asked: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  page.on("request", (request) => !/^(data|blob):/.test(request.url()) && request.url() !== url && asked.push(request.url()));
  await page.goto(url);
  await page.locator(".react-flow__node").first().waitFor();
  return { page, errors, asked };
}
const details = (page: Page) => page.getByRole("complementary", { name: "Details" });
/** Follows a request through the list at the top, which holds every one of them. */
const follow = (page: Page, label: string) => page.locator("#view-select").evaluate(
  (element, wanted) => {
    const list = element as unknown as { options: ArrayLike<{ text: string; value: string }>; value: string; dispatchEvent(event: unknown): void };
    const option = Array.from(list.options).find((item) => item.text === wanted);
    if (!option) throw new Error(`no request ${wanted}`);
    list.value = option.value;
    list.dispatchEvent(new (globalThis as unknown as { Event: new (name: string, options: object) => unknown }).Event("change", { bubbles: true }));
  },
  label
);

describe("the map in a browser", () => {
  it("opens from the disk without an error and asks the network for nothing", async () => {
    const { page, errors, asked } = await open();
    expect(await page.getByRole("heading", { level: 1 }).innerText()).not.toBe("");
    expect(await page.locator(".react-flow__node").count()).toBeGreaterThan(1);
    expect(await page.locator(".react-flow__edge").count()).toBeGreaterThan(0);
    expect(errors).toEqual([]);
    expect(asked).toEqual([]);
  });

  it("follows a request to its table, with the line that proves it", async () => {
    const { page, errors } = await open();
    await page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: "/orders" }).first().click();
    await details(page).getByText("Reaches a database through").waitFor();
    expect(await details(page).innerText()).toMatch(/db\.js/);
    await page.locator(".react-flow__node").first().waitFor();
    await page.getByRole("button", { name: "Application", exact: true }).click();
    await details(page).getByRole("heading", { level: 2 }).waitFor();
    expect(errors).toEqual([]);
  });

  it("says that a request uses no database only where the code shows it", async () => {
    const { page } = await open();
    const claim = "No known database library is reached on this path";
    await follow(page, "GET /plain");
    await details(page).getByText(claim).waitFor();
    for (const label of ["GET /orders", "DELETE /orders", "GET /unsure", "GET /also-unsure"]) {
      await follow(page, label);
      await details(page).getByRole("heading", { level: 2, name: label }).waitFor();
      expect(await details(page).innerText(), label).not.toContain(claim);
    }
  });

  it("shows what runs around a request, and what that reaches", async () => {
    const { page } = await open();
    await follow(page, "DELETE /orders");
    const text = await details(page).innerText();
    expect(text).toContain("Runs around it");
    expect(text).toMatch(/onlyAdmins\s+reaches PostgreSQL/);
    await follow(page, "GET /orders");
    expect(await details(page).innerText()).not.toContain("Runs around it");
  });

  it("leaves nothing of a request on screen when another one is opened", async () => {
    const { page } = await open();
    await follow(page, "GET /also-unsure");
    const expected = await details(page).innerText();
    expect(expected).toContain("chosen at runtime");
    for (const label of ["GET /unsure", "DELETE /orders", "GET /unsure", "GET /also-unsure"]) await follow(page, label);
    expect(await details(page).innerText()).toBe(expected);
  });

  it("shows code from the project as text, never as part of the page", async () => {
    const { page, errors } = await open();
    const label = `GET /${HOSTILE}`;
    await follow(page, label);
    expect(await details(page).innerText()).toContain("onerror=window.hacked=1");
    expect(await page.evaluate("window.hacked")).toBeUndefined();
    expect(errors).toEqual([]);
  });

  it("fits on a phone", async () => {
    const { page, errors } = await open(390, 844);
    await follow(page, "GET /orders");
    await details(page).getByText("Reaches a database through").waitFor();
    expect(await page.evaluate("document.documentElement.scrollWidth")).toBeLessThanOrEqual(390);
    expect(errors).toEqual([]);
  });
});
