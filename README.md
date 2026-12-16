# wiredmap

[![npm](https://img.shields.io/npm/v/@rayansekkat/wiredmap)](https://www.npmjs.com/package/@rayansekkat/wiredmap) [![CI](https://github.com/rayansekkatkr/wiredmap/actions/workflows/ci.yml/badge.svg)](https://github.com/rayansekkatkr/wiredmap/actions/workflows/ci.yml)

See how your AI-built Next.js app is actually wired.

wiredmap scans a Next.js project and turns it into an interactive map: what the app is made of, what happens on each route, and what each file does in plain language. Every solid wire on the map points to the file and line of code that proves it. When the scan cannot prove a link, the map says so.

**[Open the live demo](https://rayansekkatkr.github.io/wiredmap/)**: the map of a real portfolio site, with nothing to install.

![Application map of a real Next.js project](https://raw.githubusercontent.com/rayansekkatkr/wiredmap/main/docs/images/application-map.png)

## The problem

With a coding agent, you can ship a working app with 150 files without knowing how they fit together:

- Where does the payment logic live?
- What happens when someone submits this form?
- Is this table still used?
- Which outside services does the app depend on?

Reading every file is slow, and a diagram drawn by a language model can look convincing while showing links that do not exist. People who did not write the code are the least able to catch that kind of mistake.

## The approach

wiredmap keeps facts and explanations apart.

| Part | Job | Can it be wrong? |
|---|---|---|
| **Scanner** | Reads the syntax tree and records each link with its file and line. Uses no AI. | It can miss links. They then show up as unknown or absent, and the accuracy checks measure this. |
| **Coding agent** | Reads the files and explains in plain language what they do. | Yes. Its text is labelled as AI-written, is tied to one version of each file, and cannot add or change a link. |
| **Map** | Shows both in a single local HTML file. | It never upgrades a possible link to a proven one. |

## What you get

### Application map

The first view shows the whole app in a few blocks: screens, API routes, app logic, database, outside services, and scripts. Open a block to see its groups, then open a group to see its files. Each view stays small: it caps the number of blocks, shows neighbours as whole groups, and states how many weaker connections were left out.

### Follow a request

Pick a page or API route to see the path the code takes, down to the tables and services it reaches. Steps appear in the order the code reaches them, and each wire carries the line number that proves it.

![A traced API route, with evidence for each link](https://raw.githubusercontent.com/rayansekkatkr/wiredmap/main/docs/images/request-flow.png)

In this example, the scan proves that `POST /api/contact` validates its input with zod, builds two versions of an email, and sends it through Resend. It also finds no known database library on this path, with nothing left unknown, and that nothing in the repository calls the route.

### Plain-language explanations

Each file, group and request can carry a short explanation written by your coding agent, for someone who cannot read code. When a file changes, its old explanation is dropped instead of quietly becoming wrong, and so is the text of every group and request that goes through it.

### Worth checking

The scan lists what deserves a second look:

- Tables that no page or API route reaches
- API routes with no proven caller
- Pages with no proven link pointing to them
- Files that nothing refers to

These are leads, not verdicts. An outside client or a link built at runtime is invisible to the scan, so "no proven caller" never means "unused".

## Getting started

You need Node.js 20 or later. The project you scan does not need its dependencies installed.

Scan a project and build the map, with no AI and no API key:

```bash
cd /path/to/your-project
npx @rayansekkat/wiredmap map .

# Then open .wiredmap/map.html in a browser
```

Add `.wiredmap` to your project's `.gitignore`, or pass `--out` to write somewhere else.

### Add explanations with your coding agent

wiredmap ships as an [Agent Skill](https://agentskills.io/), so it works with agents that support that format. Copy `skills/wiredmap` into your agent's skills folder and ask it to map your project. The agent will:

1. Run the scan.
2. Read `.wiredmap/explain-todo.json`, which lists only what has no up-to-date explanation.
3. Read those files and write `.wiredmap/explanations.json`.
4. Build the map and report what is worth checking.

No API key is involved: wiredmap never calls a model itself. Your agent does that part.

## Commands

| Command | What it does |
|---|---|
| `npx @rayansekkat/wiredmap scan [path]` | Analyses the project and writes `graph.json` and `explain-todo.json`. |
| `npx @rayansekkat/wiredmap render [path]` | Validates `explanations.json` and writes `map.html`. |
| `npx @rayansekkat/wiredmap map [path]` | Runs `scan`, then `render`. |

Options:

- `--out <dir>` sets the output folder. The default is `<path>/.wiredmap`.
- `--language <code>` sets the language for new explanations. The default is `en`.

Exit codes: `0` success, `1` invalid input, `2` usage error.

### Output files

| File | Written by | Contents |
|---|---|---|
| `graph.json` | Scanner | Files, functions, routes, models, services, links, unknowns, request traces, groups and leads. |
| `explain-todo.json` | Scanner | What still needs an explanation. |
| `explanations.json` | Your agent | Plain-language text, tied to a hash of each file. |
| `map.html` | Renderer | The interactive map, as one self-contained file. |

## How it works

```mermaid
flowchart LR
    A[Project files] --> B[Scanner]
    B --> C[graph.json]
    C --> D[explain-todo.json]
    D --> E[Coding agent]
    A --> E
    E --> F[explanations.json]
    C --> G[Renderer]
    F --> G
    G --> H[map.html]
```

### What the scanner reads

Files come from `git ls-files`, including new files you have not committed yet, or from a walk that respects `.gitignore` when there is no Git repository. The scanner then reads:

| Source | What it learns |
|---|---|
| `app/` folder conventions | Pages, API routes and their HTTP methods, layouts, metadata routes, and route groups such as `(legacy)` |
| Imports and exports | Links between functions, followed through barrel files and path aliases such as `@/lib/...` |
| JSX and call sites | Which function calls or shows what, and on which line |
| `prisma/*.prisma` and client calls | Tables, and which function reads or writes them, such as `prisma.blogPost.findMany()`. Clients generated into your project (the Prisma 7 default) are followed too |
| Known packages | Outside services such as Resend, Stripe, OpenAI or Clerk, databases reached through Drizzle, Neon, Supabase or Kysely, and validation libraries such as zod |
| `fetch`, axios, `<Link>`, `router.push`, `redirect` | Calls to your own routes, with their HTTP method, and to outside hosts |
| `process.env.NAME` | The names of the settings each path reads |

### Links between functions, not files

If a route imports one helper from a file, it does not inherit the database queries of that file's other functions. This is what makes a statement like "no known database library is reached on this path" defensible. The scanner attributes each usage to its enclosing top-level declaration, then follows those links from each route's entry point.

Working on the syntax tree also removes a whole class of false positives. For example, code samples stored inside a string, such as blog post content in a seed file, are correctly ignored. A text search would report them as real queries and imports.

### Proven and unknown

| State | Meaning | Example |
|---|---|---|
| **Proven** (solid wire) | Read directly from the code or a framework convention. | `fetch("/api/contact")` |
| **Possible** (dashed wire) | The code hints at a link it cannot confirm. | ``fetch(`${BASE}/api/health`)`` |
| **Unknown** (note) | The scan knows it cannot tell. | `fetch(url)`, `prisma[name].findMany()`, raw SQL tables |

"No known database library is reached" only appears when the whole path was traced, nothing on it was left unknown, and no layout around the page is proven to reach a database. Databases are recognised through Prisma and a fixed list of libraries in [`packages.ts`](https://github.com/rayansekkatkr/wiredmap/blob/main/src/scan/packages.ts), so one reached through any other library is missed.

### How files are grouped

Groups come from fixed rules, so the same project always gives the same result:

1. Pages and API routes are grouped by the first named segment of their URL, so `/blog/[slug]` joins `blog`.
2. `components/<name>/` and `lib/<name>/` join the group called `<name>`.
3. A file in a generic folder joins a feature of the same name, so `lib/validations/contact.ts` joins `contact`.
4. Database clients and schemas form `Database`. Scripts and config files get their own groups.
5. Anything else stays `Unclassified`. A visible gap is more honest than a confident wrong guess.

## Accuracy

Accuracy is measured, and CI fails if it regresses:

```bash
npm run eval -- <path-to-repo> [truth-file.json]
```

| Check | [portfolio2](https://github.com/rayansekkatkr/portfolio2) (66 files) | [rayan-studio](https://github.com/rayansekkatkr/rayan-studio) (300 files) |
|---|---|---|
| Hand-written links to data, services, validation and routes | 12 of 12 found, 0 invented | Not annotated |
| Hand-written expectations for request traces and leads | 40 of 40 | Not annotated |
| Imports compared with TypeScript's `preProcessFile` | 100% recall, 100% precision | 99.6% recall, 100% precision |
| Proven links whose cited line contains the claimed name | 183 of 183 | 2,913 of 2,913 |

A test suite also covers deliberate traps in [`test/fixtures/trap-app`](https://github.com/rayansekkatkr/wiredmap/tree/main/test/fixtures/trap-app): queries inside strings and comments, a local variable shadowing the database client, computed model access, barrel files, type-only imports, and a committed `.env` file. A second fixture, [`claims-app`](https://github.com/rayansekkatkr/wiredmap/tree/main/test/fixtures/claims-app), holds paths that reach a database in ways that are easy to miss.

Read these numbers as a regression baseline, not a general accuracy claim. They come from two repositories by the same author, the hand-written sample is small, and it was written while the scanner was being built. The last check confirms that a line mentions the claimed name, which is weaker than confirming the whole link.

## Privacy and safety

- **Your code never runs.** It is parsed, not executed or imported.
- **Your project is only read.** Output goes to `.wiredmap` or to the folder you choose.
- **Secrets are skipped.** `.env` files and private keys are never read, even when committed.
- **Values are not stored.** The scan keeps environment variable names only, and strips query strings from URLs.
- **The map contains no source code.** Line references link to GitHub at the scanned commit. Files with uncommitted changes get no link, because their lines may differ.
- **The map cannot call out.** Libraries and fonts are bundled into the file, and its Content-Security-Policy blocks network requests.
- **Agent text is checked.** `render` drops explanations for anything outside the scan, and refuses text shaped like a credential.

Explanations and file paths do end up in `map.html`, so read it before sharing it.

## Current limits

- Next.js App Router only. A Pages Router folder and parallel or intercepting routes are reported as not analysed.
- Only Prisma queries are traced to tables. Other database clients appear as a service, and raw SQL is not parsed.
- A Prisma client passed to other code is followed only into parameters typed as a Prisma client. Elsewhere it is noted as unknown.
- A monorepo is scanned one app at a time. Packages from the same workspace are noted as unknown.
- CommonJS modules are tracked per file rather than per function.
- Links built at runtime stay possible or unknown.
- A 300-file project takes a few seconds to scan.

## Project structure

```
src/
  cli.ts            Command-line interface
  types.ts          The graph format shared by the scanner and the map
  explain.ts        Lists missing explanations and validates agent text
  render.ts         Builds the single-file HTML page
  scan/
    files.ts        Finds files, skips secrets, reads Git information
    next.ts         App Router conventions and route matching
    prismaSchema.ts Reads models from Prisma schemas
    packages.ts     Known outside services and validation libraries
    analyze.ts      Syntax tree analysis: the links and their evidence
    trace.ts        Request traces, reachability and leads
    modules.ts      Layers and grouping rules
    index.ts        Runs the full scan
viewer/             The map interface (React Flow and dagre)
skills/wiredmap/    The Agent Skill
test/               Test suite and fixtures
demo/               Explanations and build script for the live demo
eval/               Accuracy checks and hand-written expectations
docs/decisions.md   Why the project is built this way
```

## Development

To work on wiredmap itself:

```bash
git clone https://github.com/rayansekkatkr/wiredmap
cd wiredmap
npm ci
npm run typecheck   # Strict TypeScript
npm test            # Test suite
npm run build       # Builds dist/
node dist/cli.js map /path/to/project
npm run eval -- <path-to-repo> eval/portfolio2.truth.json
```

The truth file is pinned to one commit of `portfolio2`, and the check stops if the repository is at another commit. CI fetches that exact commit. See [`.github/workflows/ci.yml`](https://github.com/rayansekkatkr/wiredmap/blob/main/.github/workflows/ci.yml).

The reasoning behind the main choices is in [`docs/decisions.md`](https://github.com/rayansekkatkr/wiredmap/blob/main/docs/decisions.md).

## Roadmap

- Compare two commits to see what an agent changed in the architecture
- Import SARIF from security scanners and show findings on the map
- Trace Supabase table access

## Related projects

Other tools also map codebases, and some may suit you better. Understand-Anything, for example, offers guided tours and semantic search. This list comes from their documentation, not from side-by-side testing.

- [Understand-Anything](https://github.com/Lum1104/Understand-Anything): knowledge graph with plain-English explanations and guided tours
- [GitNexus](https://github.com/abhigyanpatwari/GitNexus): knowledge graph and impact analysis for coding agents
- [CodeBoarding](https://github.com/CodeBoarding/CodeBoarding): architecture diagrams from static analysis and language models
- [Noodles](https://github.com/unslop-xyz/noodles): interactive call graph diagrams for AI-generated code
- [CodeBread](https://github.com/honow48-tech/CodeBread): map from files and functions to routes and database tables
- [GitDiagram](https://github.com/ahmedkhaleel2004/gitdiagram): architecture diagrams from any GitHub repository

wiredmap focuses on one thing: every link on the map can be traced to a line of code, and accuracy is checked in CI.

## License

[MIT](https://github.com/rayansekkatkr/wiredmap/blob/main/LICENSE)
