import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import type { ArchitectureDiff } from "../src/diff";
import { emptyFolder, type Files, write } from "./files";

const git = (dir: string, ...args: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8" });
const commit = (dir: string) => {
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "x");
};
const PAGE = "export default function Page() { return <p>Hello</p>; }";
const BASE: Files = { "package.json": '{"dependencies":{"next":"15","react":"19","next-auth":"5"}}', "app/page.tsx": PAGE, "app/account/page.tsx": PAGE };
/** What a project says when its layout goes from one version to the other. */
function change(before: Files, after: Files, removed: string[] = []) {
  const dir = write({ ...BASE, ...before });
  git(dir, "init", "-q");
  commit(dir);
  for (const path of removed) git(dir, "rm", "-q", path);
  write(after, dir);
  commit(dir);
  const out = emptyFolder();
  const text = execFileSync(process.execPath, [resolve("dist/cli.js"), "diff", "HEAD~1", "HEAD", "--markdown", "--out", out], { cwd: dir, encoding: "utf8" });
  return { text, report: readFileSync(join(out, "diff.md"), "utf8"), diff: JSON.parse(readFileSync(join(out, "diff.json"), "utf8")) as ArchitectureDiff & { summary: Record<string, number> } };
}

const DRAWS = `import Script from "next/script";
export const metadata = { title: "Shop", authors: [{ name: "Ann" }] };
// The user is asked before anything is measured.
export default function RootLayout({ children }) {
  return <html lang="en"><body role="document"><Script src="/measure.js" />{children}</body></html>;
}`;
const session = (body: string) => `import { auth } from "@/auth";
import { redirect } from "next/navigation";
export default async function AccountLayout({ children }) {
${body}
  return <main>{children}</main>;
}`;
const AUTH = `import NextAuth from "next-auth";\nexport const { auth, handlers } = NextAuth({ providers: [] });`;
const CHECKS = session(`  const session = await auth();\n  if (!session) redirect("/login");`);

describe("layouts in a comparison", { timeout: 60_000 }, () => {
  it("does not call a layout that only draws a protection", () => {
    // One layout became two, which Git does not see as a file that moved.
    const shell = (lang: string) => `export default function Shell({ children }) { return <html lang="${lang}"><body>{children}</body></html>; }`;
    const { diff, report, text } = change({ "app/layout.tsx": DRAWS }, { "app/(site)/layout.tsx": shell("en"), "app/(site)/page.tsx": PAGE, "app/(mine)/layout.tsx": shell("fr"), "app/(mine)/account/page.tsx": PAGE }, ["app/layout.tsx", "app/page.tsx", "app/account/page.tsx"]);
    expect(diff.summary).toMatchObject({ protectionsToCheck: 0, protectionsAdded: 0 });
    expect(report).not.toMatch(/protection.* to check|Protections and middleware/);
    expect(text).not.toContain("Protections and middleware");
  });
  it("still says that such a layout changed", () => {
    const { diff, report, text } = change({ "app/layout.tsx": DRAWS }, {}, ["app/layout.tsx"]);
    expect(diff.hasChanges).toBe(true);
    expect(diff.summary.layoutsChanged).toBe(1);
    expect(report).toContain("`app/layout.tsx` (layout) is no longer found around 2 requests");
    expect(text).toContain("app/layout.tsx (layout) is no longer found around 2 requests");
  });
  it("keeps a layout that looks at the session among what to check", () => {
    const { diff, report } = change({ "auth.ts": AUTH, "app/account/layout.tsx": CHECKS }, {}, ["app/account/layout.tsx"]);
    expect(diff.summary.protectionsToCheck).toBe(1);
    expect(report).toContain("**1 protection to check**");
    expect(report).toContain("`app/account/layout.tsx` (layout) is no longer found around 1 request: `/account`");
  });
  it.each([
    ["a package that is not read", `import { currentUser } from "@clerk/nextjs/server";\nexport default async function L({ children }) { const person = await currentUser(); return person ? children : null; }`, {}],
    ["a component around the page", `import { RequireAuth } from "./gate";\nexport default function L({ children }) { return <RequireAuth>{children}</RequireAuth>; }`, { "app/account/gate.tsx": "export function RequireAuth({ children }) { return children; }" }],
    ["a function with another name", `import { prepare } from "./prepare";\nexport default async function L({ children }) { await prepare(); return children; }`, { "app/account/prepare.ts": `import { cookies } from "next/headers";\nimport { redirect } from "next/navigation";\nexport async function prepare() { if (!(await cookies()).get("sid")) redirect("/login"); }` }],
    ["a wrapper", `import { withAuth } from "./wrap";\nfunction L({ children }) { return children; }\nexport default withAuth(L);`, { "app/account/wrap.ts": "export const withAuth = (inner) => inner;" }],
  ] as [string, string, Files][])("recognises a check made through %s", (_, layout, others) => {
    const { diff } = change({ ...others, "app/account/layout.tsx": layout }, {}, ["app/account/layout.tsx"]);
    expect(diff.summary.protectionsToCheck).toBe(1);
  });
  it.each([
    ["the whole check", ""],
    ["what follows from it", "  const session = await auth();"],
  ])("reports a layout that lost %s", (_, body) => {
    const { diff, report } = change({ "auth.ts": AUTH, "app/account/layout.tsx": CHECKS }, { "app/account/layout.tsx": session(body) });
    expect(diff.hasChanges).toBe(true);
    expect(report).toContain("**the code of 1 protection changed**");
    expect(report).toMatch(/`app\/account\/layout.tsx` \(layout\), around 1 request, .*\n {2}Changed: .*`redirect`/);
  });
  it("asks to read a page that lost a check", () => {
    const { diff } = change({ "auth.ts": AUTH, "app/account/page.tsx": CHECKS }, { "app/account/page.tsx": session("  const session = await auth();") });
    expect(diff.requests.toRead.map(({ label }) => label)).toEqual(["/account"]);
  });
  it("says nothing of a page or a layout that only looks different", () => {
    const { diff } = change({ "auth.ts": AUTH, "app/account/layout.tsx": CHECKS, "app/layout.tsx": DRAWS }, { "app/account/layout.tsx": CHECKS.replace("<main>", "<main className=\"user admin\">Sign in as a user. "), "app/layout.tsx": DRAWS.replace("<body", "<body className='login'"), "app/page.tsx": PAGE.replace("Hello", "We use cookies (and don\'t sell them). Is a user\'s session kept? No; it isn\'t.") });
    expect(diff.hasChanges).toBe(false);
    expect(diff.requests.toRead).toEqual([]);
  });
});
